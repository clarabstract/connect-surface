// One shelf service per test file: a real command runner on its own test
// database, jwt-tenant-auth's real token check against its local issuer, and
// the Connect surface on a real Node HTTP/1.1 server.
import http from 'node:http';
import net from 'node:net';
import { createClient, type Client, type Interceptor, type Transport } from '@connectrpc/connect';
import { createConnectTransport, createGrpcWebTransport } from '@connectrpc/connect-node';
import { createCommandRunner, IDEMPOTENCY_KEY_TABLE_SQL, type CommandRunner, type FailureRecord } from 'graphql-command-runner';
import { createTokenCheck, type TokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer, type LocalTokenRequest } from 'jwt-tenant-auth/local-issuer';
import { createConnectSurface, type ConnectSurfaceOptions, type Logger } from '../../src/index.ts';
import { ShelfService } from '../fixtures/shelf/gen/shelf_pb.js';
import { handlers, shelfDefinition, shelfTables } from '../fixtures/shelf/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from './cluster.ts';
import { newWireId } from './ids.ts';

export const AUDIENCE = 'https://shelf.example.test/mcp';
export const READ = 'shelf:read';
export const WRITE = 'shelf:write';

export interface LogLine {
  level: 'error' | 'warn';
  message: string;
  details?: Record<string, unknown>;
}

/** The three ways a client calls a method over HTTP/1.1. */
export type Way = 'connect-json' | 'connect-binary' | 'grpc-web';
export const WAYS: readonly Way[] = ['connect-json', 'connect-binary', 'grpc-web'];

export type ShelfClient = Client<typeof ShelfService>;

export interface TestService {
  base: string;
  port: number;
  issuer: LocalIssuer;
  runner: CommandRunner;
  tokenCheck: TokenCheck;
  db: TestDatabase;
  logs: LogLine[];
  /** What the runner logged of each `internal` outcome. */
  failures: FailureRecord[];
  /** A token for a new user in `tenants` (tenant -> roles); the first tenant is the default. */
  token(request?: Partial<LocalTokenRequest>): Promise<string>;
  /** A generated client for the service, sending `token` (and any other headers) on every call. */
  client(way: Way, token?: string, options?: { headers?: Record<string, string>; useHttpGet?: boolean }): ShelfClient;
  /** Another server on the same runner, with the surface given other options. */
  serve(options: Partial<ConnectSurfaceOptions>): Promise<{ base: string; port: number; close(): Promise<void> }>;
  close(): Promise<void>;
}

export const tenantA = newWireId();
export const tenantB = newWireId();

async function listen(options: ConnectSurfaceOptions) {
  const surface = createConnectSurface(options);
  const route = (req: http.IncomingMessage, res: http.ServerResponse) => {
    req.on('error', () => {});
    // The host's router: every path under the service's prefix, and every other path too, so tests can try them.
    void surface.handle(req, res);
  };
  const server = http.createServer({ requestTimeout: 10_000 }, route);
  server.on('checkContinue', route);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function transportFor(base: string, way: Way, headers: Record<string, string>, useHttpGet = false): Transport {
  const withHeaders: Interceptor = (next) => async (req) => {
    for (const [name, value] of Object.entries(headers)) req.header.set(name, value);
    return next(req);
  };
  const interceptors = [withHeaders];
  if (way === 'grpc-web') return createGrpcWebTransport({ baseUrl: base, httpVersion: '1.1', interceptors });
  return createConnectTransport({ baseUrl: base, httpVersion: '1.1', useBinaryFormat: way === 'connect-binary', useHttpGet, interceptors });
}

export async function startService(label: string): Promise<TestService> {
  const db = await createTestDatabase(label);
  await db.migrate(`${shelfTables(ROLES.service)}
${IDEMPOTENCY_KEY_TABLE_SQL}
GRANT SELECT, INSERT, UPDATE ON idempotency_key TO ${ROLES.service};`);
  const sql = db.connect(ROLES.service);
  const logs: LogLine[] = [];
  const logger: Logger = {
    error: (message, details) => logs.push({ level: 'error', message, ...(details ? { details } : {}) }),
    warn: (message, details) => logs.push({ level: 'warn', message, ...(details ? { details } : {}) }),
  };
  const failures: FailureRecord[] = [];
  const runner = await createCommandRunner({ ...shelfDefinition(), handlers, sql, logFailure: (failure) => failures.push(failure) });
  const issuer = await startLocalIssuer({ mode: 'test' });
  const tokenCheck = createTokenCheck({ mode: 'test', audience: AUDIENCE, trustedIssuers: [issuer.trustedIssuer] });
  const options: ConnectSurfaceOptions = { runner, authenticate: tokenCheck.authenticate, service: ShelfService, logger };
  const main = await listen(options);
  const extra: { close(): Promise<void> }[] = [];

  return {
    ...main,
    issuer,
    runner,
    tokenCheck,
    db,
    logs,
    failures,
    token(request = {}) {
      const tenants = request.tenants ?? { [tenantA]: ['MEMBER'] };
      return issuer.issueToken({
        audience: AUDIENCE,
        userId: newWireId(),
        tenants,
        defaultTenant: Object.keys(tenants)[0],
        scopes: [READ, WRITE],
        ...request,
      });
    },
    client(way, token, options = {}) {
      const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...options.headers };
      return createClient(ShelfService, transportFor(main.base, way, headers, options.useHttpGet));
    },
    async serve(more) {
      const server = await listen({ ...options, ...more });
      extra.push(server);
      return server;
    },
    async close() {
      await Promise.all(extra.map((s) => s.close()));
      await main.close();
      await issuer.close();
      await db.drop();
    },
  };
}
