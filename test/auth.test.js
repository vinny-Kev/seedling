import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startApp } from './helpers.js';

describe('authentication', () => {
    let app;
    before(async () => { app = await startApp(); });
    after(() => app.close());

    test('sign up, sign in, read the session, sign out', async () => {
        const c = await app.user();
        assert.equal((await c.get('/auth/me')).body.data.email, c.email);
        assert.equal((await c.post('/auth/logout')).status, 204);
        assert.equal((await c.get('/auth/me')).status, 401);
    });

    test('duplicate email is rejected whatever its case; weak passwords are rejected', async () => {
        const c = app.client();
        const account = { fullName: 'Ann Example', username: 'ann', email: 'ann@example.test', password: 'Sup3r-secret!' };
        assert.equal((await c.post('/auth/signup', account)).status, 201);
        assert.equal((await c.post('/auth/signup', { ...account, username: 'ann2', email: 'ANN@example.test' })).status, 409);
        assert.equal((await c.post('/auth/signup', { ...account, username: 'bob', email: 'bob@example.test', password: 'short' })).status, 400);
    });

    test('wrong password and unknown email get the same answer', async () => {
        const known = await app.user();
        const wrong = await app.client().post('/auth/login', { email: known.email, password: 'Wr0ng-password!' });
        const unknown = await app.client().post('/auth/login', { email: 'nobody@example.test', password: 'Wr0ng-password!' });
        assert.deepEqual([wrong.status, wrong.body.error.code], [401, 'INVALID_CREDENTIALS']);
        assert.deepEqual([unknown.status, unknown.body.error.code], [401, 'INVALID_CREDENTIALS']);
    });

    test('a disabled account loses its live session', async () => {
        const c = await app.user();
        await app.pool.query('UPDATE users SET is_disabled = true WHERE id = $1', [c.id]);
        assert.equal((await c.get('/auth/me')).status, 401);
    });

    test('a session older than the absolute lifetime is refused', async () => {
        const c = await app.user();
        await app.pool.query(`UPDATE session SET sess = jsonb_set(sess::jsonb, '{authenticatedAt}', '1000')::json WHERE (sess->>'userId')::bigint = $1`, [c.id]);
        assert.equal((await c.get('/auth/me')).status, 401);
    });

    test('writes from an unlisted origin are refused even with a valid session', async () => {
        const c = await app.user();
        const response = await c.request('POST', '/tenants', { name: 'Evil', slug: 'evil-co' }, { origin: 'https://evil.example' });
        assert.equal(response.status, 403);
        assert.equal((await app.pool.query(`SELECT 1 FROM tenants WHERE slug = 'evil-co'`)).rowCount, 0);
    });

    test('repeated failed sign-ins for one account are throttled', async () => {
        const known = await app.user();
        process.env.RATE_LIMIT_DISABLED = 'false';
        try {
            const statuses = [];
            for (let i = 0; i < 11; i += 1) statuses.push((await app.client().post('/auth/login', { email: known.email, password: 'Wr0ng-password!' })).status);
            assert.equal(statuses.at(-1), 429);
            assert.equal(statuses.filter((status) => status === 401).length, 10);
        } finally { process.env.RATE_LIMIT_DISABLED = 'true'; }
    });

    test('malformed JSON is a 400 and health checks answer without a session', async () => {
        assert.equal((await app.client().post('/auth/login', '{not json')).status, 400);
        assert.equal((await app.client().get('/health/ready')).status, 200);
    });
});
