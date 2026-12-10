-- Removes the base schema and all its data. Run 003 and 002 first.
DROP TABLE idempotency_keys, audit_logs, tenant_members, tenants, users;
DROP FUNCTION reject_history_change();
DELETE FROM schema_migrations WHERE version = '001';
