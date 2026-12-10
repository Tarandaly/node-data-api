# Changelog

All notable changes to this package are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this package adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-10

First release, implementing the [Tarandaly Data API v1.0](https://github.com/Tarandaly/data-api-spec) at the
Sync conformance level, with batches and idempotency keys, for Node.js applications that use Knex.

### Added

- Resources (`defineResource`) and field builders (`field.text()` ... `field.belongsTo()`) for every kind of the
  protocol, with limits, options, defaults, unique values, checks of your own, computed values and roles.
- Discovery (`GET /v1`) and the schema (`GET /v1/schema`) with a strong `ETag` and `304`.
- Lists with filters on declared fields and operators, search, sorting, keyset and offset cursors, `fields=` and
  `count=true`; reads with `ETag`.
- Creations, updates and deletions with validation messages per field, `_version`, `If-Match` and `412` with the
  current record, optional `428`, `Idempotency-Key` with answers kept per token in the creation's transaction,
  and hooks (`creating`, `updating`, `deleting`, `validate`) that run in the write's transaction.
- Atomic and non-atomic batches (`POST /v1/batch`) with `424 failed_dependency`.
- The change feed (`GET /v1/changes`) with tombstones, collapsing, tenants, `304`, `410 cursor_expired`, a horizon
  that waits for late commits, pruning, and `api.recordChange()` for changes made by your own code.
- Tokens with per-table abilities, stored as SHA-256 hashes, bound to a tenant or acting as a user.
- HTTPS enforcement with the loopback exception, trusted proxies, rate limits with a pluggable store, request size
  limits, gzip, and RFC 9457 problems.
- Adapters for Express, Fastify, `node:http` and the Fetch API, and a framework-free `api.handle()`.
- The `tarandaly-data-api` command line (`migrate`, `token`, `tokens`, `revoke`, `prune`, `check`, `resource`),
  `runCli()`, and a Knex migration (`@tarandaly/data-api/knex-migration`).
- Tests on SQLite, PostgreSQL, MySQL, MariaDB and SQL Server.

[Unreleased]: https://github.com/Tarandaly/node-data-api/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/Tarandaly/node-data-api/releases/tag/v1.0.0
