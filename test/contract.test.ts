// Writing the contract: the fixture's committed contract is what the
// generator writes, a rebuild is byte-identical, and numbers survive a
// schema change, with removed ones reserved in the contract itself.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createConnectSurface } from '../src/index.ts';
import { ContractError, describeService, generateContract } from '../src/generate/index.ts';
import { ShelfService } from './fixtures/shelf/gen/shelf_pb.js';
import { ENTITY_SPEC_FILES, SCHEMA_FILE, shelfDefinition } from './fixtures/shelf/service.ts';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const PROTO = path.join(here, 'fixtures', 'shelf', 'proto', 'shelf.proto');
const LOCK = `${PROTO}.lock.json`;
const OPTIONS = { packageName: 'shelf.v1', serviceName: 'ShelfService' };

const shelfSchema = () => readFile(SCHEMA_FILE, 'utf8');

/** The contract for a version of the shelf schema. An item field named `edition` gets a property in the item's entity spec. */
async function contractFor(schema: string, lock?: string) {
  const definition = shelfDefinition(schema);
  const entitySpecs = definition.entitySpecs.map((spec) => (/^entity: item$/m.test(spec) && /\bedition: Int\b/.test(schema) ? `${spec}  edition:\n    type: whole-number\n` : spec));
  return generateContract({ ...describeService({ ...definition, entitySpecs }), ...OPTIONS, lock });
}

