// Calling every kind of operation through real Connect clients, over the
// Connect protocol (JSON and binary), gRPC-Web and GET, against the real
// runner on PostgreSQL.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Code, ConnectError } from '@connectrpc/connect';
import { isWireId, newWireId } from './support/ids.ts';
import { Kind, NotFoundSchema, TitleTakenSchema } from './fixtures/shelf/gen/shelf_pb.js';
import { startService, tenantA, WAYS, type TestService } from './support/service.ts';

let service: TestService;
let member: string;
before(async () => {
  service = await startService('calls');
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

const newItem = (title: string, more: Record<string, unknown> = {}) => ({ item: { title, kind: Kind.BOOK, addedOn: '2026-03-01', ...more } });

for (const way of WAYS) {
  describe(`over ${way}`, () => {
    test('a mutation and a query return the operation result itself, with links as messages', async () => {
      const client = service.client(way, member);
      const shelf = await client.addShelf({ name: `Hall ${way}` });
      assert.ok(isWireId(shelf.id));
      assert.equal(shelf.name, `Hall ${way}`);
      const added = await client.addItem({ ...newItem(`Dune ${way}`, { price: '12.50', tags: { items: ['sf', 'classic'] } }), shelfId: shelf.id });
      const item = added.item!;
      assert.ok(isWireId(item.id), item.id);
      assert.equal(item.kind, Kind.BOOK);
      assert.deepEqual(item.shelf, { $typeName: 'shelf.v1.AddItemResponse.Item.Shelf', id: shelf.id });
      assert.equal(item.price, '12.50');
      assert.deepEqual(item.tags?.items, ['sf', 'classic']);
      const read = await client.item({ id: item.id });
      assert.equal(read.title, `Dune ${way}`);
      assert.equal(read.addedOn, '2026-03-01');
      assert.equal(read.shelf?.id, shelf.id);
    });

    test('null stays apart from the zero value', async () => {
      const client = service.client(way, member);
      const bare = (await client.addItem(newItem(`Bare ${way}`))).item!;
      assert.equal(bare.note, undefined);
      assert.equal(bare.rating, undefined);
      assert.equal(bare.price, undefined);
      assert.equal(bare.tags, undefined);
      const zero = (await client.addItem(newItem(`Zero ${way}`, { note: '', rating: 0, price: '0', tags: { items: [] } }))).item!;
      assert.equal(zero.note, '');
      assert.equal(zero.rating, 0);
      assert.equal(zero.price, '0');
      assert.deepEqual(zero.tags?.items, []);
    });

    test('a declared error is its Connect code, with its type and fields as a detail', async () => {
      const client = service.client(way, member);
      const shelf = await client.addShelf({ name: `Taken shelf ${way}` });
      await client.addItem({ ...newItem(`Taken ${way}`), shelfId: shelf.id });
      const error = await refusal(client.addItem(newItem(`Taken ${way}`)));
      assert.equal(error.code, Code.FailedPrecondition);
      assert.equal(error.rawMessage, 'An item with that title exists.');
      const [detail] = error.findDetails(TitleTakenSchema);
      assert.equal(detail?.message, 'An item with that title exists.');
      assert.equal(detail?.item?.title, `Taken ${way}`);
      // A link inside the error's fields is a message holding the ID, as in a result.
      assert.equal(detail?.item?.shelf?.id, shelf.id);
      const missing = await refusal(client.removeItem({ id: '0'.repeat(26) }));
      assert.equal(missing.code, Code.NotFound);
      assert.equal(missing.findDetails(NotFoundSchema)[0]?.message, 'No item has that ID.');
    });

    test('a null result that is not an entity is a success, its presence holder left unset', async () => {
      const answer = await service.client(way, member).noTags({});
      assert.equal(answer.noTags, undefined, 'null, not an empty list');
      const none = await service.client(way, member).noCaller({});
      assert.equal(none.tenantId, '');
      assert.equal(none.userId, '');
    });

    test('a query for an ID that matches nothing is not found', async () => {
      const error = await refusal(service.client(way, member).item({ id: '0'.repeat(26) }));
      assert.equal(error.code, Code.NotFound);
      const [detail] = error.findDetails(NotFoundSchema);
      assert.ok(detail?.message, 'a NotFound detail with a message');
      assert.equal(error.rawMessage, detail.message);
    });
  });
}

describe('outcomes', () => {
  const client = () => service.client('connect-json', member);

  test('malformed values are bad input', async () => {
    assert.equal((await refusal(client().item({ id: 'not-an-id' }))).code, Code.InvalidArgument);
    assert.equal((await refusal(client().addItem(newItem('Bad date', { addedOn: '2026-13-01' })))).code, Code.InvalidArgument);
    assert.equal((await refusal(client().addItem(newItem('Bad decimal', { price: '1e3' })))).code, Code.InvalidArgument);
    // A required enum left at 0 was not given.
    assert.equal((await refusal(client().addItem({ item: { title: 'No kind', addedOn: '2026-01-01' } }))).code, Code.InvalidArgument);
  });

  test('an uppercase ID is accepted, and IDs come back lowercase', async () => {
    const item = (await client().addItem(newItem('Case'))).item!;
    const read = await client().item({ id: item.id.toUpperCase() });
    assert.equal(read.id, item.id);
  });

  test('a handler refusing its arguments is bad input', async () => {
    const item = (await client().addItem(newItem('Rename me'))).item!;
    const error = await refusal(client().renameItem({ id: item.id, title: '  ' }));
    assert.equal(error.code, Code.InvalidArgument);
    assert.equal(error.rawMessage, 'A title must not be blank.');
  });

  test('a role the operation does not allow is permission denied', async () => {
    assert.equal((await refusal(client().adminReport({}))).code, Code.PermissionDenied);
    const admin = await service.token({ tenants: { [tenantA]: ['ADMIN'] } });
    assert.equal((await service.client('connect-json', admin).adminReport({})).adminReport, 'all good');
  });

  test('a token without the scope is permission denied, and nothing changes', async () => {
    const readOnly = await service.token({ scopes: ['shelf:read'] });
    const error = await refusal(service.client('connect-json', readOnly).addShelf({ name: 'Never' }));
    assert.equal(error.code, Code.PermissionDenied);
    const rows = await service.db.connect('postgres').unsafe(`select count(*)::int n from shelf where name = 'Never'`);
    assert.equal(rows[0]!.n, 0);
  });

  test('an unexpected failure is internal, with no detail and nothing kept', async () => {
    const error = await refusal(client().addItemThenThrow({ title: 'Thrown' }));
    assert.equal(error.code, Code.Internal);
    assert.equal(error.rawMessage, 'Unexpected error.');
    assert.equal(error.details.length, 0);
    assert.doesNotMatch(JSON.stringify(error), /secret|handler\.ts/);
    const rows = await service.db.connect('postgres').unsafe(`select count(*)::int n from item where title = 'Thrown'`);
    assert.equal(rows[0]!.n, 0);
    // The runner logs it, by the operation and never the message; the surface has nothing of its own to log.
    assert.ok(service.failures.some((f) => f.operation === 'addItemThenThrow'));
    assert.doesNotMatch(JSON.stringify(service.failures), /secret internal detail/);
    assert.ok(!service.logs.some((l) => JSON.stringify(l).includes('secret internal detail')));
  });

  test('a list argument keeps null apart from empty', async () => {
    const film = (await client().addItem(newItem('A film', { kind: Kind.FILM }))).item!;
    const all = await client().items({});
    assert.ok(all.items.some((i) => i.id === film.id));
    const none = await client().items({ kinds: { items: [] } });
    assert.equal(none.items.length, 0);
    const films = await client().items({ kinds: { items: [Kind.FILM] } });
    assert.ok(films.items.length >= 1 && films.items.every((i) => i.kind === Kind.FILM));
  });

  test('a nullable enum left out is not given; an unknown value is refused, never read as not given', async () => {
    const film = (await client().addItem(newItem('Not a book', { kind: Kind.FILM }))).item!;
    const noBooks = await client().items({ except: Kind.BOOK });
    assert.ok(noBooks.items.some((i) => i.id === film.id) && noBooks.items.every((i) => i.kind !== Kind.BOOK));
    const all = await client().items({ except: Kind.UNSPECIFIED });
    assert.ok(all.items.some((i) => i.kind === Kind.BOOK));

    const binary = service.client('connect-binary', member);
    assert.equal((await refusal(binary.items({ except: 999 as Kind }))).code, Code.InvalidArgument);
    assert.equal((await refusal(binary.items({ kinds: { items: [Kind.FILM, 999 as Kind] } }))).code, Code.InvalidArgument);
    assert.equal((await refusal(binary.addItem(newItem('Odd kind', { kind: 999 as Kind })))).code, Code.InvalidArgument);

    const { raw } = await import('./support/raw.ts');
    const post = (body: string) =>
      raw(service.port, `POST /shelf.v1.ShelfService/Items HTTP/1.1\nHost: x\nAuthorization: Bearer ${member}\nContent-Type: application/json\nConnection: close\nContent-Length: ${body.length}`, body);
    for (const body of ['{"except":"KIND_ALBUM"}', '{"except":999}', '{"kinds":{"items":["KIND_ALBUM"]}}', '{"except":"KIND_FILM","limit":3}']) {
      const answer = await post(body);
      assert.equal(JSON.parse(answer.body).code, 'invalid_argument', body);
    }
    assert.equal((await post('{"except":"KIND_FILM"}')).status, 200);
  });

  test('a repeated call with the same idempotency key returns the first result', async () => {
    const first = await client().addShelf({ name: 'Keyed', idempotencyKey: 'key-1' });
    const again = await client().addShelf({ name: 'Keyed', idempotencyKey: 'key-1' });
    assert.equal(again.id, first.id);
    const other = await refusal(client().addShelf({ name: 'Other', idempotencyKey: 'key-1' }));
    assert.equal(other.code, Code.InvalidArgument);
  });

  test('each tenant sees only its own rows', async () => {
    const item = (await client().addItem(newItem('Mine'))).item!;
    const stranger = await service.token({ tenants: { [newWireId()]: ['MEMBER'] } });
    const error = await refusal(service.client('connect-json', stranger).item({ id: item.id }));
    assert.equal(error.code, Code.NotFound);
  });
});

describe('GET', () => {
  test('a query can be called with GET, and only the caller may cache the answer', async () => {
    const item = (await service.client('connect-json', member).addItem(newItem('Got'))).item!;
    const read = await service.client('connect-json', member, { useHttpGet: true }).item({ id: item.id });
    assert.equal(read.title, 'Got');
    const message = encodeURIComponent(JSON.stringify({ id: item.id }));
    const response = await fetch(`${service.base}/shelf.v1.ShelfService/Item?connect=v1&encoding=json&message=${message}`, {
      headers: { authorization: `Bearer ${member}` },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private');
    const body = (await response.json()) as Record<string, unknown>;
    // The answer is the item itself, under the schema's own field names, zero values included.
    assert.equal(body['id'], item.id);
    assert.equal(body['addedOn'], '2026-03-01');
    assert.equal(body['seen'], false);
    assert.equal(body['kind'], 'KIND_BOOK');
    assert.deepEqual(body['shelf'], undefined);
    assert.ok(!('item' in body));
  });

  test('a mutation cannot be called with GET', async () => {
    const message = encodeURIComponent(JSON.stringify({ name: 'By GET' }));
    const response = await fetch(`${service.base}/shelf.v1.ShelfService/AddShelf?connect=v1&encoding=json&message=${message}`, {
      headers: { authorization: `Bearer ${member}` },
    });
    assert.equal(response.status, 405);
    await response.arrayBuffer();
  });
});

describe('the same data as the other surfaces', () => {
  test('a JSON POST answers with the generated response fields under their GraphQL names', async () => {
    const response = await fetch(`${service.base}/shelf.v1.ShelfService/AddItem`, {
      method: 'POST',
      headers: { authorization: `Bearer ${member}`, 'content-type': 'application/json' },
      body: JSON.stringify({ item: { title: 'Raw', kind: 'KIND_FILM', addedOn: '2026-02-02', rating: 4 } }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { item: Record<string, unknown> };
    assert.deepEqual(Object.keys(body), ['item']);
    assert.deepEqual(Object.keys(body.item).sort(), ['addedOn', 'id', 'kind', 'rating', 'seen', 'title']);
    assert.equal(body.item['rating'], 4);
  });
});
