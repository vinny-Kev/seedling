// Boots the real app against a scratch PostgreSQL database. Each test file resets the schema.
import assert from 'node:assert/strict';
import pg from 'pg';
import { listMigrationFiles } from '../scripts/migrations/plan.mjs';

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgresql://seedling:seedling@127.0.0.1:55432/seedling_test';
const databaseName = new URL(databaseUrl).pathname.slice(1);
// The schema is dropped on every run, so only a database that is clearly disposable is accepted.
if (!/^[a-z0-9_]+_test$/.test(databaseName)) throw new Error(`Refusing to run tests against "${databaseName}": the name must end in _test.`);

export const origin = 'http://app.test';
Object.assign(process.env, {
    DATABASE_URL: databaseUrl, SESSION_SECRET: 'test-only-session-secret-0123456789abcdef', APP_ORIGINS: origin,
    NODE_ENV: 'test', APP_ENV: 'development', RATE_LIMIT_DISABLED: 'true', LOG_LEVEL: 'silent', TRUST_PROXY: '0',
});

const withClient = async (connectionString, work) => {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try { return await work(client); } finally { await client.end(); }
};

export const resetDatabase = async () => {
    const maintenance = new URL(databaseUrl);
    maintenance.pathname = '/postgres';
    await withClient(maintenance.href, async (client) => {
        const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
        if (!exists.rowCount) await client.query(`CREATE DATABASE ${databaseName}`);
    });
    await withClient(databaseUrl, async (client) => {
        await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
        for (const file of listMigrationFiles(new URL('../db/migrations', import.meta.url).pathname)) await client.query(file.sql);
    });
};

export const startApp = async () => {
    await resetDatabase();
    const { createApp } = await import('../src/app.js');
    const { pool } = await import('../src/db/pool.js');
    const server = await new Promise((resolve) => { const s = createApp().listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const client = () => {
        let cookie = '';
        const request = async (method, path, body, headers = {}) => {
            const response = await fetch(base + path, {
                method,
                headers: { origin, ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
                body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
            });
            const set = response.headers.get('set-cookie');
            if (set) cookie = set.split(';')[0];
            const text = await response.text();
            return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
        };
        return {
            request,
            get cookie() { return cookie; },
            get: (path) => request('GET', path),
            post: (path, body, headers) => request('POST', path, body ?? {}, headers),
            patch: (path, body) => request('PATCH', path, body),
            delete: (path) => request('DELETE', path),
        };
    };

    let counter = 0;
    // A signed-in account.
    const user = async () => {
        const n = ++counter;
        const account = { fullName: 'Test Person', username: `user${n}`, email: `user${n}@example.test`, password: 'Sup3r-secret!' };
        const c = client();
        assert.equal((await c.post('/auth/signup', account)).status, 201);
        const login = await c.post('/auth/login', { email: account.email, password: account.password });
        assert.equal(login.status, 200);
        return Object.assign(c, { id: login.body.data.id, email: account.email, password: account.password });
    };
    // An organization with an admin and an operator.
    const tenant = async () => {
        const admin = await user();
        const operator = await user();
        const created = await admin.post('/tenants', { name: 'Acme', slug: `acme-${counter}` });
        assert.equal(created.status, 201);
        const url = `/tenants/${created.body.data.id}`;
        assert.equal((await admin.post(`${url}/members`, { email: operator.email })).status, 201);
        return { id: created.body.data.id, url, admin, operator };
    };
    const product = async (t, { stock = 0, ...fields } = {}) => {
        const n = ++counter;
        const created = await t.admin.post(`${t.url}/products`, { sku: `SKU-${n}`, name: `Widget ${n}`, ...fields });
        assert.equal(created.status, 201, JSON.stringify(created.body));
        const url = `${t.url}/products/${created.body.data.id}`;
        if (stock) assert.equal((await t.admin.post(`${url}/movements`, { type: 'stock_in', quantity: stock, reason: 'opening' })).status, 201);
        return { ...created.body.data, url };
    };

    const close = async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await pool.end();
    };
    return { client, user, tenant, product, pool, close };
};
