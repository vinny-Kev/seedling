-- Categories and products. (tenant_id, id) is unique on both so that referencing rows can use composite
-- foreign keys: the database itself then rejects a reference that crosses tenants.

CREATE TABLE categories (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id bigint NOT NULL REFERENCES tenants (id),
    name varchar(100) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX uq_categories_tenant_name ON categories (tenant_id, lower(name));

CREATE TABLE products (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id bigint NOT NULL REFERENCES tenants (id),
    category_id bigint,
    sku varchar(64) NOT NULL CHECK (sku = upper(sku)),
    name varchar(200) NOT NULL,
    description varchar(2000),
    unit varchar(20) NOT NULL DEFAULT 'unit',
    reorder_threshold integer CHECK (reorder_threshold >= 0),
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    CONSTRAINT fk_products_category FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id)
);
-- A SKU is unique within a tenant, archived products included.
CREATE UNIQUE INDEX uq_products_tenant_sku ON products (tenant_id, sku);
CREATE INDEX idx_products_tenant_created ON products (tenant_id, created_at DESC, id DESC);
