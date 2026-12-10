# 0003. A stored balance beside an append-only ledger

**Decision.** Keep the current quantity in `inventory_balances` and every change in `inventory_movements`, written
in one transaction.

**Alternatives.** Summing the ledger on every read removes duplication but makes reads and locking grow with
history. Overwriting a quantity column with no ledger loses why it changed.

**Consequences.** The two can only diverge through a code path that writes one without the other. There is one
writer, and tests assert the sum.
