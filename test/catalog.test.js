import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startApp } from './helpers.js';

describe('products and categories', () => {
    let app, t;
    before(async () => { app = await startApp(); t = await app.tenant(); });
    after(() => app.close());

    test('input is validated and SKUs are normalised', async () => {
        for (const body of [{}, { sku: 'A B', name: 'x' }, { sku: 'A', name: ' ' }, { sku: 'A', name: 'x', quantity: 5 },
            { sku: 'A', name: 'x', reorderThreshold: -1 }, { sku: 'A', name: 'x', categoryId: '1' }, []]) {
            assert.equal((await t.admin.post(`${t.url}/products`, body)).status, 400, JSON.stringify(body));
        }
        const created = await t.admin.post(`${t.url}/products`, { sku: ' bolt-8 ', name: 'Bolt' });
        assert.deepEqual([created.status, created.body.data.sku, created.body.data.quantity], [201, 'BOLT-8', 0]);
    });

    test('input the database cannot store is a client error, not a 500', async () => {
        const product = await app.product(t);
        const attempts = [
            t.admin.post(`${t.url}/products`, { sku: 'NUL-1', name: 'a\u0000b' }),
            t.admin.post(`${t.url}/products`, { sku: '\u00df'.repeat(64), name: 'x' }),
            t.admin.patch(product.url, { name: 'x', updatedAt: '1' }),
            t.admin.get(`${t.url}/products?q=%00`),
            t.admin.post('/tenants', { name: 'Keyed', slug: 'keyed-co' }, { 'idempotency-key': 'short' }),
        ];
        for (const response of await Promise.all(attempts)) assert.equal(response.status, 400, JSON.stringify(response.body));
        const charset = await t.admin.request('POST', `${t.url}/categories`, '{"name":"x"}', { 'content-type': 'application/json; charset=latin9' });
        assert.equal(charset.status, 415);
    });

    test('a SKU is unique within a tenant and free to reuse in another', async () => {
        const other = await app.tenant();
        await app.product(t, { sku: 'DUP-1' });
        const again = await t.admin.post(`${t.url}/products`, { sku: 'dup-1', name: 'x' });
        assert.deepEqual([again.status, again.body.error.code], [409, 'SKU_TAKEN']);
        await app.product(other, { sku: 'DUP-1' });
    });

    test('search, filters and pagination', async () => {
        const s = await app.tenant();
        const category = (await s.admin.post(`${s.url}/categories`, { name: 'Paint' })).body.data;
        await app.product(s, { sku: 'RED-1', name: 'Red paint 100%', categoryId: category.id, reorderThreshold: 3 });
        await app.product(s, { sku: 'BLU-1', name: 'Blue paint', stock: 10, reorderThreshold: 3 });
        const old = await app.product(s, { sku: 'OLD-1', name: 'Old brush' });
        assert.equal((await s.admin.patch(old.url, { archived: true })).body.data.archived, true);

        const skus = async (query) => (await s.operator.get(`${s.url}/products${query}`)).body.data.map((p) => p.sku).sort();
        assert.deepEqual(await skus(''), ['BLU-1', 'RED-1']);
        assert.deepEqual(await skus('?status=archived'), ['OLD-1']);
        assert.deepEqual(await skus('?q=paint&status=all'), ['BLU-1', 'RED-1']);
        assert.deepEqual(await skus('?q=%25'), ['RED-1']); // a typed % matches only a literal %
        assert.deepEqual(await skus(`?categoryId=${category.id}`), ['RED-1']);
        assert.deepEqual(await skus('?belowReorder=true'), ['RED-1']);

        const page = (await s.operator.get(`${s.url}/products?limit=1&page=2`)).body;
        assert.deepEqual([page.data.length, page.pagination.total, page.pagination.hasMore], [1, 2, false]);
        assert.equal((await s.operator.get(`${s.url}/products?limit=500`)).status, 400);
        assert.equal((await s.operator.get(`${s.url}/products?status=nope`)).status, 400);
    });

    test('an update from a stale copy is refused', async () => {
        const product = await app.product(t);
        const first = await t.admin.patch(product.url, { name: 'Renamed', updatedAt: product.updatedAt });
        assert.equal(first.status, 200);
        const stale = await t.admin.patch(product.url, { name: 'Clobber', updatedAt: product.updatedAt });
        assert.deepEqual([stale.status, stale.body.error.code], [409, 'PRODUCT_STALE']);
        assert.equal((await t.admin.get(product.url)).body.data.name, 'Renamed');
    });

    test('archived products keep their history and refuse new movements', async () => {
        const product = await app.product(t, { stock: 2 });
        await t.admin.patch(product.url, { archived: true });
        const refused = await t.admin.post(`${product.url}/movements`, { type: 'stock_out', quantity: 1, reason: 'sale' });
        assert.deepEqual([refused.status, refused.body.error.code], [409, 'PRODUCT_ARCHIVED']);
        assert.equal((await t.admin.get(`${product.url}/movements`)).body.data.length, 1);
        await t.admin.patch(product.url, { archived: false });
        assert.equal((await t.admin.post(`${product.url}/movements`, { type: 'stock_out', quantity: 1, reason: 'sale' })).status, 201);
    });

    test('category names are unique per tenant and a category in use cannot be deleted', async () => {
        const category = (await t.admin.post(`${t.url}/categories`, { name: 'Tools' })).body.data;
        assert.equal((await t.admin.post(`${t.url}/categories`, { name: 'tools' })).body.error.code, 'CATEGORY_NAME_TAKEN');
        const product = await app.product(t, { categoryId: category.id });
        assert.equal((await t.admin.delete(`${t.url}/categories/${category.id}`)).body.error.code, 'CATEGORY_IN_USE');
        await t.admin.patch(product.url, { categoryId: null });
        assert.equal((await t.admin.delete(`${t.url}/categories/${category.id}`)).status, 204);
    });
});
