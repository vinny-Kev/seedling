# Seedling

A multi-tenant inventory management backend: organizations, members, products, and a stock ledger that stays
consistent under concurrent requests. Express 5, PostgreSQL, Node.js.

Seedling is a curated derivative of a larger private system called Bean. See [About the history](#about-the-history).

## Features

- Organizations (tenants) with two roles, `admin` and `operator`
- Categories and products, with per-tenant unique SKUs, search, filters, pagination and archiving
- Stock-in, stock-out and counted adjustments, each recorded with actor and reason
- No negative stock, including under concurrent requests
- `Idempotency-Key` support so a retried stock movement is applied once
- Append-only audit log and movement history
- Session authentication with Origin checks and rate limiting

## Architecture

```mermaid
flowchart LR
    C[Client] --> M[request id, headers, CORS, session, Origin check]
    M --> A[session auth] --> T[tenant membership and permission] --> V[validation] --> S[service]
    S -->|one transaction| DB[(PostgreSQL)]
```

More in [docs/architecture](docs/architecture/README.md), [docs/engineering](docs/engineering) and
[docs/decisions](docs/decisions).

## Stack

Node.js 20.12 or newer, Express 5, PostgreSQL 17 (via `pg`), `express-session` with `connect-pg-simple`, `bcrypt`,
`helmet`, `cors`, `express-rate-limit`. Tests use the built-in `node:test` runner.

## Local setup

Requires Node.js and Docker (or any PostgreSQL server).

```bash
npm ci
docker compose up -d --wait
cp .env.example .env     # then set SESSION_SECRET
npm run migrate:status
node scripts/migrate.mjs apply --execute --confirm-database seedling
npm run dev
```

The server listens on `http://127.0.0.1:3000`. `GET /health` is liveness, `GET /health/ready` checks the database.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `APP_ENV` | no | `development` (default), `staging` or `production` |
| `DATABASE_URL` | yes, except staging | PostgreSQL connection string |
| `STAGING_DB` | staging only | Connection string used when `APP_ENV=staging` |
| `ALLOW_REMOTE_DB` | no | `true` lets development use a database on another machine |
| `SESSION_SECRET` | yes | At least 32 random characters |
| `APP_ORIGINS` | yes | Comma-separated browser origins allowed to make changes |
| `PORT`, `HOST` | no | Default `3000`, `127.0.0.1` |
| `TRUST_PROXY` | no | Number of reverse proxies in front of the app (0-5) |
| `NODE_ENV` | no | `production` marks the session cookie `Secure` |
| `DB_POOL_MAX` | no | Default 10 |
| `LOG_LEVEL` | no | `debug`, `info`, `warn`, `error`, `silent` |

Environment rules and the branch flow are in
[branching and environments](docs/engineering/branching-and-environments.md).

## Migrations

`npm run migrate:apply` is a dry run. Nothing executes without `--execute --confirm-database <name>` matching the
connected database. Applied files are recorded with a checksum, and an edited file stops the next run.

## Tests

```bash
docker compose up -d --wait
npm test
```

The tests start the real application against PostgreSQL. They drop and rebuild the schema of `seedling_test`, and
refuse any database whose name does not end in `_test`. Set `TEST_DATABASE_URL` to use another server.

## API

All request and response bodies are JSON. Requests that change data need an `Origin` header listed in `APP_ORIGINS`.
Errors look like `{ "error": { "code": "SKU_TAKEN", "message": "..." } }`. Lists accept `limit` (1-20) with `page`
or `offset`.

| Method and path | Role | Body or notes |
|---|---|---|
| `POST /auth/signup` | none | `{ fullName, username, email, password }` |
| `POST /auth/login` | none | `{ email, password }`, sets the session cookie |
| `POST /auth/logout` | none | |
| `GET /auth/me` | signed in | |
| `GET /tenants` | signed in | your organizations |
| `POST /tenants` | signed in | `{ name, slug }`, you become `admin`; accepts `Idempotency-Key` |
| `GET /tenants/:tenantId` | member | |
| `PATCH /tenants/:tenantId` | admin | `{ name }` |
| `GET, POST /tenants/:tenantId/members` | admin | `{ email, role? }` adds an existing account |
| `PATCH /tenants/:tenantId/members/:userId` | admin | `{ role }` |
| `DELETE /tenants/:tenantId/members/:userId` | admin, or yourself | |
| `GET /tenants/:tenantId/categories` | member | |
| `POST, PATCH, DELETE .../categories[/:categoryId]` | admin | `{ name }` |
| `GET /tenants/:tenantId/products` | member | `q`, `categoryId`, `status=active\|archived\|all`, `belowReorder=true` |
| `GET .../products/:productId` | member | |
| `POST /tenants/:tenantId/products` | admin | `{ sku, name, description?, unit?, categoryId?, reorderThreshold? }` |
| `PATCH .../products/:productId` | admin | any of the above, `archived`, and `updatedAt` to refuse a stale write |
| `POST .../products/:productId/movements` | member | `{ type, quantity, reason }`; accepts `Idempotency-Key` |
| `GET .../products/:productId/movements` | member | newest first |
| `GET /tenants/:tenantId/audit-logs` | admin | |

Movement `type` is `stock_in`, `stock_out` or `adjustment` (admin only). For an adjustment, `quantity` is the
quantity you counted, and the difference is recorded.

## Known limitations

- Tenant isolation is enforced by the application. There is no PostgreSQL Row-Level Security.
- No email verification, password reset or multi-factor authentication. Sign-up reveals whether an email is registered.
- Admins add existing accounts directly. There is no invitation or acceptance step, so an admin can learn whether
  an email is registered.
- Ten failed sign-ins lock that account's sign-in for 15 minutes, which someone else can trigger on purpose.
- Rate-limit counters are per process.
- Not deployed or load-tested. No performance or scale claims are made.

## About the history

This repository was produced from Bean's repository with `git-filter-repo`. It is not an untouched fork.

- Only files within Seedling's scope were kept. Bean's other modules are not in the history, though some kept
  commit messages and older versions of shared files still mention them by name.
- Commit authors and timestamps are preserved. Email addresses were replaced with GitHub noreply addresses.
- Commit subjects are unchanged. Trimmed commits carry the line
  `[Seedling: filtered history; some files from the original commit are omitted]`.
- Commit hashes differ from Bean's, and references to pull request numbers point at the private repository.
- **The filtered commits do not run.** Their entry points depended on removed code. Starting with the commit
  `extract: remove Bean-only code from the filtered tree`, the standalone service is built on top; the first commit
  that runs is `feat: categories, products and ledger-recorded stock movements`.

## Contributing

Open an issue before a large change. Work on your own branch and open a pull request into `main-staging`
([branching and environments](docs/engineering/branching-and-environments.md)). Run `npm run hooks:install` once. Keep every query on tenant data filtered by `tenant_id`, change stock only
through movements, add a test that fails without your change, and run `npm test`. New schema changes go in a new
numbered file under `db/migrations`; never edit an applied one.

## License

[MIT](LICENSE).
