import type { IncomingMessage, ServerResponse } from 'node:http';
import { create, type DescMessage, type DescMethod, type DescService } from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createContextKey, createContextValues, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { codeFromString } from '@connectrpc/connect/protocol-connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { parse, type OperationDefinitionNode } from 'graphql';
import { OUTCOME_CODES, type Caller, type CommandRunner, type ExecuteResult, type ObjectShape, type OperationDescription } from 'graphql-command-runner';
import { callerOrRefusal, type TokenCheck } from 'jwt-tenant-auth';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, admitRequest, headersOf, isBodySizeLimit, requestPath } from 'node-http-refusal';
import { consoleLogger, errorDetails, neverThrowingLogger, type Logger } from './logger.ts';
import { ContractMismatch, fieldByName, messageFrom, variablesFrom, withLinks } from './messages.ts';
import { refusalFor, refuse } from './refusal.ts';


/** What the surface uses of the command runner. */
export type Runner = Pick<CommandRunner, 'service' | 'execute'>;

/** The one token check: jwt-tenant-auth's `TokenCheck.authenticate`. */
export type Authenticate = TokenCheck['authenticate'];

/** What a failure outside the runner is answered with: the runner's own message for `internal`. */
const MASKED_MESSAGE = 'Unexpected error.';

