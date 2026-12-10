# A sneak peek into how I handle engineering and collaboration

## What Seedling is, and why it exists

Seedling is a multi-tenant inventory backend. People sign up, create an organization, add members, keep a catalog of products and categories, and move stock. Each organization sees only its own data.

It is a curated, history-filtered derivative of a larger private codebase (Bean), extended into a standalone service so that I have something I can show. I set the scope and the engineering rules; coding agents wrote most of the new code. The earliest commits are filtered snapshots that do not run. The first commit of the standalone service that does is `107418e`, "feat: categories, products and ledger-recorded stock movements". Treat the history as an edited record, not an untouched fork.

## Architecture

It is Node.js and Express over PostgreSQL, using the `pg` driver with SQL written by hand. Code is grouped by feature (auth, tenants, categories, products, inventory, audit), with shared middleware for sessions, tenant membership and request context. Writes go through one transaction helper: a successful result commits, while an error status or a thrown exception rolls back. Schema changes are numbered SQL files applied by a small runner that records checksums and does a dry run unless told otherwise.

## Multi-tenancy

All organizations share one set of tables. The tenant ID in a URL only selects a tenant; authority comes from the caller's row in `tenant_members`, read on each request. A non-member gets 404 rather than 403, so tenant IDs cannot be probed.

Roles are per tenant. Operators read the catalog and record stock in and out. Admins also edit the catalog, adjust stock, manage members and read the audit log.

Queries filter by `tenant_id`, and the schema backs this up with composite foreign keys, so a product cannot point at another tenant's category even through a direct insert.

## Inventory consistency

A product has a balance row and a history of movements. One code path changes quantities, and it writes the balance, the movement and the audit entry in a single transaction. A test forces the audit insert to fail and checks that the other two roll back.

The database holds the line independently where it can: a `CHECK` keeps balances non-negative, and triggers reject updates or deletes on movements and audit entries. Those triggers guard against application bugs, not against someone with ownership of the database.

An adjustment records a physical count; the service computes the difference. A count matching the books is still recorded, because it is evidence that someone counted.

## Concurrency

Stock movements lock the balance row with `SELECT ... FOR UPDATE`, so concurrent movements of one product queue. Tests fire parallel stock-outs and check that the stock is never oversold and the balance still equals the sum of the movements.

Retries are handled with an optional `Idempotency-Key` on stock movements and organization creation. The stored response commits with the work, so a failed request does not consume its key.

Membership changes lock the tenant row and re-read the caller's role under that lock, so two admins demoting each other cannot leave nobody in charge. Product edits accept the `updatedAt` the client last saw and refuse a stale one.

## Security boundaries

Authentication is a server-side session stored in PostgreSQL, with idle and absolute expiry and a new session ID at sign-in. State-changing requests must carry an allowed `Origin`. Sign-in gives the same answer for an unknown email and a wrong password, and is rate limited by address and by account.

## Trade-offs

- Tenant isolation lives in application queries and foreign keys, not row-level security. It is simpler to follow, but a query that forgets its tenant filter would not be caught by the database.
- Rate limit counters are in process memory, so they are per instance.
- Limiting sign-ins per account means someone can deliberately lock another person out for a while.
- There is no email verification, so signup has to say when an address is taken.
- Admins add existing accounts directly; there is no invitation or acceptance step. Attempts are rate limited, but an admin can still learn whether an email is registered.

## Collaboration

My collaboration footprint here is small: Faith Gasmen (GasmenPro) appears in one code commit and one merge commit.

Their code commit, `dc5095f` "System Update", added an endpoint to update an inventory item: validation middleware and a service that locked the row, updated it and wrote the audit entry in one transaction. It also reformatted the inventory route and validation files and simplified the audit insert. Some files from the original commit are omitted from this history. I merged their branch in `7168279` (pull request #2). Later, `73a0218` shows them merging pull request #10 from my branch. These show merges, not a review process.

Little of that code survives. Once tenants existed, I added tenant scoping to the update path in `71f9e1e`, and the path was removed in `107418e`, when the single inventory table was replaced with products, balances and movements. `git blame` at HEAD attributes only blank lines and closing braces to them. The `item_id` pattern their commit introduced is still what validates numeric IDs in URLs, now inside a shared pattern registry.
