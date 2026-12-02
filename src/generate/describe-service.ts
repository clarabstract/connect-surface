// The schema and generated response documents the command runner would
// serve, without a database. createCommandRunner checks the database before
// it returns them, and a contract is written at build time, so this reads
// the same four steps from the runner's built modules directly.
//
// A stopgap: it reaches past graphql-command-runner's exports. The runner
// should export this (schema and operations from type definitions alone);
// when it does, this file becomes one import.
import type { GraphQLSchema } from 'graphql';
import type { ServiceDescription } from './contract.ts';

interface RunnerInternals {
  buildServiceSchema(typeDefs: readonly string[]): { schema?: GraphQLSchema; problems: string[] };
  applyFrameworkScalars(schema: GraphQLSchema): string[];
  readOperations(schema: GraphQLSchema): { operations: { name: string; description: string | null }[]; problems: string[] };
  generateResponseDocument(schema: GraphQLSchema, operation: unknown): { document?: string; problems: string[] };
}

async function runnerInternals(): Promise<RunnerInternals> {
  const index = import.meta.resolve('graphql-command-runner');
  const [schema, scalars, documents] = await Promise.all(
    ['./schema.js', './scalars.js', './response-documents.js'].map((file) => import(new URL(file, index).href)),
  );
  return { ...schema, ...scalars, ...documents } as RunnerInternals;
}

/** What createCommandRunner would serve from `typeDefs`. Throws naming every problem, as the runner would at startup. */
export async function describeService(typeDefs: readonly string[]): Promise<ServiceDescription> {
  const runner = await runnerInternals();
  const built = runner.buildServiceSchema(typeDefs);
  const problems = [...built.problems];
  const schema = built.schema;
  if (!schema) throw new Error(`The schema can't be served:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  problems.push(...runner.applyFrameworkScalars(schema));
  const read = runner.readOperations(schema);
  problems.push(...read.problems);
  const operations = read.operations.map((op) => {
    const generated = runner.generateResponseDocument(schema, op);
    problems.push(...generated.problems);
    return { name: op.name, description: op.description, responseDocument: generated.document ?? '' };
  });
  if (problems.length) throw new Error(`The schema can't be served:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  return { schema, operations };
}
