// Handlers and tables for the shelf test service. Handlers never name the
// tenant: the tables' defaults and policies supply it.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TransactionSql } from 'postgres';
import { BadInputError, newId, type Handler } from 'graphql-command-runner';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_FILE = path.join(here, 'schema.graphql');
export const ENTITY_SPEC_FILES = [path.join(here, 'entities', 'item.yaml'), path.join(here, 'entities', 'shelf.yaml')];

/** The shelf service's definition, as the runner and the contract generator take it. */
export function shelfDefinition(schema = readFileSync(SCHEMA_FILE, 'utf8')) {
  return { name: 'shelf', schema, entitySpecs: ENTITY_SPEC_FILES.map((file) => readFileSync(file, 'utf8')) };
}

const walled = (table: string, serviceLogin: string) => `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON ${table} AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON ${table} USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${serviceLogin};
`;

export function shelfTables(serviceLogin: string): string {
  return `
CREATE TABLE shelf (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE item (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  title text NOT NULL,
  kind text NOT NULL,
  shelf_id uuid,
  added_on date NOT NULL,
  price numeric,
  note text,
  rating int,
  tags text[],
  seen boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT item_title_key UNIQUE (tenant_id, title),
  FOREIGN KEY (tenant_id, shelf_id) REFERENCES shelf (tenant_id, id)
);
${walled('shelf', serviceLogin)}
${walled('item', serviceLogin)}
`;
}

interface ItemRow {
  id: string;
  title: string;
  kind: string;
  shelf_id: string | null;
  shelf_name: string | null;
  added_on: Date;
  price: string | null;
  note: string | null;
  rating: number | null;
  tags: string[] | null;
  seen: boolean;
}

const COLUMNS = 'id, title, kind, shelf_id, (select s.name from shelf s where s.id = shelf_id) as shelf_name, added_on, price, note, rating, tags, seen';

const toItem = (row: ItemRow) => ({
  id: row.id,
  title: row.title,
  kind: row.kind.toUpperCase(),
  shelf: row.shelf_id ? { id: row.shelf_id, name: row.shelf_name } : null,
  addedOn: row.added_on,
  price: row.price,
  note: row.note,
  rating: row.rating,
  tags: row.tags,
  seen: row.seen,
});

interface NewItem {
  title: string;
  kind: string;
  addedOn: string;
  price?: string | null;
  note?: string | null;
  rating?: number | null;
  tags?: string[] | null;
}

async function insertItem(tx: TransactionSql, item: NewItem, shelfId: string | null) {
  const [row] = await tx.unsafe<ItemRow[]>(
    `insert into item (id, title, kind, shelf_id, added_on, price, note, rating, tags) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict do nothing returning ${COLUMNS}`,
    [newId(), item.title, item.kind.toLowerCase(), shelfId, item.addedOn, item.price ?? null, item.note ?? null, item.rating ?? null, (item.tags ?? null) as never],
  );
  return row;
}

export const handlers: Record<string, Handler> = {
  async items({ tx, args }) {
    const kinds = args.kinds === null || args.kinds === undefined ? null : (args.kinds as string[]).map((k) => k.toLowerCase());
    const rows = kinds
      ? await tx.unsafe<ItemRow[]>(`select ${COLUMNS} from item where kind = any($1) order by id`, [kinds as never])
      : await tx.unsafe<ItemRow[]>(`select ${COLUMNS} from item order by id`);
    const except = typeof args.except === 'string' ? args.except.toLowerCase() : null;
    return rows.filter((row) => row.kind !== except).map(toItem);
  },
  async item({ tx, args }) {
    const [row] = await tx.unsafe<ItemRow[]>(`select ${COLUMNS} from item where id = $1`, [args.id]);
    return row ? toItem(row) : null;
  },
  async whoami({ tx }) {
    const [row] = await tx`select current_setting('app.tenant_id') t, current_setting('app.user_id') u, current_setting('app.roles') r`;
    return { tenantId: row!.t, userId: row!.u, roles: row!.r };
  },
  adminReport() {
    return 'all good';
  },
  noTags() {
    return null;
  },
  noCaller() {
    return null;
  },
  async addShelf({ tx, args }) {
    const [row] = await tx`insert into shelf (id, name) values (${newId()}, ${args.name}) returning id, name`;
    return row;
  },
  async addItem({ tx, args }) {
    const row = await insertItem(tx, args.item, args.shelfId ?? null);
    if (row) return { item: toItem(row) };
    const [existing] = await tx.unsafe<ItemRow[]>(`select ${COLUMNS} from item where title = $1`, [args.item.title]);
    return { item: null, errors: [{ __typename: 'TitleTaken', message: 'An item with that title exists.', item: toItem(existing!) }] };
  },
  async removeItem({ tx, args }) {
    const deleted = await tx`delete from item where id = ${args.id}`;
    if (deleted.count === 0) return { id: null, errors: [{ __typename: 'NotFound', message: 'No item has that ID.' }] };
    return { id: args.id };
  },
  async markSeen({ tx, args }) {
    const updated = await tx`update item set seen = true where id = ${args.id}`;
    if (updated.count === 0) return { id: null, errors: [{ __typename: 'NotFound', message: 'No item has that ID.' }] };
    return { id: args.id };
  },
  async addItemThenThrow({ tx, args }) {
    await insertItem(tx, { title: args.title, kind: 'BOOK', addedOn: '2026-01-01' }, null);
    throw new Error('secret internal detail: /srv/app/handler.ts line 42');
  },
  async renameItem({ tx, args }) {
    if (args.title.trim() === '') throw new BadInputError('A title must not be blank.');
    const updated = await tx`update item set title = ${args.title} where id = ${args.id}`;
    if (updated.count === 0) return { id: null, errors: [{ __typename: 'NotFound', message: 'No item has that ID.' }] };
    return { id: args.id };
  },
};
