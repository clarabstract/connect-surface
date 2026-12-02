// The build-time contract generator. Imports protographic, so a running
// service never imports this entry point.
export { generateContract, protocJsonName, ContractError, type Contract, type ContractOptions, type ServiceDescription } from './contract.ts';
export { describeService } from 'graphql-command-runner';
