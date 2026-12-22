# connect-surface

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief; no human has read the code. It has
> tests through real Connect clients (Connect JSON and binary, gRPC-Web, GET)
> and raw sockets, against a real command runner on PostgreSQL 18, but treat
> it as unaudited: this is where the token check is enforced for Connect.
> Details in [AI-DECLARATION.md](AI-DECLARATION.md).

The Connect endpoint of a service: each query and mutation of its GraphQL
schema is one [Connect](https://connectrpc.com) RPC method, served with
`@connectrpc/connect-node`. A call converts its request message to the
operation's variables, runs the operation's generated response document
through [graphql-command-runner](../graphql-command-runner)'s `execute`, and
converts the result back; nothing calls a resolver. The token check comes
from [jwt-tenant-auth](../jwt-tenant-auth) and runs before connect-node sees
the request.

The package has two halves:

- **The surface** (`connect-surface`): what the running service imports. It
  needs `@connectrpc/connect`, `@connectrpc/connect-node` and
  `@bufbuild/protobuf`, and nothing that writes contracts.
- **The contract generator** (`connect-surface/generate` and the
  `connect-surface-contract` command): a build-time tool. It uses
  [WunderGraph's protographic](https://github.com/wundergraph/cosmo/tree/main/protographic)
  0.25.0, an optional peer dependency that pulls in React 19 and about 60 MB.
  Install it as a dev dependency so it stays out of the service's image.

## HTTP/1.1 and HTTP/2, and native gRPC

The surface is the same code on both. `service-surfaces-host` can serve it
from two ports in one process: HTTP/1.1 on one, HTTP/2 (cleartext, by prior
knowledge) on the other, both over the same handler and database pool.
Connect, gRPC-Web and GET work on either. **Native gRPC** needs HTTP/2, so it
is served on the HTTP/2 port only; connect-node does it itself there, and the
handler has it switched on.

- **A refusal** (`src/refusal.ts`, through node-http-refusal's
  `answerAndClose`) ends the connection on HTTP/1.1, with `Connection:
  close`, and only its own stream on HTTP/2, with a reset after the answer
  and no `Connection` header. They differ because an HTTP/2 session carries
  many callers' calls at once, and a stream can be ended by itself;
  [node-http-refusal's README](../node-http-refusal/README.md) has the
  reasoning. Nothing in this package tells the two versions apart.
- **Timeouts and limits** on HTTP/2 are the host's: a call still open after
  `requestTimeoutSeconds` is ended, an idle session is closed, and one
  session has at most 100 streams. `maxRequestBodySize` applies as on
  HTTP/1.1; a gRPC message states its own length, so one over the limit is
  refused (`resource_exhausted`) without being read.
- **gRPC statuses** over HTTP/2, as the host's tests check them: 0 with the
  message; a declared error 9 (`failed_precondition`) or 5 (`not_found`) with
  the error as a detail; bad input 3; no valid token 16, trailers-only, with
  `WWW-Authenticate: Bearer`; a token without the scope 7; a handler that
  throws 13, masked; over the limit 8; an unknown method 12.

Not done:

- **`grpc-timeout` is parsed but not enforced.** connect-node refuses one
  that doesn't parse (3) and sets the handler's abort signal when it
  passes, but the command runner doesn't take a signal, so a call past its
  deadline still runs and answers. The same holds for gRPC-Web on HTTP/1.1.
- **A refused compressed message names no encodings.** The gRPC spec says
  the `unimplemented` answer should carry `grpc-accept-encoding`; connect-node
  writes that answer, and with no compression accepted it sends none.
- Streaming methods (every operation is unary), and browser preflight (CORS).

### Not verified

- A platform's HTTP/2-only mode (Cloud Run's end-to-end HTTP/2): nothing was
  deployed. A gRPC health check (`grpc.health.v1`) is not served, which is
  what a gRPC liveness probe there would need.
- Clients other than Node's. Native gRPC was tested with Node's `http2`
  client and hand-framed protobuf messages, not grpc-go, grpc-java, grpcurl
  or connect-node's own gRPC client.

## Writing the contract (the service author's workflow)

Run it whenever the schema changes, and commit all three outputs: the
`.proto`, its lock file, and the generated code.

```
npm install --save-dev connect-surface @wundergraph/protographic@0.25.0 @bufbuild/buf@1.75.0 @bufbuild/protoc-gen-es@2.17.0

npx connect-surface-contract --name media-wishlist --schema spec/schema.graphql \
  --entity-spec spec/entities/item.yaml \
  --package media_wishlist.v1 --service MediaWishlistService \
  --out proto/media_wishlist.proto
npx buf generate
```

- `connect-surface-contract` writes `proto/media_wishlist.proto` and, next to
  it, `proto/media_wishlist.proto.lock.json` (`--lock <file>` puts it
  elsewhere). It reads the lock if it exists. **Never delete or hand-edit the
  lock**: it is what keeps every field and enum value at its number.
- `--name`, `--schema` and every `--entity-spec` are the service's
  definition, as the command runner takes it: the schema without the
  framework's declarations, which the runner adds, and one `--entity-spec`
  per entity spec file. It reads them exactly as the command runner does (it
  adds the `idempotencyKey` argument to mutations, for example), with no
  database, and refuses a definition the runner would refuse.
- `buf generate` turns the `.proto` into code. A `buf.yaml` and a
  `buf.gen.yaml` like these (the ones in `test/fixtures/shelf/`):

  ```yaml
  # buf.yaml
  version: v2
  modules:
    - path: proto
  ```

  ```yaml
  # buf.gen.yaml
  version: v2
  inputs:
    - directory: proto
  plugins:
    - local: protoc-gen-es
      out: gen
      opt: target=js+dts
  ```

  `target=js+dts` because the generated TypeScript (`target=ts`) uses `enum`,
  which Node's type stripping doesn't run.
- A rebuild from an unchanged schema leaves the `.proto` and the lock
  byte-identical.

From code: `import { describeService, generateContract } from 'connect-surface/generate'`.
`generateContract({ schema, operations, packageName, serviceName, lock? })`
returns `{ proto, lock }` as text; `schema` and `operations` can come from
`describeService({ name, schema, entitySpecs })` (graphql-command-runner's,
re-exported) or from a command runner's `service`.

### What the contract looks like

protographic does the type mapping and numbers message fields through its
lock. The generator fixes what it gets wrong or leaves out:

- **One method per operation**, named after it with a capital first letter
  (`addItem` is `AddItem`), taking `<Method>Request` and returning
  `<Method>Response`. Queries are marked `NO_SIDE_EFFECTS`, which is what
  lets them be called with GET.
- **The response message is the operation's result itself**: for an
  object result its fields are the response's fields (`AddItemResponse { Item
  item = 1; }`, not wrapped in an `add_item` field). A list or scalar result
  can't be a message, so it is the one field named after the operation
  (`ItemsResponse { repeated Items items = 1; }`). Either way its numbers
  come from one lock entry of the generator's own (`responses` in the lock),
  so a result that changes shape (an object to a list, or back) never gives a
  used number to another field: the old fields' numbers and names are reserved.
- **A link** (an entity inside another entity) is a message holding the
  linked entity's `id`.
- **Declared errors aren't in the response.** Each error type (and the
  framework's `NotFound`) is a message of its own, named after the type, sent
  as a Connect error detail (below).
- **Presence:** a nullable `String`, `Int`, `Float`, `Boolean` or `ID` is a
  `google.protobuf` wrapper (protographic's own mapping); a nullable `Date`,
  `DateTime`, `Decimal` or `Cursor` becomes a `StringValue` too; a nullable
  list becomes a message of its own holding the list in `items`
  (`TagsList tags = 10`), so null stays apart from empty; a nullable enum is
  unset at `<ENUM>_UNSPECIFIED = 0`; a nullable object is an unset message.
- **Enum values** are named `<ENUM>_<VALUE>` and numbered from the lock (protographic
  numbers them by position, which renumbers them when one is inserted). A new
  value gets a number never used in its enum.
- **`reserved`**: a removed field's or enum value's number and name are
  written as `reserved` in the contract itself. A field added again gets a
  new number; its old one stays reserved.
- **Names:** every field's Connect JSON name must be its GraphQL name.
  protographic snake-cases names, and protoc camel-cases them back; for a
  camelCase name that's the same name. For one that isn't (`URLValue`,
  `my_field`) the generator refuses, naming the field.
- Comments are the schema's descriptions, one line each.

It also refuses an argument that is a list of lists. Every refusal is a
`ContractError` listing every problem.

## Mount interface

```ts
import { createConnectSurface } from 'connect-surface';
import { MediaWishlistService } from './gen/media_wishlist_pb.js';   // from buf generate

const connect = createConnectSurface({
  runner,                                  // from createCommandRunner
  authenticate: tokenCheck.authenticate,   // from createTokenCheck
  service: MediaWishlistService,           // the generated service descriptor
  maxRequestBodySize: 1024 * 1024,         // the default
  logger,                                  // { error, warn }; console by default; one that throws is ignored.
                                           // The runner logs its own failures through its logFailure.
});

// In the host's router:
if (path.startsWith(connect.pathPrefix)) return connect.handle(req, res);   // '/media_wishlist.v1.MediaWishlistService/'
// And on the server, so that Node doesn't answer `Expect: 100-continue` itself:
server.on('checkContinue', route);
```

```ts
function createConnectSurface(options: ConnectSurfaceOptions): ConnectSurface;

interface ConnectSurfaceOptions {
  runner: Pick<CommandRunner, 'service' | 'execute'>;
  authenticate: TokenCheck['authenticate'];
  service: DescService;
  maxRequestBodySize?: number;
  logger?: Logger;
}

interface ConnectSurface {
  readonly pathPrefix: string;   // `/${service.typeName}/`
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}
```

`createConnectSurface` throws a `TypeError` naming every problem, including a
contract that no longer matches the schema: an operation with no method, a
method with no operation, a query not marked free of side effects (or a
mutation that is), or a request message missing one of the operation's
arguments. Write the contract again when it says so.

Exports: `createConnectSurface` and the types `ConnectSurfaceOptions`,
`ConnectSurface`, `Runner`, `Authenticate` and `Logger`. From `connect-surface/generate`:
`generateContract`, `describeService`, `ContractError`, `protocJsonName` and
their types.

## Calls

Every method can be called over the **Connect protocol** (JSON or binary,
`POST`), over **gRPC-Web**, and, for a query, with a **Connect GET**
(`?connect=v1&encoding=json&message=…`). A mutation called with GET gets 405
from connect-node. A GET's answer carries `Cache-Control: private`, so only the
caller's own cache may keep it.

- Request fields are the operation's arguments under their GraphQL names;
  mutations not declared idempotent also take `idempotencyKey`, which the
  runner adds and handles. An enum at 0 counts as not given (the runner
  refuses that where a value is required). Any other number the enum doesn't
  have (a removed value, or a made-up one), in a field, a list or an input
  message, is refused as `invalid_argument`, never read as not given. JSON
  with an unknown enum name or an unknown field is refused the same way.
- JSON answers use the schema's field names and write zero values out
  (`"seen": false`, `"tags": {"items": []}`); a null field is absent, which is
  how protobuf JSON says null. Enum values travel as `KIND_BOOK`, not `BOOK`.

| Outcome (runner) | Connect code | HTTP (Connect protocol) | Body |
| --- | --- | --- | --- |
| A declared error | `failed_precondition` | 400 | its `message`, and a detail of the error's type (`shelf.v1.TitleTaken`) holding its fields |
| `NotFound` in a payload, or a query for one record (a nullable entity) that found none; any other null result is a success with its field unset | `not_found` | 404 | its `message` (the runner's, for the query), and a `NotFound` detail |
| Bad input (malformed values, a handler's `BadInputError`) | `invalid_argument` | 400 | the runner's message |
| A role or scope not allowed | `permission_denied` | 403 | the runner's message |
| An unexpected failure | `internal` | 500 | `Unexpected error.`; the runner logs it through its `logFailure` |
| A contract that doesn't fit what the runner returned | `internal` | 500 | `Unexpected error.`; logged as "the Connect contract is out of date" |

A caller branches on the detail's type (`findDetails(TitleTakenSchema)` in
connect-es), whose message name is the GraphQL type name. The detail's full
name carries the package (`shelf.v1.TitleTaken`), which protobuf can't leave out.

## Refusals before the body

The token check runs in `handle`, before connect-node is given the request,
for every path, method and content type. Each refusal below is answered from
the headers alone, with `Connection: close`, and the socket is destroyed once
the answer is written, so none of the body is read or waited for. (Over
HTTP/2 the answer's stream is reset instead; see above.)

| Request | Code | Connect / GET / anything else | gRPC and gRPC-Web |
| --- | --- | --- | --- |
| No valid token (missing, forged, expired, another audience, no user) | `unauthenticated` | 401 JSON, `WWW-Authenticate: Bearer` | 200, `grpc-status: 16` |
| A `Tenant-Id` the token doesn't list, a token with no tenant | `permission_denied` | 403 JSON | `grpc-status: 7` |
| Several tenants, none named, no default (jwt-tenant-auth's `tenantNotNamed`; the surface never picks one, and the answer doesn't list them); a malformed `Tenant-Id` | `invalid_argument` | 400 JSON | `grpc-status: 3` |
| The token check throws (issuer keys unreachable) | `internal` | 500 JSON, `Unexpected error.` | `grpc-status: 13` |
| A stated `Content-Length` over the limit (valid token) | `resource_exhausted` | 429 JSON | `grpc-status: 8` |

The form is picked by the request's `Content-Type`: `application/grpc-web*`
(and `application/grpc*`) get a trailers-only gRPC answer; everything else
gets the Connect protocol's JSON error. Without a valid token, a method that
doesn't exist, a wrong HTTP method and a wrong content type all get the same
401, so a caller without a token can't tell which methods exist. With one, an
unknown method is `unimplemented` (501, or `grpc-status: 12`), answered and
closed like the refusals above, and a wrong HTTP method or content type is
connect-node's 405 or 415. A token check that throws is logged by jwt-tenant-auth's
`logAuthenticateFailure`.

The reason the check isn't in connect-node's `requestGate`: connect-node
answers 404, 405 and 415 before the gate runs, so a caller without a token
could tell existing methods from missing ones. The surface writes the
refusal itself instead, with connect-es's own error encoders.

## Limits

- **Request body:** 1 MiB by default (`maxRequestBodySize`), given to
  connect-node as `readMaxBytes` (its default is about 4 GiB, and it allocates
  a buffer of the stated length before reading). A stated length over it is
  refused from the headers, as above. A body with no stated length is counted
  as it arrives, and connect-node answers `resource_exhausted` once it crosses
  the limit. Such a request is answered with keep-alive off, so the answer
  carries `Connection: close` and the connection ends once it is written,
  with nothing more read (connect-node would otherwise read and discard up
  to 256 KiB more to keep the connection). The cost: a call with no stated
  length that succeeds doesn't keep its connection either.
- **Compression:** none, either way (`acceptCompression: []`; in connect-es
  the one list sets both what a request may use and what an answer may be
  compressed with). A compressed request (`Content-Encoding: gzip` on the
  Connect protocol, `Grpc-Encoding` on gRPC-Web) is refused as
  `unimplemented`, after the token check, and nothing runs. So is a body sent
  with any transfer coding but `chunked` alone (`Transfer-Encoding: gzip,
  chunked`), which Node hands over still compressed. Nothing is ever
  decompressed, so the body limit holds for what a body would decompress to
  as well. Answers are never compressed, whatever `Accept-Encoding` says; a
  host that wants that can put it in front.
- **Refusals are small:** a refusal answered from the headers (no valid
  token among them) has a body of at most 1 KiB. A token check message that
  would make it longer gives way to `The request was refused.`
- **`Expect: 100-continue`:** the surface sends `100 Continue` itself, and
  only once the token check and the stated length have passed. This needs the
  server's `checkContinue` event routed to `handle`.
- **Pipelining:** requests on one connection are handled in turn with
  node-http-refusal's `admitRequest` (which also puts the token check before
  any `100 Continue`), so nothing pipelined behind a refusal runs.
- **How long a body may take** is the host's `requestTimeout`.

## Tests

```
npm install
npm test               # checks the sibling copies, builds, type-checks, runs every test
npm run contract:fixture   # writes the fixture's contract and code again, after a fixture schema change
```

The tests start one embedded PostgreSQL 18 cluster per run (copied from the
sibling surfaces' `test/support/cluster.ts`), give each file its own database
with a small shelf service (`test/fixtures/shelf`), and run jwt-tenant-auth's
real token check against its local issuer. Calls go through connect-es's own
clients (`createConnectTransport` with JSON, binary and GET, and
`createGrpcWebTransport`, all over HTTP/1.1); refusals and the body limit are
also checked over raw sockets. The contract tests check the committed fixture
contract is what the generator writes, rebuild it byte for byte, change the
schema (a field removed, added and added back; an enum value inserted and
one removed; a result turned from an object to a list and back, and from a
list to an object) and run `buf build` on each result. They need Node 24 or later
for `--test-global-setup`.

The siblings are installed as copies (`install-links=true`), so every package
shares one copy of `graphql`. After rebuilding a sibling, run
`npm run refresh-siblings`; `npm test` refuses to run against stale copies.
