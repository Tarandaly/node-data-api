# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 1.x | Yes |

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through
[GitHub's private vulnerability reporting](https://github.com/Tarandaly/node-data-api/security/advisories/new)
of this repository. Include what you found, how to reproduce it and the versions involved (package, Node.js, Knex,
framework, database).

You will receive an answer within five working days. Once the problem is confirmed, a fixed release is prepared,
then published together with a GitHub security advisory that credits you, unless you prefer otherwise.

## Scope

In scope: anything that lets a request read or change data it should not reach, bypass a token's abilities, a
resource's scope or its authorization, leak tokens or internal details, or exhaust the server despite the limits
of the package.

Out of scope: problems of the application's own resources (for example a scope that lets every tenant see every
record), of Knex, the database drivers or the frameworks, or of servers that turn off `requireHttps` on public
networks.
