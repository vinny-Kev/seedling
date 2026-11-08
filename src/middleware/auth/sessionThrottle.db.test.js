import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe } from 'node:test';
import connectPgSimple from 'connect-pg-simple';
import express from 'express';
import session from 'express-session';
import { config } from '../../config.js';
import { pool } from '../../db/pool.js';
import { integrationTest as test, reportBlockedIntegrationCheck } from '../../integrations/tests/integrationTestReporter.js';
import { count, one, resetSchema, seedFixtures, testDatabaseSkipReason } from '../../integrations/tests/support/testDatabase.js';
import { sessionAuthMiddleware } from './sessionAuthMiddleware.js';
import { clock, sessionActivity, sessionPolicy, throttleSessionTouch } from './sessionActivity.js';

if (testDatabaseSkipReason) {
    reportBlockedIntegrationCheck('PostgreSQL session throttle tests', 'a local *_test database is configured', `skipped: ${testDatabaseSkipReason}`);
}

// Real express-session, real PostgreSQL store, real sessionAuthMiddleware. `clock` is the one seam: it moves the throttle
// and the idle check; the database keeps real time. Statements are counted at the pool, where the store sends them.
const { idleMs, touchThrottleMs } = sessionPolicy;
let server;
let baseUrl;
let fakeNow;
const realNow = clock.now;
const statements = [];
const realQuery = pool.query.bind(pool);

const startApp = async () => {
    const PostgresSessionStore = connectPgSimple(session);
    const app = express();
    app.use(session({ name: 't.sid', store: throttleSessionTouch(new PostgresSessionStore({ pool })), secret: config.sessionSecret,
        resave: false, saveUninitialized: false, rolling: true, cookie: { httpOnly: true, maxAge: idleMs } }));
    app.post('/login', (req, res, next) => req.session.regenerate((error) => {
        if (error) return next(error);
        req.session.userId = 1;
        req.session.authenticatedAt = Date.now();
        return req.session.save((saveError) => (saveError ? next(saveError) : res.json({ sid: req.sessionID })));
    }));
    app.get('/ping', sessionAuthMiddleware, (req, res) => res.json({ ok: true, sid: req.sessionID }));
    app.post('/logout', (req, res, next) => req.session.destroy((error) => (error ? next(error) : res.status(204).end())));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
};

const login = async () => {
    const response = await fetch(`${baseUrl}/login`, { method: 'POST' });
    const sid = (await response.json()).sid;
    return { cookie: response.headers.get('set-cookie').split(';')[0], sid };
};
const ping = async (cookie) => { const response = await fetch(`${baseUrl}/ping`, { headers: { cookie } }); return response.status; };
const touches = () => statements.filter((entry) => /UPDATE "?session"? SET expire/i.test(entry.sql));
const saves = () => statements.filter((entry) => /INSERT INTO "?session"?/i.test(entry.sql));
const advance = (ms) => { fakeNow += ms; };

describe('session write throttle with the real session stack (against PostgreSQL)', { skip: testDatabaseSkipReason, concurrency: false }, () => {
    before(async () => { await resetSchema(); await startApp(); });
    after(async () => { await new Promise((resolve) => server.close(resolve)); await pool.end(); });
    beforeEach(async () => {
        await seedFixtures();
        await pool.query('TRUNCATE session');
        fakeNow = 2_000_000_000_000;
        clock.now = () => fakeNow;
        statements.length = 0;
        pool.query = (sql, ...rest) => { if (typeof sql === 'string') statements.push({ sql, params: rest[0] }); return realQuery(sql, ...rest); };
    });
    afterEach(() => { pool.query = realQuery; clock.now = realNow; });

    test('REGRESSION: 120 authenticated requests, one per simulated second, write the session row at most three times', async () => {
        const { cookie } = await login();
        statements.length = 0;
        for (let i = 0; i < 120; i += 1) { advance(1_000); assert.equal(await ping(cookie), 200); }
        const written = touches().length;
        assert.ok(written >= 1 && written <= 3, `${written} touch writes for 120 requests over two minutes (an unthrottled store sends 120)`);
    });

    test('requests inside the first minute write nothing at all, and the session stays valid', async () => {
        const { cookie } = await login();
        statements.length = 0;
        for (let i = 0; i < 25; i += 1) { advance(1_000); assert.equal(await ping(cookie), 200); }
        assert.equal(touches().length, 0);
    });

    test('stored expiry is padded by one throttle window, for the login save and for a touch', async () => {
        const { cookie } = await login();
        const wanted = Date.now() / 1000 + idleMs / 1000 + touchThrottleMs / 1000;
        const saved = saves().at(-1);
        assert.ok(Math.abs(saved.params[1] - wanted) < 10, `login save expiry ${saved.params[1]} vs ${wanted}`);
        advance(touchThrottleMs + 1);
        statements.length = 0;
        assert.equal(await ping(cookie), 200);
        assert.equal(touches().length, 1);
        assert.ok(Math.abs(touches()[0].params[0] - (Date.now() / 1000 + idleMs / 1000 + touchThrottleMs / 1000)) < 10);
    });

    test('the idle timeout is exactly one hour: allowed at one hour, over at one hour and a millisecond', async () => {
        const { cookie, sid } = await login();
        advance(idleMs);
        assert.equal(await ping(cookie), 200, 'exactly an hour since the last activity');
        advance(idleMs + 1);
        assert.equal(await ping(cookie), 401, 'an hour and a millisecond with no activity');
        assert.equal(await count(`SELECT COUNT(*) FROM session WHERE sid = '${sid}'`), 0, 'the session row was destroyed');
        assert.equal(await ping(cookie), 401);
    });

    test('activity keeps a session alive indefinitely, while a periodic write alone never would', async () => {
        const { cookie } = await login();
        for (let i = 0; i < 8; i += 1) { advance(idleMs - 120_000); assert.equal(await ping(cookie), 200, `request ${i}`); }
        assert.ok(touches().length >= 7, 'a write happens whenever a minute has passed since the last one');
        advance(idleMs + 1);
        assert.equal(await ping(cookie), 401, 'and eight hours of activity did not buy one extra minute of idleness');
    });

    test('after a restart (nothing remembered in memory) the stored expiry still decides, in the database', async () => {
        const { cookie, sid } = await login();
        sessionActivity.forget(sid);
        assert.equal(await ping(cookie), 200, 'a session this process has not seen is trusted while the stored expiry is in the future');
        await pool.query(`UPDATE session SET expire = now() - interval '1 second' WHERE sid = $1`, [sid]);
        assert.equal(await ping(cookie), 401, 'an expired stored row is refused by the store');
    });

    test('logout removes the row and later requests are refused', async () => {
        const { cookie, sid } = await login();
        assert.equal(await ping(cookie), 200);
        assert.equal((await fetch(`${baseUrl}/logout`, { method: 'POST', headers: { cookie } })).status, 204);
        assert.equal(await count(`SELECT COUNT(*) FROM session WHERE sid = '${sid}'`), 0);
        assert.equal(await ping(cookie), 401);
    });

    test('two sessions are throttled independently', async () => {
        const first = await login();
        const second = await login();
        statements.length = 0;
        advance(touchThrottleMs + 1);
        assert.equal(await ping(first.cookie), 200);
        assert.equal(await ping(second.cookie), 200);
        assert.equal(touches().length, 2, 'each session gets its own write');
        assert.equal(await ping(first.cookie), 200);
        assert.equal(touches().length, 2, 'and then each waits its own minute');
        assert.ok((await one('SELECT COUNT(*)::int AS n FROM session')).n === 2);
    });
});
