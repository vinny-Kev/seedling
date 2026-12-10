-- Removes stock balances and the whole movement history.
DROP TABLE inventory_movements, inventory_balances;
DELETE FROM schema_migrations WHERE version = '003';
