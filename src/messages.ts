// Converts a request message to an operation's variables, and an operation's
// result back to a message, from the contract's descriptors alone. The
// contract generator guarantees each field's JSON name is its GraphQL name,
// and gives every value that may be null a way to say so:
// - a nullable built-in or framework scalar is a wrapper (StringValue, …),
//   which protobuf-es unboxes;
// - a nullable list is a message of its own holding the list in `items`;
// - a nullable enum is unset at 0 (`<ENUM>_UNSPECIFIED`);
// - a nullable object or input object is a message field, unset when null.
import { Code, ConnectError } from '@connectrpc/connect';
import type { DescEnum, DescField, DescMessage } from '@bufbuild/protobuf';
import { isWrapperDesc } from '@bufbuild/protobuf/wkt';
import type { ObjectShape, ResponseShape } from 'graphql-command-runner';

type Obj = Record<string, unknown>;

/** The contract doesn't fit the schema the runner serves: it is out of date. */
export class ContractMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractMismatch';
  }
}

export function fieldByName(desc: DescMessage, name: string): DescField | undefined {
  return desc.fields.find((f) => f.jsonName === name);
}

const enumNames = new WeakMap<DescEnum, { prefix: string; byNumber: Map<number, string> }>();

/** A proto enum's values by number, as GraphQL names: `KIND_BOOK` is `BOOK`. */
function enumNaming(desc: DescEnum) {
  let naming = enumNames.get(desc);
  if (!naming) {
    const zero = desc.values.find((v) => v.number === 0)?.name ?? '';
    const prefix = zero.endsWith('UNSPECIFIED') ? zero.slice(0, -'UNSPECIFIED'.length) : '';
    naming = { prefix, byNumber: new Map(desc.values.filter((v) => v.number !== 0).map((v) => [v.number, v.name.slice(prefix.length)])) };
    enumNames.set(desc, naming);
  }
  return naming;
}

function enumIn(desc: DescEnum, number: number): string | undefined {
  // 0 is "not given"; GraphQL then refuses it where a value is required.
  if (number === 0) return undefined;
  const name = enumNaming(desc).byNumber.get(number);
  // An unknown number (a removed value, or one the caller made up) is refused,
  // never read as "not given".
  if (name === undefined) throw new ConnectError(`${number} is not a value of ${desc.typeName}`, Code.InvalidArgument);
  return name;
}

function enumOut(desc: DescEnum, name: unknown): number {
  const value = desc.values.find((v) => v.name === `${enumNaming(desc).prefix}${String(name)}`);
  if (!value) throw new ContractMismatch(`${desc.typeName} has no value for ${String(name)}`);
  return value.number;
}

// ---- request message -> variables ----

/** The operation's variables from a request message: each set field under its GraphQL name. */
export function variablesFrom(message: Obj, desc: DescMessage): Obj {
  const out: Obj = {};
  for (const field of desc.fields) {
    const value = valueIn(message[field.localName], field);
    if (value !== undefined) out[field.jsonName] = value;
  }
  return out;
}

function valueIn(value: unknown, field: DescField): unknown {
  switch (field.fieldKind) {
    case 'scalar':
      return value;
    case 'enum':
      return enumIn(field.enum, value as number);
    case 'message': {
      if (value === undefined) return undefined;
      if (isWrapperDesc(field.message)) return value; // protobuf-es unboxes a singular wrapper
      // A message nested in a request or input message is a nullable list's holder;
      // input objects are messages of their own at the top of the file.
      if (field.message.parent) return listIn((value as Obj)['items'] as unknown[], fieldByName(field.message, 'items')!);
      return variablesFrom(value as Obj, field.message);
    }
    case 'list':
      return listIn(value as unknown[], field);
    default:
      throw new ConnectError(`${field.name} is a map, which the surface doesn't take`, Code.Internal);
  }
}

function listIn(items: unknown[], field: DescField): unknown[] {
  if (field.fieldKind !== 'list') throw new ContractMismatch(`${field.parent.typeName}.${field.name} is not a list`);
  return items.map((item) => {
    if (field.listKind === 'enum') return enumIn(field.enum, item as number) ?? null;
    if (field.listKind === 'message') return isWrapperDesc(field.message) ? (item as Obj)['value'] : variablesFrom(item as Obj, field.message);
    return item;
  });
}

// ---- result -> response message ----

/** The init of a message from a value of the generated response: each field under its GraphQL name. */
export function messageFrom(data: Obj, desc: DescMessage): Obj {
  const init: Obj = {};
  for (const [name, value] of Object.entries(data)) {
    if (name === '__typename') continue;
    const field = fieldByName(desc, name);
    if (!field) throw new ContractMismatch(`${desc.typeName} has no field for ${name}`);
    if (value === null || value === undefined) continue;
    init[field.localName] = valueOut(value, field);
  }
  return init;
}

function valueOut(value: unknown, field: DescField): unknown {
  switch (field.fieldKind) {
    case 'scalar':
      return value;
    case 'enum':
      return enumOut(field.enum, value);
    case 'message':
      if (isWrapperDesc(field.message)) return value;
      if (Array.isArray(value)) return { items: listOut(value, fieldByName(field.message, 'items')) };
      return messageFrom(value as Obj, field.message);
    case 'list':
      return listOut(value as unknown[], field);
    default:
      throw new ContractMismatch(`${field.name} is a map`);
  }
}

function listOut(items: unknown[], field: DescField | undefined): unknown[] {
  if (field?.fieldKind !== 'list') throw new ContractMismatch(`a list has no repeated field to go in`);
  return items.map((item) => {
    if (field.listKind === 'enum') return enumOut(field.enum, item);
    if (field.listKind === 'message') return messageFrom(item as Obj, field.message);
    return item;
  });
}

// ---- links ----

type Shape = ResponseShape;

/**
 * A value of the runner's `result` with each link as the message the
 * contract puts round it: the runner gives a link as the bare ID, and the
 * generated document, which the contract is written from, selects it as
 * `{ id }`.
 */
export function withLinks(value: unknown, shape: Shape): unknown {
  if (value === null || value === undefined) return value;
  switch (shape.kind) {
    case 'link':
      return { id: value };
    case 'list':
      return (value as unknown[]).map((item) => withLinks(item, shape.item));
    case 'object':
      return objectWithLinks(value as Obj, shape);
    case 'errors':
      return (value as Obj[]).map((item) => {
        const member = shape.members.find((m) => m.type === item['__typename']);
        return member ? objectWithLinks(item, member) : item;
      });
    default:
      return value;
  }
}

function objectWithLinks(value: Obj, shape: ObjectShape): Obj {
  const out: Obj = { ...value };
  for (const { name, shape: field } of shape.fields) if (Object.hasOwn(value, name)) out[name] = withLinks(value[name], field);
  return out;
}