/** `buf build` on a contract, in a folder of its own: it must be a valid .proto. */
async function bufBuild(proto: string): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'contract-'));
  try {
    await mkdir(path.join(dir, 'proto'));
    await writeFile(path.join(dir, 'buf.yaml'), 'version: v2\nmodules:\n  - path: proto\n');
    await writeFile(path.join(dir, 'proto', 'shelf.proto'), proto);
    await run(process.execPath, [path.join(here, '..', 'node_modules', '@bufbuild', 'buf', 'bin', 'buf'), 'build'], { cwd: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** One message's or enum's block of the contract, by its name at the top level. */
function block(proto: string, kind: 'message' | 'enum', name: string): string {
  const start = proto.indexOf(`\n${kind} ${name} {`);
  assert.ok(start >= 0, `no ${kind} ${name}`);
  return proto.slice(start + 1, proto.indexOf('\n}\n', start) + 2);
}

describe('the fixture contract', () => {
  test('is what the generator writes, and a rebuild with its lock is byte-identical', async () => {
    const committed = { proto: await readFile(PROTO, 'utf8'), lock: await readFile(LOCK, 'utf8') };
    const fresh = await contractFor(await shelfSchema());
    assert.equal(fresh.proto, committed.proto);
    assert.equal(fresh.lock, committed.lock);
    const again = await contractFor(await shelfSchema(), committed.lock);
    assert.equal(again.proto, committed.proto);
    assert.equal(again.lock, committed.lock);
  });

  test('builds with buf', async () => {
    await bufBuild(await readFile(PROTO, 'utf8'));
  });

  test('marks queries free of side effects, so they can be called with GET, and mutations not', async () => {
    const proto = await readFile(PROTO, 'utf8');
    assert.match(proto, /rpc Item\(ItemRequest\) returns \(ItemResponse\) \{\n {4}option idempotency_level = NO_SIDE_EFFECTS;/);
    assert.match(proto, /rpc AddShelf\(AddShelfRequest\) returns \(AddShelfResponse\) \{\}/);
  });
});

describe('a schema change', () => {
  test('keeps every number, gives new fields and values new numbers, and reserves the removed ones', async () => {
    const original = await contractFor(await shelfSchema());
    const changed = (await shelfSchema())
      // Drop `note` from Item and NewItem, add `edition`, put a new enum value first and drop FILM.
      .replace(/\n {2}note: String\n/g, '\n  edition: Int\n')
      .replace('enum Kind {\n  BOOK\n  FILM\n}', 'enum Kind {\n  ALBUM\n  BOOK\n}')
      .replace('kinds: [Kind!]', 'kinds: [Kind!]');
    const second = await contractFor(changed, original.lock);
    const item = block(second.proto, 'message', 'ItemResponse');
    assert.match(item, /string id = 1;/);
    assert.match(item, /google\.protobuf\.Int32Value rating = 8;/);
    assert.match(item, /bool seen = 9;/);
    assert.match(item, /google\.protobuf\.Int32Value edition = 11;/);
    assert.match(item, /reserved 7;/);
    assert.match(item, /reserved "note";/);
    assert.doesNotMatch(item, / note = /);
    const kind = block(second.proto, 'enum', 'Kind');
    assert.match(kind, /KIND_UNSPECIFIED = 0;/);
    assert.match(kind, /KIND_BOOK = 1;/);
    assert.match(kind, /KIND_ALBUM = 3;/);
    assert.match(kind, /reserved 2;/);
    assert.match(kind, /reserved "KIND_FILM";/);
    await bufBuild(second.proto);

    // Bring `note` back: a number never used before, and the old one stays reserved; its name is free again.
    const third = await contractFor(changed.replace('\n  edition: Int\n', '\n  edition: Int\n  note: String\n'), second.lock);
    const again = block(third.proto, 'message', 'ItemResponse');
    assert.match(again, /google\.protobuf\.StringValue note = 12;/);
    assert.match(again, /reserved 7;/);
    assert.doesNotMatch(again, /reserved "note"/);
    await bufBuild(third.proto);

    // Unchanged from here: byte-identical.
    const fourth = await contractFor(changed.replace('\n  edition: Int\n', '\n  edition: Int\n  note: String\n'), third.lock);
    assert.equal(fourth.proto, third.proto);
    assert.equal(fourth.lock, third.lock);
  });

  test('an object result that becomes a list never reuses its fields\' numbers, and back again', async () => {
    const original = await contractFor(await shelfSchema());
    const listed = await contractFor((await shelfSchema()).replace('whoami: Caller!', 'whoami: [String!]!'), original.lock);
    const asList = block(listed.proto, 'message', 'WhoamiResponse');
    assert.match(asList, /repeated string whoami = 4;/);
    assert.match(asList, /reserved 1 to 3;/);
    assert.match(asList, /"tenant_id"/);
    await bufBuild(listed.proto);
    const back = await contractFor(await shelfSchema(), listed.lock);
    const asObject = block(back.proto, 'message', 'WhoamiResponse');
    assert.match(asObject, /string tenant_id = 5;/);
    assert.match(asObject, /string user_id = 6;/);
    assert.match(asObject, /string roles = 7;/);
    assert.match(asObject, /reserved 1 to 4;/);
    assert.match(asObject, /reserved "whoami";/);
    await bufBuild(back.proto);
  });

  test('a list result that becomes an object never reuses the list\'s number', async () => {
    const original = await contractFor(await shelfSchema());
    const changed = await contractFor((await shelfSchema()).replace('items(kinds: [Kind!], except: Kind): [Item!]!', 'items(kinds: [Kind!], except: Kind): Shelf!'), original.lock);
    const items = block(changed.proto, 'message', 'ItemsResponse');
    assert.match(items, /string id = 2;/);
    assert.match(items, /string name = 3;/);
    assert.match(items, /reserved 1;/);
    assert.match(items, /reserved "items";/);
    await bufBuild(changed.proto);
  });
});

describe('schemas the contract refuses', () => {
  test('a field whose Connect JSON name would differ from its GraphQL name', async () => {
    // On a value type, which no entity spec has to list.
    const schema = (await shelfSchema()).replace('  roles: String!\n', '  roles: String!\n  URLValue: String\n');
    await assert.rejects(contractFor(schema), (error: unknown) => error instanceof ContractError && /URLValue would travel over Connect JSON under another name/.test(error.message));
  });

  test('an argument that is a list of lists', async () => {
    const schema = (await shelfSchema()).replace('whoami: Caller!', 'whoami(grid: [[Int!]!]): Caller!');
    await assert.rejects(contractFor(schema), (error: unknown) => error instanceof ContractError && /grid is a list of lists/.test(error.message));
  });
});

describe('the build-time tool', () => {
  test('the command writes the contract and its lock next to it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'contract-cli-'));
    try {
      const out = path.join(dir, 'proto', 'shelf.proto');
      const cli = path.join(here, '..', 'src', 'generate', 'cli.ts');
      const specs = ENTITY_SPEC_FILES.flatMap((file) => ['--entity-spec', file]);
      const args = [cli, '--name', 'shelf', '--schema', SCHEMA_FILE, ...specs, '--package', 'shelf.v1', '--service', 'ShelfService', '--out', out];
      await run(process.execPath, args);
      assert.equal(await readFile(out, 'utf8'), await readFile(PROTO, 'utf8'));
      assert.equal(await readFile(`${out}.lock.json`, 'utf8'), await readFile(LOCK, 'utf8'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('stays out of the running surface: nothing outside src/generate imports it or protographic', async () => {
    const { readdir } = await import('node:fs/promises');
    const src = path.join(here, '..', 'src');
    for (const file of (await readdir(src)).filter((f) => f.endsWith('.ts'))) {
      assert.doesNotMatch(await readFile(path.join(src, file), 'utf8'), /protographic|\.\/generate/, file);
    }
  });
});

describe('starting the surface', () => {
  test('refuses a contract that does not match the operations', () => {
    const runner = {
      service: {
        operations: [{ name: 'item', kind: 'query', responseDocument: 'query item($id: ID!) { item(id: $id) { id } }' }, { name: 'extra', kind: 'mutation', responseDocument: 'mutation extra { extra }' }],
      },
      execute: async () => ({}),
    } as never;
    assert.throws(
      () => createConnectSurface({ runner, authenticate: async () => ({}) as never, service: ShelfService }),
      (error: unknown) => error instanceof TypeError && /no method Extra/.test(error.message) && /method AddItem has no operation/.test(error.message),
    );
  });
});
