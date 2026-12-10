# 0005. Idempotency keys stored with the effect

**Decision.** Keep keys and responses in PostgreSQL, written in the same transaction as the change.

**Alternatives.** An in-memory or external cache can disagree with the database after a crash.

**Consequences.** A key is recorded only if the change committed. Support is limited to tenant creation and stock
movements, where a duplicate does real harm.
