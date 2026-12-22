// Writes a service's protobuf contract and its field-number lock file from
// the command runner's schema and generated response documents, with
// WunderGraph's protographic. A build-time tool: nothing in the running
// surface imports this file, so protographic (and the React it pulls in)
// never ships with a service.
//
// protographic does the type mapping and numbers message fields through its
// lock. This file covers what it doesn't (see SPIKES.md, "The generator"):
// - one operation per call: it loops, threading the lock, and merges the roots;
// - a response message is the operation's result itself: the root field is hoisted;
// - declared errors are left out of responses and become messages of their own,
//   sent as Connect error details, each field under its own name, never an alias;
// - enum values are numbered from the lock, never by position;
// - a response message's numbers come from one lock entry of its own, whatever
//   shape its result has;
// - removed numbers and names are written as `reserved` in the contract;
// - nullable framework scalars and nullable lists keep their presence;
// - a field's Connect JSON name must be its GraphQL name, or generation refuses;
// - comments are one line each (a multi-line one makes an invalid .proto);
// - the lock is written in a canonical order, so a rebuild is byte-identical.
import {
  extendSchema,
  getNamedType,
  getNullableType,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  Kind,
  parse,
  print,
  specifiedScalarTypes,
  typeFromAST,
  visit,
  type FieldNode,
  type GraphQLInputType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type InlineFragmentNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';
import { compileOperationsToProto, protobuf, rootToProtoText, type ProtoLock } from '@wundergraph/protographic';

type Type = protobuf.Type;
type Field = protobuf.Field;

/** What the generator reads of a command runner: its schema and each operation's generated response document. */
export interface ServiceDescription {
  readonly schema: GraphQLSchema;
  readonly operations: readonly { readonly name: string; readonly description?: string | null; readonly responseDocument: string }[];
}

export interface ContractOptions extends ServiceDescription {
  /** The protobuf package, such as `shelf.v1`. */
  packageName: string;
  /** The service's name in the contract, such as `ShelfService`. */
  serviceName: string;
  /** The lock file's text from the last build, if there was one. */
  lock?: string | undefined;
}

export interface Contract {
  /** The `.proto` file's text. */
  proto: string;
  /** The lock file's text: keep it next to the `.proto` and pass it to the next build. */
  lock: string;
}

/** A schema the contract can't be written from, with every reason. */
export class ContractError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`The Connect contract can't be written:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.name = 'ContractError';
    this.problems = problems;
  }
}

interface LockEntry {
  fields: Record<string, number>;
  reservedNumbers?: number[];
  reservedNames?: string[];
}
interface Lock {
  version: string;
  messages: Record<string, LockEntry>;
  enums: Record<string, LockEntry>;
  /** The generator's own: each response and error detail message's numbers, whatever shape its result has. */
  responses?: Record<string, LockEntry>;
}

const BUILT_IN_SCALARS = new Set(specifiedScalarTypes.map((t) => t.name));
const METHOD_NAME = /^[A-Z][0-9A-Za-z]*$/;
const NEW_LOCK = (): Lock => ({ version: '1.0.0', messages: {}, enums: {} });

/** protoc's default JSON name for a field: underscores dropped, the letter after each one upper-cased. */
export function protocJsonName(protoName: string): string {
  return protoName.replace(/_+([^_]?)/g, (_, c: string) => c.toUpperCase());
}

function upperFirst(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function oneLine(text: string | null | undefined): string | null {
  return text ? text.replace(/\s*[\r\n]+\s*/g, ' ').trim() : null;
}

/**
 * The service's contract and lock file. Throws a ContractError naming every
 * problem when the schema can't be carried faithfully.
 */
export function generateContract(options: ContractOptions): Contract {
  const { schema, packageName, serviceName } = options;
  const problems: string[] = [];
  const before: Lock = options.lock ? (JSON.parse(options.lock) as Lock) : NEW_LOCK();
  const { responses: responsesBefore = {}, ...protographicLock } = before;
  let lock = structuredClone(protographicLock) as unknown as ProtoLock;
  const compileOptions = { serviceName, packageName, includeComments: true, queryIdempotency: 'NO_SIDE_EFFECTS' as const };

  // Each operation's document, renamed to its method's name, without its declared errors.
  const operations = [...options.operations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const errorSelections = new Map<string, string>();
  const compiled: { method: string; description: string | null; definition: OperationDefinitionNode; root: protobuf.Root }[] = [];
  for (const op of operations) {
    const method = upperFirst(op.name);
    if (!METHOD_NAME.test(method)) {
      problems.push(`${op.name} can't be a Connect method: its name must be letters and digits only`);
      continue;
    }
    const definition = withoutDeclaredErrors(parse(op.responseDocument), method, errorSelections);
    try {
      const result = compileOperationsToProto(print({ kind: Kind.DOCUMENT, definitions: [definition] }), schema, { ...compileOptions, lockData: lock });
      lock = result.lockData;
      compiled.push({ method, description: op.description ?? null, definition, root: result.root });
    } catch (error) {
      problems.push(`${op.name}: protographic refused it: ${(error as Error).message}`);
    }
  }
  // The framework's NotFound is what a query answers when nothing has the ID asked for.
  if (isObjectType(schema.getType('NotFound')) && !errorSelections.has('NotFound')) errorSelections.set('NotFound', '{ message }');

  // Each declared error type is compiled as the result of a stand-in query, then renamed after the type.
  const errorRoots: { name: string; root: protobuf.Root; description: string | null }[] = [];
  for (const name of [...errorSelections.keys()].sort()) {
    if (compiled.some((c) => c.method === name)) {
      problems.push(`the operation ${name[0]!.toLowerCase() + name.slice(1)} and the error type ${name} would give the contract two messages named ${name}Response`);
      continue;
    }
    const standIn = extendSchema(schema, parse(`extend type Query { declaredError: ${name} }`));
    try {
      const result = compileOperationsToProto(`query ${name} { declaredError ${errorSelections.get(name)} }`, standIn, { ...compileOptions, lockData: lock });
      lock = result.lockData;
      errorRoots.push({ name, root: result.root, description: (schema.getType(name)?.description as string | undefined) ?? null });
    } catch (error) {
      problems.push(`the error type ${name}: protographic refused it: ${(error as Error).message}`);
    }
  }
  if (problems.length) throw new ContractError(problems);

  // Merge the roots, as protographic's own CLI does: the first message or enum of a name wins.
  const root = new protobuf.Root();
  const service = new protobuf.Service(serviceName);
  const keys = new WeakMap<Type, string>();
  for (const { root: part } of [...compiled, ...errorRoots]) {
    for (const nested of [...part.nestedArray]) {
      if (nested instanceof protobuf.Service) {
        for (const m of [...nested.methodsArray]) {
          nested.remove(m);
          service.add(m);
        }
      } else if (!root.get(nested.name)) {
        part.remove(nested);
        root.add(nested);
        if (nested instanceof protobuf.Type) recordLockKeys(nested, nested.name, keys);
      }
    }
  }
  root.add(service);

  const gqlTypeNames = new Set(Object.keys(schema.getTypeMap()));
  const inputsWalked = new Set<string>();
  const responses: Type[] = [];
  for (const { method, description, definition } of compiled) {
    for (const own of [`${method}Request`, `${method}Response`]) {
      if (gqlTypeNames.has(own)) problems.push(`the schema's type ${own} has the name the contract gives ${method}'s ${own.endsWith('Request') ? 'request' : 'response'}`);
    }
    const m = service.methods[method]!;
    m.comment = oneLine(description);
    const response = hoist(root, `${method}Response`, `${method}Response`, keys);
    responses.push(response.type);
    walkInputs(root, root.lookupType(`${method}Request`), variablesOf(definition, schema), schema, problems, inputsWalked);
    const field = definition.selectionSet.selections[0] as FieldNode;
    const rootType = definition.operation === 'query' ? schema.getQueryType()! : schema.getMutationType()!;
    if (response.hoisted) {
      walkOutputs(response.type, field.selectionSet!, getNamedType(rootType.getFields()[field.name.value]!.type) as GraphQLObjectType, schema, problems);
    } else {
      walkOutputs(response.type, { kind: Kind.SELECTION_SET, selections: [field] }, rootType, schema, problems);
    }
  }
  for (const { name, description } of errorRoots) {
    service.remove(service.methods[name]!);
    root.remove(root.lookupType(`${name}Request`));
    const detail = hoist(root, `${name}Response`, name, keys);
    responses.push(detail.type);
    detail.type.comment = oneLine(description);
    const selection = parse(`{ x ${errorSelections.get(name)} }`).definitions[0] as OperationDefinitionNode;
    walkOutputs(detail.type, (selection.selectionSet.selections[0] as FieldNode).selectionSet!, schema.getType(name) as GraphQLObjectType, schema, problems);
  }
  if (problems.length) throw new ContractError(problems);

  const after = lock as unknown as Lock;
  reserveRemovedNames(before.messages, after.messages);
  after.responses = structuredClone(responsesBefore);
  for (const type of responses) {
    const known = Object.hasOwn(after.responses, type.name);
    numberResponse(type, known ? after.responses[type.name]! : (after.responses[type.name] = { fields: {} }), known, keys);
  }
  numberEnums(root, schema, after, problems);
  if (problems.length) throw new ContractError(problems);
  writeReserved(root, keys, after);
  collapseComments(root);

  const proto = rootToProtoText(root, { packageName, includeComments: true });
  return { proto, lock: `${JSON.stringify(canonicalLock(after), null, 2)}\n` };
}

