-- Stock. inventory_balances holds the current quantity; inventory_movements is the record of how it got there.
-- The application changes a balance only together with a movement row, in one transaction.

CREATE TABLE inventory_balances (
    tenant_id bigint NOT NULL,
    product_id bigint NOT NULL,
    quantity integer NOT NULL DEFAULT 0 CONSTRAINT inventory_balances_not_negative CHECK (quantity >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, product_id),
    FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);

CREATE TABLE inventory_movements (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id bigint NOT NULL,
    product_id bigint NOT NULL,
    movement_type varchar(20) NOT NULL CHECK (movement_type IN ('stock_in', 'stock_out', 'adjustment')),
    delta integer NOT NULL,
    quantity_after integer NOT NULL CHECK (quantity_after >= 0),
    reason varchar(200) NOT NULL CHECK (length(btrim(reason)) > 0),
    actor_user_id bigint NOT NULL REFERENCES users (id),
    request_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, product_id) REFERENCES inventory_balances (tenant_id, product_id),
    CHECK ((movement_type = 'stock_in' AND delta > 0) OR (movement_type = 'stock_out' AND delta < 0) OR movement_type = 'adjustment')
);
CREATE INDEX idx_inventory_movements_product ON inventory_movements (tenant_id, product_id, created_at DESC, id DESC);
CREATE TRIGGER inventory_movements_append_only BEFORE UPDATE OR DELETE ON inventory_movements
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();
