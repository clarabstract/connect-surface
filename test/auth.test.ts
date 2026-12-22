// The token check before any body is read, refusals in each protocol's own
// form, and the body limit.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Code, ConnectError } from '@connectrpc/connect';
import { decodeId, newWireId } from './support/ids.ts';
import { Kind } from './fixtures/shelf/gen/shelf_pb.js';
import { raw } from './support/raw.ts';
import { startService, tenantA, tenantB, WAYS, type TestService } from './support/service.ts';

let service: TestService;
let member: string;
before(async () => {
  service = await startService('auth');
  member = await service.token();
});
after(() => service.close());

async function refusal(call: Promise<unknown>): Promise<ConnectError> {
  try {
    await call;
  } catch (error) {
    return ConnectError.from(error);
  }
  assert.fail('the call was not refused');
}

const PATH = '/shelf.v1.ShelfService/AddShelf';

describe('without a valid token', () => {
  for (const way of WAYS) {
    test(`${way}: refused as unauthenticated, and nothing runs`, async () => {
      const none = await refusal(service.client(way).addShelf({ name: `Ghost ${way}` }));
      assert.equal(none.code, Code.Unauthenticated);
      const forged = await refusal(service.client(way, `${member.slice(0, -4)}AAAA`).addShelf({ name: `Ghost ${way}` }));
      assert.equal(forged.code, Code.Unauthenticated);
      const rows = await service.db.connect('postgres').unsafe(`select count(*)::int n from shelf where name like 'Ghost%'`);
      assert.equal(rows[0]!.n, 0);
    });
  }

  test('GET: refused as unauthenticated', async () => {
    const error = await refusal(service.client('connect-json', undefined, { useHttpGet: true }).item({ id: newWireId() }));
    assert.equal(error.code, Code.Unauthenticated);
  });

  test('a token for another audience is refused', async () => {
    const other = await service.token({ audience: 'https://elsewhere.example.test/mcp' });
    assert.equal((await refusal(service.client('connect-json', other).whoami({}))).code, Code.Unauthenticated);
  });

  test('the Connect form: 401 with a Bearer challenge, the same whether the method exists or not', async () => {
    for (const path of [PATH, '/shelf.v1.ShelfService/NoSuchMethod', '/elsewhere']) {
      for (const method of ['POST', 'GET', 'PUT']) {
        const answer = await raw(service.port, `${method} ${path} HTTP/1.1\nHost: x\nContent-Type: text/plain\nContent-Length: 0`);
        assert.equal(answer.status, 401, `${method} ${path}`);
        assert.equal(answer.headers['www-authenticate'], 'Bearer');
        assert.equal(JSON.parse(answer.body).code, 'unauthenticated');
        assert.ok(Buffer.byteLength(answer.body, 'latin1') <= 1024, `${answer.body.length} bytes`);
        assert.equal(answer.closed, true);
      }
    }
  });

  test('a refusal stays within 1 KiB whatever message the token check gives', async () => {
    const wordy = await service.serve({ authenticate: async () => ({ ok: false, outcome: 'unauthenticated', message: `No. ${'x'.repeat(5000)}` }) });
    try {
      const answer = await raw(wordy.port, `POST ${PATH} HTTP/1.1\nHost: x\nContent-Type: application/json\nContent-Length: 2`, '{}');
      assert.equal(answer.status, 401);
      assert.ok(Buffer.byteLength(answer.body, 'latin1') <= 1024, `${answer.body.length} bytes`);
      assert.deepEqual(JSON.parse(answer.body), { code: 'unauthenticated', message: 'The request was refused.' });
      const grpcWeb = await raw(wordy.port, `POST ${PATH} HTTP/1.1\nHost: x\nContent-Type: application/grpc-web+proto\nContent-Length: 5`, Buffer.alloc(5));
      assert.equal(grpcWeb.headers['grpc-status'], '16');
      assert.ok(grpcWeb.text.length <= 1024, `${grpcWeb.text.length} bytes in all`);
    } finally {
      await wordy.close();
    }
  });

  test('the gRPC-Web form: a trailers-only answer with status 16', async () => {
    const answer = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nContent-Type: application/grpc-web+proto\nContent-Length: 5`, Buffer.alloc(5));
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['grpc-status'], '16');
    assert.equal(answer.closed, true);
  });

  test('refused from the headers: no body is waited for, and the connection closes', async () => {
    const started = Date.now();
    // A stated length of 50 MB, and none of it sent.
    const answer = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nContent-Type: application/json\nContent-Length: 50000000`, '', 3000);
    assert.equal(answer.status, 401);
    assert.equal(answer.closed, true);
    assert.ok(Date.now() - started < 1500, `answered after ${Date.now() - started} ms`);
  });

  test('Expect: 100-continue gets the refusal and no 100', async () => {
    const answer = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nContent-Type: application/json\nContent-Length: 20\nExpect: 100-continue`);
    assert.doesNotMatch(answer.text, /100 Continue/);
    assert.equal(answer.status, 401);
  });

  test('an unknown method with a valid token is unimplemented, its body unread, and the connection closes', async () => {
    const started = Date.now();
    // A stated length within the limit, and none of it sent.
    const answer = await raw(service.port, `POST /shelf.v1.ShelfService/NoSuchMethod HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nContent-Length: 1000`, '', 3000);
    assert.equal(JSON.parse(answer.body).code, 'unimplemented');
    assert.equal(answer.closed, true);
    assert.ok(Date.now() - started < 1500, `answered after ${Date.now() - started} ms`);
    const grpcWeb = await raw(service.port, `POST /shelf.v1.ShelfService/NoSuchMethod HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/grpc-web+proto\nContent-Length: 5`, Buffer.alloc(5));
    assert.equal(grpcWeb.headers['grpc-status'], String(Code.Unimplemented));
    assert.equal(grpcWeb.closed, true);
  });
});

describe('compression', () => {
  test('a compressed request is refused as unimplemented, and nothing runs', async () => {
    const { gzipSync } = await import('node:zlib');
    const body = gzipSync('{"name":"Gzipped"}');
    const answer = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nContent-Encoding: gzip\nContent-Length: ${body.length}`, body);
    assert.equal(answer.status, 501);
    assert.equal(JSON.parse(answer.body).code, 'unimplemented');
    const grpcWeb = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/grpc-web+proto\nGrpc-Encoding: gzip\nContent-Length: 5`, Buffer.alloc(5));
    assert.match(grpcWeb.text, /grpc-status: ?12\b/i);
    const rows = await service.db.connect('postgres').unsafe(`select count(*)::int n from shelf where name = 'Gzipped'`);
    assert.equal(rows[0]!.n, 0);
  });

  test('a transfer coding other than chunked is refused, after the token check, and nothing runs', async () => {
    const { gzipSync } = await import('node:zlib');
    const gzipped = gzipSync('{"name":"Transfer gzipped"}');
    const body = `${gzipped.length.toString(16)}\r\n${gzipped.toString('latin1')}\r\n0\r\n\r\n`;
    // (Node's own parser refuses some codings, such as `chunked, chunked`, with a bare 400 before the surface sees them.)
    for (const coding of ['gzip, chunked', 'deflate, chunked', 'x-custom, chunked']) {
      const answer = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nTransfer-Encoding: ${coding}\nConnection: close`, Buffer.from(body, 'latin1'));
      assert.equal(JSON.parse(answer.body).code, 'unimplemented', coding);
      assert.equal(answer.closed, true);
    }
    // Without a valid token it is still unauthenticated first.
    const anonymous = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nContent-Type: application/json\nTransfer-Encoding: gzip, chunked`, Buffer.from(body, 'latin1'));
    assert.equal(anonymous.status, 401);
    const rows = await service.db.connect('postgres').unsafe(`select count(*)::int n from shelf where name = 'Transfer gzipped'`);
    assert.equal(rows[0]!.n, 0);
  });

  test('an answer is never compressed, whatever the caller accepts', async () => {
    // Well over the library's 1 KiB threshold for compressing an answer.
    const body = JSON.stringify({ name: `Long ${'x'.repeat(4000)}` });
    const answer = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nAccept-Encoding: gzip, br\nContent-Length: ${body.length}`, body);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['content-encoding'], undefined);
    assert.match(answer.body, /x{4000}/);
  });
});