/**
 * The operation definition with its method's name, and with the payload's
 * declared errors left out: they travel as Connect error details. Each error
 * type's selection is kept for its detail message.
 */
function withoutDeclaredErrors(document: ReturnType<typeof parse>, method: string, errorSelections: Map<string, string>): OperationDefinitionNode {
  const definition = document.definitions[0] as OperationDefinitionNode;
  const field = definition.selectionSet.selections[0] as FieldNode;
  let selectionSet = field.selectionSet;
  if (selectionSet) {
    const selections = selectionSet.selections.filter((s) => {
      // The runner selects declared errors, and only them, as `errors { __typename ... on T { … } }`.
      const declared = s.kind === Kind.FIELD && s.selectionSet?.selections.some((x) => x.kind === Kind.INLINE_FRAGMENT);
      if (!declared) return true;
      for (const fragment of (s as FieldNode).selectionSet!.selections) {
        if (fragment.kind !== Kind.INLINE_FRAGMENT) continue;
        const name = (fragment as InlineFragmentNode).typeCondition!.name.value;
        // The runner may alias an error's field where two errors' fields clash in one document; the detail
        // message, like the runner's `errors`, keeps each field's own name.
        const unaliased = visit(fragment.selectionSet, { Field: (node) => (node.alias ? { ...node, alias: undefined } : undefined) });
        if (!errorSelections.has(name)) errorSelections.set(name, print(unaliased));
      }
      return false;
    });
    selectionSet = { ...selectionSet, selections };
  }
  return {
    ...definition,
    name: { kind: Kind.NAME, value: method },
    selectionSet: { ...definition.selectionSet, selections: [{ ...field, ...(selectionSet ? { selectionSet } : {}) }] },
  };
}

