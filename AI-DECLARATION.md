---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's solution plan and spike results; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: tests through connect-es's own clients (Connect JSON, Connect binary, Connect GET and gRPC-Web, all over HTTP/1.1) against the real `graphql-command-runner` on an embedded PostgreSQL 18 and jwt-tenant-auth's real token check with its local issuer. They cover responses that are the operation's result itself, links as messages, null kept apart from zero values (wrappers, list holders), declared errors as typed details, NotFound, bad input, roles, scopes, masked failures, idempotency keys, tenant isolation, the Tenant-Id header, GET for queries only with `Cache-Control: private`, refusals before any body over raw sockets in the Connect and gRPC-Web forms (the same for a method that doesn't exist), the body limit by stated length and while streaming, and a contract that doesn't match the operations. The contract generator is tested for byte-identical rebuilds, numbers kept across a schema change (fields and enum values removed, added and added back), `reserved` written into the contract, `buf build` on each result, and its refusals.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no HTTP/2 or native gRPC in this package's own tests (service-surfaces-host tests both, with Node's `http2` client), no TLS, no test against a real Auth0 token, no test of compressed requests, and no client other than connect-es.