describe('the tenant', () => {
  test('a Tenant-Id the token does not list is not allowed', async () => {
    const error = await refusal(service.client('connect-json', member, { headers: { 'tenant-id': tenantB } }).whoami({}));
    assert.equal(error.code, Code.PermissionDenied);
  });

  test('a Tenant-Id the token lists picks the tenant', async () => {
    const both = await service.token({ tenants: { [tenantA]: ['MEMBER'], [tenantB]: ['MEMBER'] } });
    const who = await service.client('connect-json', both, { headers: { 'tenant-id': tenantB } }).whoami({});
    assert.equal(who.tenantId, decodeId(tenantB));
  });

  test('a token that lists several tenants, marks no default and a request that names none is bad input, and no tenant is picked', async () => {
    const several = await service.token({ tenants: { [tenantA]: ['MEMBER'], [tenantB]: ['MEMBER'] }, defaultTenant: undefined });
    for (const way of WAYS) {
      const error = await refusal(service.client(way, several).addShelf({ name: `Unnamed ${way}` }));
      assert.equal(error.code, Code.InvalidArgument, way);
      // Only the message: never the token's list of tenants.
      assert.doesNotMatch(JSON.stringify({ message: error.rawMessage, metadata: [...error.metadata] }), new RegExp(`${tenantA}|${tenantB}`, 'i'));
      assert.equal(error.details.length, 0);
    }
    const rows = await service.db.connect('postgres').unsafe(`select count(*)::int n from shelf where name like 'Unnamed%'`);
    assert.equal(rows[0]!.n, 0);
    // Refused from the headers alone, before the body: the connection closes.
    const answer = await raw(service.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${several}\nContent-Type: application/json\nContent-Length: 1000`, '', 3000);
    assert.equal(answer.status, 400);
    assert.equal(JSON.parse(answer.body).code, 'invalid_argument');
    assert.doesNotMatch(answer.text, new RegExp(`${tenantA}|${tenantB}`, 'i'));
    assert.equal(answer.closed, true);
    // Naming one of them runs the call there.
    const who = await service.client('connect-json', several, { headers: { 'tenant-id': tenantB } }).whoami({});
    assert.equal(who.tenantId, decodeId(tenantB));
  });

  test('a token that lists only one tenant but marks no default runs there', async () => {
    const one = await service.token({ tenants: { [tenantB]: ['MEMBER'] }, defaultTenant: undefined });
    const who = await service.client('connect-json', one).whoami({});
    assert.equal(who.tenantId, decodeId(tenantB));
  });

  test('a Tenant-Id that is not an ID is bad input', async () => {
    const error = await refusal(service.client('connect-json', member, { headers: { 'tenant-id': 'not-an-id' } }).whoami({}));
    assert.equal(error.code, Code.InvalidArgument);
  });

  test('a token that fails to check is an internal error, not unauthenticated', async () => {
    const broken = await service.serve({
      authenticate: async () => {
        throw new Error('issuer down');
      },
    });
    try {
      const answer = await raw(broken.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer x\nContent-Type: application/json\nContent-Length: 2`, '{}');
      assert.equal(answer.status, 500);
      assert.deepEqual(JSON.parse(answer.body), { code: 'internal', message: 'Unexpected error.' });
    } finally {
      await broken.close();
    }
  });
});