/** Each message's key in protographic's lock: its path of names from the top. */
function recordLockKeys(type: Type, key: string, keys: WeakMap<Type, string>): void {
  keys.set(type, key);
  for (const nested of type.nestedArray) if (nested instanceof protobuf.Type) recordLockKeys(nested, `${key}.${nested.name}`, keys);
}

/**
 * Makes the response message the operation's result itself: when the one
 * field protographic wraps the result in is a message (an object result), its
 * fields and nested types become the response's. A list or a scalar result
 * keeps its one field. Numbers come from the inner message's lock entry.
 */
function hoist(root: protobuf.Root, from: string, to: string, keys: WeakMap<Type, string>): { type: Type; hoisted: boolean } {
  const wrapper = root.lookupType(from);
  const only = wrapper.fieldsArray[0];
  const inner = only && wrapper.fieldsArray.length === 1 && !only.repeated ? wrapper.nested?.[only.type] : undefined;
  if (!(inner instanceof protobuf.Type)) return { type: wrapper, hoisted: false };
  const target = new protobuf.Type(to);
  keys.set(target, keys.get(inner)!);
  for (const nested of [...inner.nestedArray]) {
    inner.remove(nested);
    target.add(nested);
  }
  for (const field of [...inner.fieldsArray]) {
    inner.remove(field);
    target.add(field);
  }
  root.remove(wrapper);
  root.add(target);
  return { type: target, hoisted: true };
}

