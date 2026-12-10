-- Removes products and categories. Run 003 first.
DROP TABLE products, categories;
DELETE FROM schema_migrations WHERE version = '002';
