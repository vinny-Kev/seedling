# Architecture

One Express process and one PostgreSQL database. There is no queue, cache or background worker.

## Components

| Path | Responsibility |
|---|---|
| `src/app.js`, `src/server.js` | Middleware order and routing; startup and shutdown |
| `src/config.js` | The only place environment variables are read |
| `src/middleware/auth` | Session check, input checks for signup and login, Origin check, rate limits |
| `src/middleware/tenant` | Turns `:tenant_id` into an authorized tenant context |
| `src/auth`, `src/tenants` | Accounts and sessions; organizations, membership and the permission table |
| `src/categories`, `src/products` | Catalog |
| `src/inventory` | Stock movements, the only writer of quantities |
| `src/audit_logs` | Audit writes and the tenant-scoped read |
| `src/identity/idempotency.js` | Stores and replays responses for `Idempotency-Key` |
| `src/db` | Connection pool and the transaction helper |
| `db/migrations`, `scripts/migrate.mjs` | Schema and the migration runner |

## Request lifecycle

1. `requestContext` assigns a request ID and logs the start and finish of the request.
2. `helmet`, then CORS, JSON parsing (100 kB limit) and the PostgreSQL-backed session.
3. `requireTrustedOrigin` refuses writes from unlisted origins.
4. The route runs `sessionAuthMiddleware`, then `requireTenantMember(permission)`, then validation.
5. The service reads, or writes inside `withTransaction`.
6. `errorHandler` maps known constraint names to responses and hides everything else behind a generic 500.

`/health` is mounted before CORS and sessions.

## Tenant context

```mermaid
flowchart TD
    A[":tenant_id from the URL"] --> B{"Positive integer?"}
    B -- no --> E400[400]
    B -- yes --> C{"Row in tenant_members for this user?"}
    C -- no --> E404[404, same as a tenant that does not exist]
    C -- yes --> D{"Role grants the permission?"}
    D -- no --> E403[403]
    D -- yes --> F["req.tenant = { id, membershipRole, ... }"]
```

The URL only selects a tenant. Authority comes from the membership row, read on every request. Services use
`req.tenant.id` and never a tenant ID from a body or query string.

## A stock movement

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Service
    participant D as PostgreSQL
    C->>S: POST movements (Idempotency-Key)
    S->>D: BEGIN
    S->>D: claim the idempotency key
    Note over S,D: a repeat of a finished request replays its response here
    S->>D: SELECT balance and product FOR UPDATE
    S->>D: check archived, insufficient stock, overflow
    S->>D: UPDATE balance
    S->>D: INSERT movement
    S->>D: INSERT audit entry
    S->>D: store the response under the key
    S->>D: COMMIT
    S->>C: 201
```

Any refusal or error rolls the whole transaction back, including the idempotency claim.

## Data model

```mermaid
erDiagram
    users ||--o{ tenant_members : ""
    tenants ||--o{ tenant_members : ""
    tenants ||--o{ categories : ""
    tenants ||--o{ products : ""
    categories |o--o{ products : "(tenant_id, category_id)"
    products ||--|| inventory_balances : "(tenant_id, product_id)"
    inventory_balances ||--o{ inventory_movements : "(tenant_id, product_id)"
    users ||--o{ inventory_movements : "actor"
    tenants |o--o{ audit_logs : ""
    users ||--o{ idempotency_keys : ""
```

- Every tenant-owned table carries `tenant_id`.
- References between tenant-owned tables are composite foreign keys including `tenant_id`, so a row cannot point
  at another tenant's category or product.
- SKU is unique per tenant and category name is unique per tenant, ignoring case.
- A membership is the only link between a user and a tenant. Roles are a `CHECK`-constrained column, not a table.
- The balance is a separate row from the product, so locking stock does not depend on catalog columns and the
  quantity has exactly one home. A product and its zero balance are created together.

## Transaction boundaries

Each state change and its audit entry share one transaction. This covers tenant creation and settings, membership
changes, category and product changes and stock movements. Sign-up writes its audit entry in the same
transaction. Sign-in and sign-out audit entries are written on their own.

## Tenant isolation model

| Layer | What it stops | What it does not stop |
|---|---|---|
| Membership check on every tenant route | Access to a tenant you do not belong to | A route that forgets the middleware |
| `WHERE tenant_id = $1` in every tenant query | Using another tenant's IDs under your own URL | A query that forgets the filter |
| Composite foreign keys | Rows that reference across tenants | Cross-tenant reads |

All tenants share tables and one database role. This is application-level isolation. Row-Level Security would be
the next layer; see [ADR 0001](../decisions/0001-application-level-tenant-isolation.md).