/**
 * Numbers a response or error detail message's fields from its own lock
 * entry, so a number stays with its field whether the result is an object
 * (its fields hoisted) or a list or scalar (one field): protographic keeps
 * those two shapes under different keys. A new entry takes protographic's
 * numbers, so a contract written before this entry existed stays as it was;
 * after that a new field gets a number its message never used, and a removed
 * field's number and name are reserved.
 */
function numberResponse(type: Type, entry: LockEntry, known: boolean, keys: WeakMap<Type, string>): void {
  const fields = [...type.fieldsArray];
  const names = new Set(fields.map((f) => f.name));
  const reservedNumbers = new Set(entry.reservedNumbers ?? []);
  const reservedNames = new Set(entry.reservedNames ?? []);
  for (const [name, number] of Object.entries(entry.fields)) {
    if (names.has(name)) continue;
    reservedNumbers.add(number);
    reservedNames.add(name);
    delete entry.fields[name];
  }
  const used = new Set([...Object.values(entry.fields), ...reservedNumbers]);
  let next = Math.max(0, ...used) + 1;
  for (const field of fields) {
    reservedNames.delete(field.name);
    if (Object.hasOwn(entry.fields, field.name)) continue;
    const number = known || used.has(field.id) ? next : field.id;
    entry.fields[field.name] = number;
    used.add(number);
    next = Math.max(next, number + 1);
  }
  for (const field of fields) type.remove(field);
  for (const field of fields) {
    field.id = entry.fields[field.name]!;
    type.add(field);
  }
  if (reservedNumbers.size) entry.reservedNumbers = [...reservedNumbers];
  else delete entry.reservedNumbers;
  if (reservedNames.size) entry.reservedNames = [...reservedNames];
  else delete entry.reservedNames;
  // Its reserved numbers and names are this entry's, not protographic's.
  keys.delete(type);
  type.reserved = reservedFor(entry);
}

function variablesOf(definition: OperationDefinitionNode, schema: GraphQLSchema): [string, GraphQLInputType][] {
  return (definition.variableDefinitions ?? []).map((v) => [v.variable.name.value, typeFromAST(schema, v.type as never) as GraphQLInputType]);
}

/** The proto field carrying a GraphQL name, which must also be its Connect JSON name. */
function fieldFor(message: Type, name: string, where: string, problems: string[]): Field | undefined {
  const field = message.fieldsArray.find((f) => protocJsonName(f.name) === name);
  if (!field) problems.push(`${where}.${name} would travel over Connect JSON under another name; rename it in camelCase (letters and digits, starting lower-case)`);
  return field;
}

