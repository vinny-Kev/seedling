import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startApp } from './helpers.js';

describe('tenancy, membership and isolation', () => {
    let app, acme, globex, acmeProduct, acmeCategory;
    before(async () => {
        app = await startApp();
        acme = await app.tenant();
        globex = await app.tenant();
        acmeCategory = (await acme.admin.post(`${acme.url}/categories`, { name: 'Hardware' })).body.data;
        acmeProduct = await app.product(acme, { stock: 5 });
    });
    after(() => app.close());

    test('creating a tenant makes the creator its admin; slugs are unique; retries replay', async () => {
        const c = await app.user();
        const body = { name: 'Initech', slug: 'initech' };
        const first = await c.post('/tenants', body, { 'idempotency-key': 'create-initech-1' });
        const retry = await c.post('/tenants', body, { 'idempotency-key': 'create-initech-1' });
        assert.equal(first.status, 201);
        assert.equal(first.body.data.membershipRole, 'admin');
        assert.deepEqual(retry.body, first.body);
        assert.equal((await c.post('/tenants', body)).body.error.code, 'TENANT_SLUG_TAKEN');
        assert.equal((await c.get('/tenants')).body.data.length, 1);
    });

    test('every tenant route answers 404 to a non-member, for reads and writes alike', async () => {
        const outsider = globex.admin;
        const attempts = [
            ['GET', acme.url], ['PATCH', acme.url, { name: 'Taken over' }],
            ['GET', `${acme.url}/members`], ['POST', `${acme.url}/members`, { email: outsider.email }],
            ['PATCH', `${acme.url}/members/${acme.operator.id}`, { role: 'admin' }], ['DELETE', `${acme.url}/members/${acme.operator.id}`],
            ['GET', `${acme.url}/categories`], ['POST', `${acme.url}/categories`, { name: 'x' }],
            ['PATCH', `${acme.url}/categories/${acmeCategory.id}`, { name: 'x' }], ['DELETE', `${acme.url}/categories/${acmeCategory.id}`],
            ['GET', `${acme.url}/products`], ['POST', `${acme.url}/products`, { sku: 'X', name: 'x' }],
            ['GET', acmeProduct.url], ['PATCH', acmeProduct.url, { name: 'x' }],
            ['GET', `${acmeProduct.url}/movements`], ['POST', `${acmeProduct.url}/movements`, { type: 'stock_out', quantity: 1, reason: 'theft' }],
            ['GET', `${acme.url}/audit-logs`],
        ];
        for (const [method, path, body] of attempts) {
            const response = await outsider.request(method, path, body);
            assert.equal(response.status, 404, `${method} ${path}`);
        }
        assert.equal((await acme.admin.get(acmeProduct.url)).body.data.quantity, 5);
    });

    test("another tenant's IDs used under your own tenant URL are not found either", async () => {
        const product = `${globex.url}/products/${acmeProduct.id}`;
        assert.equal((await globex.admin.get(product)).status, 404);
        assert.equal((await globex.admin.patch(product, { name: 'x' })).status, 404);
        assert.equal((await globex.admin.get(`${product}/movements`)).status, 404);
        assert.equal((await globex.admin.post(`${product}/movements`, { type: 'stock_out', quantity: 1, reason: 'theft' })).status, 404);
        assert.equal((await globex.admin.patch(`${globex.url}/categories/${acmeCategory.id}`, { name: 'x' })).status, 404);
        assert.equal((await globex.admin.delete(`${globex.url}/categories/${acmeCategory.id}`)).status, 404);
        const borrowed = await globex.admin.post(`${globex.url}/products`, { sku: 'BORROW', name: 'x', categoryId: acmeCategory.id });
        assert.equal(borrowed.body.error.code, 'CATEGORY_NOT_FOUND');
        assert.equal((await globex.admin.get(`${globex.url}/products?status=all`)).body.data.length, 0);
        assert.equal((await acme.admin.get(acmeProduct.url)).body.data.quantity, 5);
    });

    test('the database itself rejects cross-tenant references', async () => {
        await assert.rejects(app.pool.query('INSERT INTO inventory_balances (tenant_id, product_id) VALUES ($1,$2)', [globex.id, acmeProduct.id]),
            { code: '23503' });
        await assert.rejects(app.pool.query(`INSERT INTO products (tenant_id, category_id, sku, name) VALUES ($1,$2,'DIRECT','x')`, [globex.id, acmeCategory.id]),
            { code: '23503' });
    });

    test('operators can view and move stock but not manage anything', async () => {
        const { operator } = acme;
        assert.equal((await operator.get(acmeProduct.url)).status, 200);
        assert.equal((await operator.get(`${acmeProduct.url}/movements`)).status, 200);
        const refused = [
            ['POST', `${acme.url}/products`, { sku: 'NOPE', name: 'x' }], ['PATCH', acmeProduct.url, { name: 'x' }],
            ['POST', `${acme.url}/categories`, { name: 'x' }], ['PATCH', acme.url, { name: 'x' }],
            ['GET', `${acme.url}/members`], ['POST', `${acme.url}/members`, { email: globex.admin.email }],
            ['GET', `${acme.url}/audit-logs`],
            ['POST', `${acmeProduct.url}/movements`, { type: 'adjustment', quantity: 0, reason: 'recount' }],
            ['DELETE', `${acme.url}/members/${acme.admin.id}`],
        ];
        for (const [method, path, body] of refused) {
            assert.equal((await operator.request(method, path, body)).status, 403, `${method} ${path}`);
        }
    });

    test('membership changes apply immediately and a tenant keeps an admin', async () => {
        const t = await app.tenant();
        assert.equal((await t.admin.post(`${t.url}/members`, { email: t.operator.email })).body.error.code, 'ALREADY_MEMBER');
        assert.equal((await t.admin.patch(`${t.url}/members/${t.admin.id}`, { role: 'operator' })).body.error.code, 'CANNOT_CHANGE_OWN_ROLE');
        assert.equal((await t.admin.delete(`${t.url}/members/${t.admin.id}`)).body.error.code, 'LAST_ADMIN');
        assert.equal((await t.admin.delete(`${t.url}/members/${t.operator.id}`)).status, 204);
        assert.equal((await t.operator.get(t.url)).status, 404);
    });

    test('a disabled admin does not count as the admin a tenant keeps', async () => {
        const t = await app.tenant();
        assert.equal((await t.admin.patch(`${t.url}/members/${t.operator.id}`, { role: 'admin' })).status, 200);
        await app.pool.query('UPDATE users SET is_disabled = true WHERE id = $1', [t.operator.id]);
        assert.equal((await t.admin.delete(`${t.url}/members/${t.admin.id}`)).body.error.code, 'LAST_ADMIN');
        assert.equal((await t.admin.delete(`${t.url}/members/${t.operator.id}`)).status, 204);
    });

    test('two admins demoting each other at once leave one admin', async () => {
        const t = await app.tenant();
        assert.equal((await t.admin.patch(`${t.url}/members/${t.operator.id}`, { role: 'admin' })).status, 200);
        // Hold the tenant row so both requests are in flight together, then let them go. Without the lock in the
        // service, both demotions pass their role check and the tenant ends up with no admin.
        const holder = await app.pool.connect();
        let requests;
        try {
            await holder.query('BEGIN');
            await holder.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [t.id]);
            requests = Promise.all([
                t.admin.patch(`${t.url}/members/${t.operator.id}`, { role: 'operator' }),
                t.operator.patch(`${t.url}/members/${t.admin.id}`, { role: 'operator' }),
            ]);
            await new Promise((resolve) => setTimeout(resolve, 300));
            await holder.query('COMMIT');
        } finally { holder.release(); }
        const results = await requests;
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
        const { rows } = await app.pool.query(`SELECT 1 FROM tenant_members WHERE tenant_id = $1 AND membership_role = 'admin'`, [t.id]);
        assert.equal(rows.length, 1);
    });

    test('audit entries are tenant-scoped, name the actor, and cannot be rewritten', async () => {
        const log = (await acme.admin.get(`${acme.url}/audit-logs`)).body.data;
        const actions = log.map((entry) => entry.action);
        for (const action of ['CREATE TENANT', 'ADD TENANT MEMBER', 'CREATE CATEGORY', 'CREATE PRODUCT', 'RECORD STOCK MOVEMENT']) {
            assert.ok(actions.includes(action), action);
        }
        assert.ok(log.every((entry) => entry.userId === acme.admin.id));
        const leaked = await app.pool.query('SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND user_id IN ($2,$3)', [globex.id, acme.admin.id, acme.operator.id]);
        assert.equal(leaked.rowCount, 0);
        await assert.rejects(app.pool.query('UPDATE audit_logs SET action = $1', ['x']), /append-only/);
        await assert.rejects(app.pool.query('DELETE FROM audit_logs'), /append-only/);
    });
});
