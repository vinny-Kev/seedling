# 0004. Two roles, per tenant

**Decision.** `admin` and `operator` on the membership row, with a permission table in code.

**Alternatives.** Bean combined account-wide roles and permission tables with membership roles. That serves a
platform with many modules; here it would add two tables and a second path to authorization.

**Consequences.** Custom roles need a code change. There is no platform-wide administrator.
