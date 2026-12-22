#!/usr/bin/env node
// connect-surface-contract: writes a service's .proto and its lock file.
//
//   connect-surface-contract --name media-wishlist --schema spec/schema.graphql \
//     --entity-spec spec/entities/item.yaml --package media_wishlist.v1 \
//     --service MediaWishlistService --out proto/media_wishlist.proto
//
// --name, --schema and the --entity-spec files are the service's definition,
// as graphql-command-runner's describeService takes it: the schema without
// the framework's declarations, which the runner adds, and every entity spec.
// The lock file sits next to the .proto (`<out>.lock.json`) unless --lock
// names another path. It is read if it exists and always written back.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ContractError, generateContract } from './contract.ts';
import { describeService } from 'graphql-command-runner';

const USAGE =
  'usage: connect-surface-contract --name <service-name> --schema <schema.graphql> [--entity-spec <entity.yaml>]... --package <pkg.v1> --service <Name> --out <file.proto> [--lock <file.lock.json>]';

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      name: { type: 'string' },
      schema: { type: 'string', multiple: true },
      'entity-spec': { type: 'string', multiple: true },
      package: { type: 'string' },
      service: { type: 'string' },
      out: { type: 'string' },
      lock: { type: 'string' },
    },
  });
  if (values.schema && values.schema.length > 1) {
    console.error('--schema takes one file: the service\'s schema, without the framework\'s declarations, which the runner adds');
    return 2;
  }
  if (!values.name || !values.schema?.length || !values.package || !values.service || !values.out) {
    console.error(USAGE);
    return 2;
  }
  const lockPath = values.lock ?? `${values.out}.lock.json`;
  const description = describeService({
    name: values.name,
    schema: readFileSync(values.schema[0]!, 'utf8'),
    entitySpecs: (values['entity-spec'] ?? []).map((file) => readFileSync(file, 'utf8')),
  });
  const contract = generateContract({
    ...description,
    packageName: values.package,
    serviceName: values.service,
    lock: existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : undefined,
  });
  for (const file of [values.out, lockPath]) mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(values.out, contract.proto);
  writeFileSync(lockPath, contract.lock);
  console.log(`wrote ${values.out} and ${lockPath} (${description.operations.length} methods)`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof ContractError || error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
