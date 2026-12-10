# Contributing

Thank you for helping. Issues and pull requests are welcome.

## Before you start

* For a bug, open an issue with the steps to reproduce it, or a failing test.
* For a feature, open an issue first: the package implements the
  [Tarandaly Data API](https://github.com/Tarandaly/data-api-spec), and changes to the protocol are discussed there.
* Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm install
npm test            # Vitest, on SQLite in memory
npm run typecheck   # TypeScript, strict
npm run lint        # Biome (npm run format fixes what it can)
npm run build       # dist/
```

To run the tests on another database, set `DB_CLIENT` (`pg`, `mysql2` or `mssql`), `DB_HOST`, `DB_PORT`,
`DB_USER`, `DB_PASSWORD` and `DB_DATABASE` (an empty database the tests may fill).

Every change needs tests. A pull request passes the test matrix (Node.js 22, 24 and 26 on SQLite; PostgreSQL,
MySQL, MariaDB and SQL Server), the type check, the build and the lint.

## Commits and releases

* Commits follow [Conventional Commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `docs:`, `test:`,
  `refactor:`, `ci:`, `chore:`; a body explains what changed and why.
* Add a line under `Unreleased` in [CHANGELOG.md](CHANGELOG.md) for every change users notice.
* Releases follow [Semantic Versioning](https://semver.org), are tagged `vX.Y.Z` and published to npm as
  `@tarandaly/data-api`.

By contributing, you agree that your contributions are licensed under the Apache License 2.0.
