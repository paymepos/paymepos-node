# AGENTS.md

`@paymepos/node`: the TypeScript SDK for the PayMe (paymepos.com) API. Hand-written helpers in `src/`, a client generated from the OpenAPI specs in `src/generated/`, the `paymepos` command in `bin/`, specs in `spec/`.

## Commands

- `npm run build`: compile to `dist/`. Run it before `typecheck:consumers` and the e2e scripts.
- `npm run typecheck`: the library and the tests. `npm run typecheck:consumers`: `e2e/` and `examples/` against the built package (`@paymepos/node` self-references `dist/`).
- `npm run lint`: oxlint. `npm test`: node test runner with a 100% coverage gate (lines, branches, functions on `src/`, generated code excluded).
- `npm run spec:pull`: refresh the vendored specs (see below).
- `npm run e2e` and the other e2e scripts in `package.json`: smoke tests against the test platform. They need keys in `.env`.
- Do not run lint, typecheck and tests in parallel in one repo.

## Rules

- Never print, log or commit a key. Keys live in `.env` (git ignores it) or the environment. The claim link is a secret too: show it to the person, never write it to logs or files.
- Never put a non-public API host in code, docs, examples or defaults. Examples use `PAYME_API_BASE_URL` or the key prefix.
- Layering: `node:` imports only in `bin/` and `src/setup-node.ts`. Everything else uses `fetch`, `AbortSignal` and WebCrypto so it runs on Deno, Bun and Workers. `tsconfig.lib.json` enforces it: it type-checks `src/` without Node types, so `npm run typecheck` fails on a `node:` import or a `process` global anywhere else.
- Store the idempotency key before the request that uses it, including the key of `createTestSandbox`. Repeat the same key to retry. Never retry a POST without a key.
- Tests and examples use test keys and test amounts only. On the virtual terminal the last two digits pick the outcome: 00 approved, 05 declined, 10 not charged, 30 approved after 60 seconds. Write payment methods as "iDEAL | Wero"; keep no hard-coded payment-method list.
- Keep dependencies at exact versions (no `^` or `~`). One runtime dependency (`openapi-fetch`); adding a second needs a decision first.
- Every public helper keeps its doc comment with a `Guide:` link to https://www.paymepos.com/docs/guides/. Update `README.md` when the public API changes.

## Spec-pull workflow (maintainers)

`npm run spec:pull` reads the specs with `git show <ref>:<path>` from local clones of the upstream repos and writes `spec/client.json`, `spec/test-platform.json`, `spec/error-reasons.json` and `spec/SOURCE.md`, then runs `openapi-typescript`.

1. Set `PAYME_SPEC_API_REPO`, `PAYME_SPEC_ECOM_REPO` (clone paths) and `PAYME_SPEC_REF` (the ref to read) in `.env`.
2. `git fetch` in both clones first, so the ref is current.
3. Run `npm run spec:pull`, then `npm run build`, `npm run typecheck`, `npm test`.
4. Commit the changed `spec/` and `src/generated/` files together. Generated files are committed.
5. Never edit `src/generated/` by hand: change the spec source and pull again.

Build and install never need the script.