/** A nullable list keeps null apart from empty: it becomes a message holding the list. */
function wrapList(message: Type, field: Field, graphqlName: string, problems: string[], where: string): void {
  const name = `${upperFirst(graphqlName)}List`;
  if (message.nested?.[name]) {
    problems.push(`${where}.${graphqlName} needs a message named ${name}, which is already taken`);
    return;
  }
  const wrapper = new protobuf.Type(name);
  wrapper.add(new protobuf.Field('items', 1, field.type, 'repeated'));
  message.add(wrapper);
  (field as { rule?: string }).rule = undefined;
  field.repeated = false;
  field.type = name;
}

/** A nullable framework scalar (Date, Decimal, …) keeps its presence, like protographic's own nullable String. */
function keepPresence(field: Field, type: GraphQLInputType | GraphQLOutputType): void {
  const named = getNamedType(type);
  if (!isNonNullType(type) && isScalarType(named) && !BUILT_IN_SCALARS.has(named.name) && field.type === 'string') {
    field.type = 'google.protobuf.StringValue';
  }
}

function walkInputs(root: protobuf.Root, message: Type, entries: [string, GraphQLInputType][], schema: GraphQLSchema, problems: string[], seen: Set<string>): void {
  for (const [name, type] of entries) {
    const field = fieldFor(message, name, message.name, problems);
    if (!field) continue;
    const nullable = getNullableType(type);
    if (isListType(nullable)) {
      if (isListType(getNullableType(nullable.ofType))) {
        problems.push(`${message.name}.${name} is a list of lists, which the Connect contract doesn't carry`);
        continue;
      }
    } else {
      keepPresence(field, type);
    }
    const named = getNamedType(type);
    if (isInputObjectType(named) && !seen.has(named.name)) {
      seen.add(named.name);
      const fields = Object.values(named.getFields()).map((f) => [f.name, f.type] as [string, GraphQLInputType]);
      walkInputs(root, root.lookupType(named.name), fields, schema, problems, seen);
    }
    if (isListType(nullable) && nullable === type) wrapList(message, field, name, problems, message.name);
  }
}

function walkOutputs(message: Type, selectionSet: SelectionSetNode, parent: GraphQLObjectType, schema: GraphQLSchema, problems: string[]): void {
  for (const selection of selectionSet.selections) {
    if (selection.kind !== Kind.FIELD || selection.name.value === '__typename') continue;
    const name = selection.name.value;
    const type = parent.getFields()[name]!.type;
    const field = fieldFor(message, name, message.name, problems);
    if (!field) continue;
    const named = getNamedType(type);
    if (isObjectType(named) && selection.selectionSet) {
      walkOutputs(message.lookupType(field.type), selection.selectionSet, named, schema, problems);
    }
    if (isListType(getNullableType(type))) {
      if (!isNonNullType(type)) wrapList(message, field, name, problems, message.name);
    } else {
      keepPresence(field, type);
    }
  }
}

/** Removed fields' names join their numbers in the lock; a name in use again is no longer reserved. */
function reserveRemovedNames(before: Record<string, LockEntry>, after: Record<string, LockEntry>): void {
  for (const [key, entry] of Object.entries(after)) {
    const names = new Set(entry.reservedNames ?? []);
    for (const name of Object.keys(before[key]?.fields ?? {})) if (!Object.hasOwn(entry.fields, name)) names.add(name);
    for (const name of Object.keys(entry.fields)) names.delete(name);
    if (names.size) entry.reservedNames = [...names];
    else delete entry.reservedNames;
  }
}

/**
 * Numbers every enum's values from the lock (protographic numbers them by
 * position). A new value gets a number never used in its enum; a removed
 * one's number and name are reserved. 0 is always `<ENUM>_UNSPECIFIED`.
 */
