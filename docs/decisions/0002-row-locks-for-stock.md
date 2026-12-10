# 0002. Row locks for stock changes

**Decision.** Lock the balance row with `SELECT ... FOR UPDATE` and compute the new quantity under the lock.

**Alternatives.** A conditional `UPDATE ... WHERE quantity >= n` covers stock-out but not a counted adjustment,
which needs the old value to compute the difference. Optimistic version checks and `SERIALIZABLE` isolation both
push retries to the client under contention.

**Consequences.** Movements of one product queue. Different products do not block each other.
