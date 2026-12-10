import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startApp } from './helpers.js';

describe('inventory movements', () => {
    let app, t;
    before(async () => { app = await startApp(); t = await app.tenant(); });
    after(() => app.close());

    const move = (who, product, type, quantity, headers) => who.post(`${product.url}/movements`, { type, quantity, reason: 'test' }, headers);
    // The invariant everything else exists to protect: the balance equals the sum of the recorded movements.
    const assertLedger = async (product, expected) => {
        const { rows: [row] } = await app.pool.query(
            `SELECT b.quantity, COALESCE(SUM(m.delta), 0)::int AS ledger, COUNT(m.id)::int AS movements
             FROM inventory_balances b LEFT JOIN inventory_movements m ON m.tenant_id = b.tenant_id AND m.product_id = b.product_id
             WHERE b.product_id = $1 GROUP BY b.quantity`, [product.id]);
        assert.equal(row.quantity, expected);
        assert.equal(row.ledger, expected);
        return row.movements;
    };

    test('stock in, stock out and adjustment are recorded with actor and reason', async () => {
        const product = await app.product(t);
        assert.equal((await move(t.operator, product, 'stock_in', 10)).body.data.quantityAfter, 10);
        assert.equal((await move(t.operator, product, 'stock_out', 3)).body.data.quantityAfter, 7);
        const counted = (await move(t.admin, product, 'adjustment', 5)).body.data;
        assert.deepEqual([counted.delta, counted.quantityAfter], [-2, 5]);
        assert.equal((await move(t.admin, product, 'adjustment', 5)).body.data.delta, 0);
        assert.equal(await assertLedger(product, 5), 4);
        const history = (await t.operator.get(`${product.url}/movements`)).body.data;
        assert.deepEqual(history.map((m) => m.type), ['adjustment', 'adjustment', 'stock_out', 'stock_in']);
        assert.equal(history.at(-1).actorUserId, t.operator.id);
        assert.equal(history.at(-1).reason, 'test');
    });

    test('taking more than is in stock changes nothing', async () => {
        const product = await app.product(t, { stock: 2 });
        const response = await move(t.operator, product, 'stock_out', 3);
        assert.deepEqual([response.status, response.body.error.code], [409, 'INSUFFICIENT_STOCK']);
        assert.equal(await assertLedger(product, 2), 1);
    });

    test('invalid movements are rejected', async () => {
        const product = await app.product(t, { stock: 1 });
        for (const body of [{ type: 'stock_in', quantity: 0, reason: 'x' }, { type: 'stock_in', quantity: -1, reason: 'x' },
            { type: 'stock_in', quantity: 1.5, reason: 'x' }, { type: 'stock_in', quantity: '1', reason: 'x' },
            { type: 'stock_in', quantity: 1 }, { type: 'sale', quantity: 1, reason: 'x' },
            { type: 'stock_in', quantity: 2147483647, reason: 'overflow' }]) {
            assert.equal((await t.admin.post(`${product.url}/movements`, body)).status, 400, JSON.stringify(body));
        }
        await assertLedger(product, 1);
    });

    test('concurrent stock-outs never oversell', async () => {
        const product = await app.product(t, { stock: 10 });
        const results = await Promise.all(Array.from({ length: 25 }, () => move(t.operator, product, 'stock_out', 1)));
        assert.equal(results.filter((r) => r.status === 201).length, 10);
        assert.equal(results.filter((r) => r.body.error?.code === 'INSUFFICIENT_STOCK').length, 15);
        assert.equal(await assertLedger(product, 0), 11);
    });

    test('concurrent mixed movements lose no update', async () => {
        const product = await app.product(t, { stock: 100 });
        const results = await Promise.all(Array.from({ length: 30 }, (_, i) => move(t.operator, product, i % 2 ? 'stock_in' : 'stock_out', i % 2 ? 3 : 1)));
        assert.ok(results.every((r) => r.status === 201));
        await assertLedger(product, 100 + 15 * 3 - 15);
        // Each movement saw the quantity its predecessor left.
        const { rows } = await app.pool.query('SELECT delta, quantity_after FROM inventory_movements WHERE product_id = $1 ORDER BY id', [product.id]);
        rows.reduce((previous, row) => { assert.equal(row.quantity_after, previous + row.delta); return row.quantity_after; }, 0);
        // The API lists the newest first in that same order, not in the order the transactions happened to start.
        const history = (await t.operator.get(`${product.url}/movements?limit=20`)).body.data;
        history.slice(0, -1).forEach((m, i) => assert.equal(m.quantityAfter - m.delta, history[i + 1].quantityAfter));
    });

    test('a retried request with the same Idempotency-Key moves stock once', async () => {
        const product = await app.product(t, { stock: 10 });
        const headers = { 'idempotency-key': 'dispatch-order-1001' };
        const results = await Promise.all(Array.from({ length: 5 }, () => move(t.operator, product, 'stock_out', 4, headers)));
        assert.ok(results.every((r) => r.status === 201));
        assert.equal(new Set(results.map((r) => r.body.data.id)).size, 1);
        assert.equal(await assertLedger(product, 6), 2);
        const reused = await move(t.operator, product, 'stock_out', 1, headers);
        assert.deepEqual([reused.status, reused.body.error.code], [422, 'IDEMPOTENCY_KEY_REUSED']);
        assert.equal((await move(t.operator, product, 'stock_out', 1, { 'idempotency-key': 'short' })).status, 400);
        await assertLedger(product, 6);
    });

    test('a replay is confined to the tenant the key was used in', async () => {
        const product = await app.product(t, { stock: 5 });
        const other = await app.tenant();
        assert.equal((await t.admin.post(`${other.url}/members`, { email: other.operator.email })).status, 404);
        assert.equal((await other.admin.post(`${other.url}/members`, { email: t.admin.email })).status, 201);
        const headers = { 'idempotency-key': 'cross-tenant-3003' };
        assert.equal((await move(t.admin, product, 'stock_out', 1, headers)).status, 201);
        const elsewhere = await t.admin.post(`${other.url}/products/${product.id}/movements`, { type: 'stock_out', quantity: 1, reason: 'test' }, headers);
        assert.equal(elsewhere.status, 404);
    });

    test('a failed request does not consume its Idempotency-Key', async () => {
        const product = await app.product(t, { stock: 1 });
        const headers = { 'idempotency-key': 'dispatch-order-2002' };
        assert.equal((await move(t.operator, product, 'stock_out', 2, headers)).status, 409);
        await move(t.admin, product, 'stock_in', 1);
        assert.equal((await move(t.operator, product, 'stock_out', 2, headers)).status, 201);
        await assertLedger(product, 0);
    });

    test('if the audit write fails, the balance and the movement roll back with it', async () => {
        const product = await app.product(t, { stock: 8 });
        await app.pool.query(`
            CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$;
            CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_audit()`);
        try {
            const response = await move(t.operator, product, 'stock_out', 3);
            assert.equal(response.status, 500);
            assert.doesNotMatch(JSON.stringify(response.body), /forced/);
        } finally {
            await app.pool.query('DROP TRIGGER fail_audit ON audit_logs; DROP FUNCTION fail_audit');
        }
        assert.equal(await assertLedger(product, 8), 1);
    });

    test('movement history cannot be rewritten and the balance cannot go negative, even by SQL', async () => {
        const product = await app.product(t, { stock: 3 });
        await assert.rejects(app.pool.query('UPDATE inventory_movements SET delta = 100 WHERE product_id = $1', [product.id]), /append-only/);
        await assert.rejects(app.pool.query('DELETE FROM inventory_movements WHERE product_id = $1', [product.id]), /append-only/);
        await assert.rejects(app.pool.query('UPDATE inventory_balances SET quantity = -1 WHERE product_id = $1', [product.id]), { code: '23514' });
        await assertLedger(product, 3);
    });
});
