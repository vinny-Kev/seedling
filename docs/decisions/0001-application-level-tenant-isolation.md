# 0001. Tenant isolation in the application

**Decision.** Shared tables with a `tenant_id` column. A middleware resolves membership, every query filters by
tenant, and composite foreign keys stop cross-tenant references.

**Alternatives.** Row-Level Security adds a database-enforced read barrier but needs a per-transaction tenant
setting on pooled connections and a non-owner database role. A schema or database per tenant isolates more
strongly at a much higher operating cost.

**Consequences.** Isolation depends on code review and tests. `test/tenancy.test.js` attempts cross-tenant access
on every tenant route. RLS remains a reasonable next layer.
