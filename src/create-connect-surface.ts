import type { IncomingMessage, ServerResponse } from 'node:http';
import { create, type DescMessage, type DescMethod, type DescService } from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createContextKey, createContextValues, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { codeFromString } from '@connectrpc/connect/protocol-connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { parse, type OperationDefinitionNode } from 'graphql';
import {
  MASKED_MESSAGE,
  NOT_FOUND_TYPENAME,
  outcomeCode,
  outcomeOf,
  type Caller,
  type CommandRunner,
  type Logger,
  type Outcome,
} from 'graphql-command-runner';
import { logAuthenticateFailure, takeRequestInTurn, type Authenticate } from 'graphql-surface';
import { ContractMismatch, fieldByName, messageFrom, variablesFrom } from './messages.ts';
import { refuse } from './refusal.ts';

export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;
/** The message of the NotFound a query answers when nothing in the tenant has the ID it asked for. */
export const NOT_FOUND_MESSAGE = 'Nothing in this tenant has that ID.';

/** What the surface uses of the command runner. */
export type Runner = Pick<CommandRunner, 'operations' | 'execute'>;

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

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

function neverThrows(logger: Logger): Logger {
  const call = (write: Logger['error'], message: string, details?: Record<string, unknown>) => {
    try {
      write.call(logger, message, details);
    } catch {
      // Nothing better to do with a log line that can't be written.
    }
  };
  return { error: (m, d) => call(logger.error, m, d), warn: (m, d) => call(logger.warn, m, d) };
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: String(error) };
  const out: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  if (error.cause !== undefined) out['cause'] = errorDetails(error.cause);
  return out;
}

function headersOf(req: IncomingMessage) {
  return {
    get(name: string) {
      const value = req.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

function connectCode(outcome: Outcome): Code {
  return codeFromString(String(outcomeCode(outcome, 'connect'))) ?? Code.Internal;
}

const EXPECTS_CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;
const REFUSAL_CODES = { unauthenticated: Code.Unauthenticated, badInput: Code.InvalidArgument, notAllowed: Code.PermissionDenied } as const;
const CALLER = createContextKey<Caller | undefined>(undefined, { description: 'connect-surface caller' });

interface Bound {
  operation: Runner['operations'][number];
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
  if (!runner || !Array.isArray(runner.operations) || typeof runner.execute !== 'function') problems.push('runner must be a command runner with operations and execute');
  if (typeof options?.authenticate !== 'function') problems.push('authenticate must be a function');
  const service = options?.service;
  if (service?.kind !== 'service') problems.push('service must be a service descriptor from the generated code');
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(limit) || limit < 1) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  const bound = problems.length ? [] : bindMethods(runner, service, problems);
  if (problems.length) throw new TypeError(`The Connect surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const logger = neverThrows(options.logger ?? consoleLogger);
  const authenticate = options.authenticate;
  const details = new Map<string, DescMessage>(service.file.messages.map((m) => [m.name, m]));
  const callers = new WeakMap<IncomingMessage, Caller>();

  /** The Connect error for an outcome other than success. */
  function failure(outcome: Outcome, result: Awaited<ReturnType<Runner['execute']>>, operation: string): ConnectError {
    const code = connectCode(outcome);
    const first = result.errors?.[0];
    if (first) return new ConnectError(first.message, code);
    const payload = result.data?.[operation] as { errors?: { __typename: string; message: string }[] } | null | undefined;
    const declared = payload ? payload.errors?.[0] : { __typename: NOT_FOUND_TYPENAME, message: NOT_FOUND_MESSAGE };
    if (!declared) return new ConnectError(MASKED_MESSAGE, Code.Internal);
    const desc = details.get(declared.__typename);
    if (!desc) throw new ContractMismatch(`the contract has no message for the error ${declared.__typename}`);
    return new ConnectError(declared.message, code, undefined, [{ desc, value: create(desc, messageFrom(declared, desc)) }]);
  }

  async function call({ operation, method }: Bound, request: Record<string, unknown>, context: HandlerContext) {
    // Only the caller's own cache may keep a GET's answer.
    if (context.requestMethod === 'GET') context.responseHeader.set('cache-control', 'private');
    const caller = context.values.get(CALLER);
    if (!caller) throw new ConnectError(MASKED_MESSAGE, Code.Internal);
    try {
      const variables = variablesFrom(request, method.input);
      const result = await runner.execute({ document: operation.responseDocument, variables, operationName: operation.name, caller });
      const outcome = outcomeOf(result, operation.name);
      if (outcome) throw failure(outcome, result, operation.name);
      const value = result.data![operation.name];
      const output = method.output;
      let init: Record<string, unknown>;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        // The response message is the result itself; a payload's empty `errors` list isn't in it.
        const { errors, ...rest } = value as Record<string, unknown>;
        init = messageFrom(Array.isArray(errors) && !fieldByName(output, 'errors') ? rest : (value as Record<string, unknown>), output);
      } else {
        init = messageFrom({ [operation.name]: value }, output);
      }
      return create(output, init);
    } catch (error) {
      if (error instanceof ConnectError) throw error;
      logger.error(error instanceof ContractMismatch ? 'the Connect contract is out of date' : 'a Connect call failed outside the runner', {
        method: method.name,
        error: errorDetails(error),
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
    let result: Awaited<ReturnType<Authenticate>>;
    try {
      result = await authenticate(headersOf(req));
    } catch (error) {
      logAuthenticateFailure(logger, error, { method: req.method, path: (req.url ?? '').split('?')[0] });
      refuse(req, res, new ConnectError(MASKED_MESSAGE, Code.Internal));
      return;
    }
    if (result?.ok !== true || result.caller === null || typeof result.caller !== 'object') {
      const outcome = (result as { outcome?: unknown } | undefined)?.outcome;
      if (result?.ok === false && Object.hasOwn(REFUSAL_CODES, String(outcome)) && typeof result.message === 'string') {
        const code = REFUSAL_CODES[outcome as keyof typeof REFUSAL_CODES];
        refuse(req, res, new ConnectError(result.message, code, code === Code.Unauthenticated ? { 'www-authenticate': 'Bearer' } : undefined));
      } else {
        logger.error('authenticate returned something that is neither a caller nor a refusal', { ok: (result as { ok?: unknown })?.ok, outcome });
        refuse(req, res, new ConnectError(MASKED_MESSAGE, Code.Internal));
      }
      return;
    }
    const length = req.headers['content-length'];
    if (length !== undefined && Number(length) > limit) {
      refuse(req, res, new ConnectError(`The request body must not exceed ${limit} bytes.`, Code.ResourceExhausted));
      return;
    }
    // Every check the headers allow has passed: a caller that asked before sending its body may send it now.
    if (req.httpVersion === '1.1' && EXPECTS_CONTINUE.test(req.headers.expect ?? '') && !res.headersSent) res.writeContinue();
    callers.set(req, result.caller);
    handler(req, res);
  }

  return {
    pathPrefix: `/${service.typeName}/`,
    handle(req, res) {
      return takeRequestInTurn(req, res, () => serve(req, res));
    },
  };
}

/** Each operation with its method, or a problem for every operation or method without the other. */
function bindMethods(runner: Runner, service: DescService, problems: string[]): Bound[] {
  const methods = new Map(service.methods.map((m) => [m.name, m]));
  const bound: Bound[] = [];
  for (const operation of runner.operations) {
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