describe('the body limit', () => {
  let small: Awaited<ReturnType<TestService['serve']>>;
  before(async () => {
    small = await service.serve({ maxRequestBodySize: 1000 });
  });
  after(() => small.close());

  test('a stated length over the limit is refused before the body, and the connection closes', async () => {
    const answer = await raw(small.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nContent-Length: 1001`);
    assert.equal(answer.status, 429);
    assert.equal(JSON.parse(answer.body).code, 'resource_exhausted');
    assert.equal(answer.closed, true);
  });

  test('a body with no stated length is counted as it arrives', async () => {
    const chunk = `{"name":"${'x'.repeat(2000)}"}`;
    const body = `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`;
    const answer = await raw(small.port, `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nTransfer-Encoding: chunked`, body);
    assert.equal(answer.status, 429);
    assert.equal(JSON.parse(answer.body).code, 'resource_exhausted');
    assert.equal(answer.headers['connection'], 'close');
    assert.equal(answer.closed, true);
  });

  test('a body with no stated length is refused once it passes the limit, without waiting for the rest', async () => {
    const started = Date.now();
    // Over the limit, and never finished: the answer must not wait for the rest of the body.
    const chunk = 'x'.repeat(2000);
    const answer = await raw(
      small.port,
      `POST ${PATH} HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nTransfer-Encoding: chunked`,
      `${chunk.length.toString(16)}\r\n${chunk}\r\n`,
      3000,
    );
    assert.equal(JSON.parse(answer.body).code, 'resource_exhausted');
    assert.equal(answer.headers['connection'], 'close');
    assert.equal(answer.closed, true);
    assert.ok(Date.now() - started < 1500, `closed after ${Date.now() - started} ms`);
  });

  test('a message within the limit is served', async () => {
    const { createClient } = await import('@connectrpc/connect');
    const { ShelfService } = await import('./fixtures/shelf/gen/shelf_pb.js');
    const { transportFor } = await import('./support/service.ts');
    const client = createClient(ShelfService, transportFor(small.base, 'connect-json', { authorization: `Bearer ${member}` }));
    const item = await client.addItem({ item: { title: 'Small', kind: Kind.BOOK, addedOn: '2026-01-01' } });
    assert.equal(item.item?.title, 'Small');
  });
});