export interface ConnectSurfaceOptions {
  /** The command runner: its operations become the methods, and its `execute` runs every call. */
  runner: Runner;
  /** The one token check. The surface verifies no tokens itself. */
  authenticate: Authenticate;
  /** The service from the code `buf generate` wrote from the contract, such as `ShelfService` from `shelf_pb.js`. */
  service: DescService;
  /** The largest request message accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  logger?: Logger;
}

export interface ConnectSurface {
  /** Every method's path starts with this: `/<package>.<Service>/`. */
  readonly pathPrefix: string;
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

function connectCode(outcome: Exclude<ExecuteResult['outcome'], 'ok'>): Code {
  return codeFromString(String(OUTCOME_CODES[outcome].connect)) ?? Code.Internal;
}

// A request whose token lists several tenants, marks no default and names none is bad input here: a Connect call
// can name its tenant only in the Tenant-Id header, and the surface never picks one from the token's list.
const REFUSAL_CODES = {
  unauthenticated: Code.Unauthenticated,
  badInput: Code.InvalidArgument,
  tenantNotNamed: Code.InvalidArgument,
  notAllowed: Code.PermissionDenied,
} as const;
const CALLER = createContextKey<Caller | undefined>(undefined, { description: 'connect-surface caller' });

interface Bound {
  operation: OperationDescription;
  method: DescMethod;
}

/**
 * The Connect endpoint, for the host's router to send every path under
 * `pathPrefix` to. Each operation of the runner is the method named after it
 * (`addItem` is `AddItem`) in `service`. Throws a TypeError naming every
 * problem with the options, including a contract that doesn't match the
 * runner's operations.
 */
export function createConnectSurface(options: ConnectSurfaceOptions): ConnectSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner || !Array.isArray(runner.service?.operations) || typeof runner.execute !== 'function') problems.push('runner must be a command runner with a service and execute');
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  const service = options?.service;
  if (service?.kind !== 'service') problems.push('service must be a service descriptor from the generated code');
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!isBodySizeLimit(limit)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  const bound = problems.length ? [] : bindMethods(runner, service, problems);
  if (problems.length) throw new TypeError(`The Connect surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const logger = neverThrowingLogger(options.logger ?? consoleLogger);
  const authenticate = options.authenticate;
  const details = new Map<string, DescMessage>(service.file.messages.map((m) => [m.name, m]));
  const callers = new WeakMap<IncomingMessage, Caller>();

  /** The Connect error for an outcome other than success. */
  function failure(result: Exclude<ExecuteResult, { outcome: 'ok' }>, operation: OperationDescription): ConnectError {
    const code = connectCode(result.outcome);
    if (!('errors' in result)) return new ConnectError(result.message, code);
    // The first declared error, as a detail in its own message. A null entity's NotFound is no member of a payload.
    const [declared] = result.errors;
    const desc = details.get(declared.__typename);
    if (!desc) throw new ContractMismatch(`the contract has no message for the error ${declared.__typename}`);
    const member = errorMembers(operation).find((m) => m.type === declared.__typename);
    const value = (member ? withLinks(declared, { ...member, nullable: false }) : declared) as Record<string, unknown>;
    return new ConnectError(declared.message, code, undefined, [{ desc, value: create(desc, messageFrom(value, desc)) }]);
  }

  async function call({ operation, method }: Bound, request: Record<string, unknown>, context: HandlerContext) {
    // Only the caller's own cache may keep a GET's answer.
    if (context.requestMethod === 'GET') context.responseHeader.set('cache-control', 'private');
    const caller = context.values.get(CALLER);
    if (!caller) throw new ConnectError(MASKED_MESSAGE, Code.Internal);
    try {
      const variables = variablesFrom(request, method.input);
      const result = await runner.execute({ document: operation.responseDocument, variables, operationName: operation.name, caller });
      if (result.outcome !== 'ok') throw failure(result, operation);
      // The result as every surface sends it, with each link in the message the contract puts round it.
      const value = withLinks(result.result, operation.responseShape);
      const output = method.output;
      let init: Record<string, unknown>;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        // The response message is the result itself; a payload's empty `errors` list isn't in it.
        const { errors, ...rest } = value as Record<string, unknown>;
        init = messageFrom(Array.isArray(errors) && !fieldByName(output, 'errors') ? rest : (value as Record<string, unknown>), output);
      } else if (value === null && !fieldByName(output, operation.name)) {
        // A null object result (a value type or payload that may be null): its message has its fields, all unset.
        init = {};
      } else {
        init = messageFrom({ [operation.name]: value }, output);
      }
      return create(output, init);
    } catch (error) {
      if (error instanceof ConnectError) throw error;
      const mismatch = error instanceof ContractMismatch;
      logger.error(mismatch ? 'the Connect contract is out of date' : 'a Connect call failed outside the runner', {
        method: method.name,
        error: errorDetails(error, mismatch),
      });
      throw new ConnectError(MASKED_MESSAGE, Code.Internal);
    }
  }

  const handler = connectNodeAdapter({
    readMaxBytes: limit,
    // Zero values are written out in JSON, as every other surface writes them; null stays absent.
    // Unknown fields and enum names are refused, never dropped.
    jsonOptions: { alwaysEmitImplicit: true, ignoreUnknownFields: false },
    // No compression either way: a compressed request is refused as unimplemented.
    acceptCompression: [],
    // A path under the prefix that names no method: answered and closed like every other refusal.
    fallback: (req, res) => refuse(req as IncomingMessage, res as ServerResponse,new ConnectError('This service has no such method.', Code.Unimplemented)),
    contextValues: (req) => createContextValues().set(CALLER, callers.get(req as IncomingMessage)),
    routes(router: ConnectRouter) {
      for (const one of bound) router.rpc(one.method as never, ((request: Record<string, unknown>, context: HandlerContext) => call(one, request, context)) as never);
    },
  });

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let caller!: Caller;
    // The token check, then a stated length over the limit, then 100 Continue if asked for. The body is left for
    // connect-node to read.
    const admitted = await admitRequest(req, res, {
      body: 'leave',
      async check() {
        const result = await callerOrRefusal(() => authenticate(headersOf(req)), logger, { method: req.method, path: requestPath(req.url) });
        if (result.ok) {
          // Node undoes only chunked: a body sent as `gzip, chunked` would reach connect-node still compressed, past
          // the Content-Encoding check. Any transfer coding but chunked alone is refused, as compression is.
          const transfer = req.headers['transfer-encoding'];
          if (transfer !== undefined && transfer.trim().toLowerCase() !== 'chunked') {
            return refusalFor(req, new ConnectError('Only the chunked transfer coding is accepted.', Code.Unimplemented));
          }
          caller = result.caller;
          return undefined;
        }
        if (result.outcome === 'internal') return refusalFor(req, new ConnectError(MASKED_MESSAGE, Code.Internal));
        // Only the message: a tenantNotNamed's list of tenants is never sent.
        const code = REFUSAL_CODES[result.outcome];
        return refusalFor(req, new ConnectError(result.message, code, code === Code.Unauthenticated ? { 'www-authenticate': 'Bearer' } : undefined));
      },
      maxBodySize: limit,
      tooLarge: () => refusalFor(req, new ConnectError(`The request body must not exceed ${limit} bytes.`, Code.ResourceExhausted)),
      // The generic answer a failure outside an operation gets.
      failure: { status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: MASKED_MESSAGE }) },
    }).catch((error: unknown) => {
      // admitRequest has answered with `failure` and closed: only the log is left.
      logger.error('the Connect surface failed before its handler', { method: req.method, path: requestPath(req.url), error: errorDetails(error) });
      return undefined;
    });
    if (!admitted) return;
    const length = req.headers['content-length'];
    // A body of no stated length can pass the limit as it arrives. connect-node
    // then answers resource_exhausted but reads on, up to 256 KiB more, to keep
    // the connection; with keep-alive off it doesn't, and Node closes the
    // connection once the answer is written, as after every other refusal.
    // Such a call that succeeds loses keep-alive too.
    if (length === undefined) res.shouldKeepAlive = false;
    callers.set(req, caller);
    handler(req, res);
  }

  return {
    pathPrefix: `/${service.typeName}/`,
    handle(req, res) {
      return serve(req, res);
    },
  };
}

/** Each operation with its method, or a problem for every operation or method without the other. */
function bindMethods(runner: Runner, service: DescService, problems: string[]): Bound[] {
  const methods = new Map(service.methods.map((m) => [m.name, m]));
  const bound: Bound[] = [];
  for (const operation of runner.service.operations) {
    const name = operation.name.charAt(0).toUpperCase() + operation.name.slice(1);
    const method = methods.get(name);
    methods.delete(name);
    if (!method) {
      problems.push(`the contract has no method ${name} for the operation ${operation.name}; write the contract again`);
      continue;
    }
    if (method.methodKind !== 'unary') problems.push(`${name} must be a unary method`);
    const query = operation.kind === 'query';
    // NO_SIDE_EFFECTS is what lets a query, and only a query, be called with GET.
    if ((method.idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS) !== query) problems.push(`${name} is marked ${query ? 'as having side effects' : 'free of side effects'}, but ${operation.name} is a ${operation.kind}; write the contract again`);
    const definition = parse(operation.responseDocument).definitions[0] as OperationDefinitionNode;
    for (const variable of definition.variableDefinitions ?? []) {
      const argument = variable.variable.name.value;
      if (!fieldByName(method.input, argument)) problems.push(`${method.input.typeName} has no field for ${operation.name}'s argument ${argument}; write the contract again`);
    }
    bound.push({ operation, method });
  }
  for (const name of methods.keys()) problems.push(`the contract's method ${name} has no operation in the schema; write the contract again`);
  return bound;
}

/** The declared errors an operation's payload can hold, by type. */
function errorMembers(operation: OperationDescription): readonly ObjectShape[] {
  const shape = operation.responseShape;
  if (shape.kind !== 'object') return [];
  for (const { shape: field } of shape.fields) if (field.kind === 'errors') return field.members;
  return [];
}