function numberEnums(root: protobuf.Root, schema: GraphQLSchema, lock: Lock, problems: string[]): void {
  for (const generated of root.nestedArray.filter((n): n is protobuf.Enum => n instanceof protobuf.Enum)) {
    const graphqlEnum = schema.getType(generated.name);
    const zero = Object.keys(generated.values).find((k) => generated.values[k] === 0);
    if (!isEnumType(graphqlEnum) || !zero?.endsWith('_UNSPECIFIED')) {
      problems.push(`the enum ${generated.name} isn't named the way the surface expects`);
      continue;
    }
    const prefix = zero.slice(0, -'UNSPECIFIED'.length);
    const names = graphqlEnum.getValues().map((v) => `${prefix}${v.name}`);
    const missing = names.filter((n) => !Object.hasOwn(generated.values, n));
    if (missing.length) {
      problems.push(`the enum ${generated.name} has values protographic named otherwise: ${missing.join(', ')}`);
      continue;
    }
    const entry = (lock.enums[generated.name] ??= { fields: {} });
    const reservedNumbers = new Set(entry.reservedNumbers ?? []);
    const reservedNames = new Set(entry.reservedNames ?? []);
    for (const [name, number] of Object.entries(entry.fields)) {
      if (names.includes(name)) continue;
      reservedNumbers.add(number);
      reservedNames.add(name);
      delete entry.fields[name];
    }
    let next = Math.max(0, ...Object.values(entry.fields), ...reservedNumbers) + 1;
    for (const name of names) {
      reservedNames.delete(name);
      if (!Object.hasOwn(entry.fields, name)) entry.fields[name] = next++;
    }
    if (reservedNumbers.size) entry.reservedNumbers = [...reservedNumbers];
    else delete entry.reservedNumbers;
    if (reservedNames.size) entry.reservedNames = [...reservedNames];
    else delete entry.reservedNames;

    const numbered = new protobuf.Enum(generated.name);
    numbered.add(zero, 0);
    for (const [name, number] of Object.entries(entry.fields).sort((a, b) => a[1] - b[1])) numbered.add(name, number);
    numbered.reserved = reservedFor(entry);
    root.remove(generated);
    root.add(numbered);
  }
}

function reservedFor(entry: LockEntry | undefined): (number[] | string)[] {
  if (!entry) return [];
  const numbers = [...(entry.reservedNumbers ?? [])].sort((a, b) => a - b).map((n) => [n, n]);
  return [...numbers, ...[...(entry.reservedNames ?? [])].sort()];
}

function writeReserved(namespace: protobuf.NamespaceBase, keys: WeakMap<Type, string>, lock: Lock): void {
  for (const nested of namespace.nestedArray) {
    if (!(nested instanceof protobuf.Type)) continue;
    const key = keys.get(nested);
    if (key) nested.reserved = reservedFor(lock.messages[key]);
    writeReserved(nested, keys, lock);
  }
}

function collapseComments(namespace: protobuf.NamespaceBase): void {
  for (const nested of namespace.nestedArray) {
    nested.comment = oneLine(nested.comment);
    if (nested instanceof protobuf.Type) for (const f of nested.fieldsArray) f.comment = oneLine(f.comment);
    if (nested instanceof protobuf.Service) for (const m of nested.methodsArray) m.comment = oneLine(m.comment);
    if (nested instanceof protobuf.Namespace || nested instanceof protobuf.Type || nested instanceof protobuf.Service) collapseComments(nested);
  }
}

/** The lock in one order whatever order protographic built it in, so an unchanged rebuild is byte-identical. */
function canonicalLock(lock: Lock): Lock {
  const entries = (group: Record<string, LockEntry>) =>
    Object.fromEntries(
      Object.keys(group)
        .sort()
        .map((key) => {
          const e = group[key]!;
          const out: LockEntry = { fields: Object.fromEntries(Object.entries(e.fields).sort((a, b) => a[1] - b[1])) };
          if (e.reservedNumbers?.length) out.reservedNumbers = [...e.reservedNumbers].sort((a, b) => a - b);
          if (e.reservedNames?.length) out.reservedNames = [...e.reservedNames].sort();
          return [key, out];
        }),
    );
  return { version: lock.version, messages: entries(lock.messages), enums: entries(lock.enums), responses: entries(lock.responses ?? {}) };
}
