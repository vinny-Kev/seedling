import assert from 'node:assert/strict';
import { after, before, beforeEach, describe } from 'node:test';
import { pool } from '../db/pool.js';
import { integrationTest as test, reportBlockedIntegrationCheck } from '../integrations/tests/integrationTestReporter.js';
import { count, resetSchema, seedFixtures, testDatabaseSkipReason } from '../integrations/tests/support/testDatabase.js';
import { forgotPassword } from './services/credentialService.js';
import { resendVerificationService } from './services/signupUserService.js';

if (testDatabaseSkipReason) {
    reportBlockedIntegrationCheck('PostgreSQL account enumeration tests', 'a local *_test database is configured', `skipped: ${testDatabaseSkipReason}`);
}

// Response time must not reveal which addresses have accounts. The handlers therefore run the same statements for a real
// account, a throttled account and an unknown address; these tests compare what each path sends to the database.
const kind = (sql) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    const verb = text.match(/^(BEGIN|COMMIT|ROLLBACK|SELECT|UPDATE|INSERT INTO|DELETE FROM)\b/i)?.[1].toUpperCase() ?? text.slice(0, 12);
    const table = text.match(/^(?:UPDATE|INSERT INTO|DELETE FROM)\s+(\w+)/i)?.[1] ?? text.match(/\bFROM\s+(\w+)/i)?.[1] ?? '';
    return `${verb} ${table}`.trim();
};

// Runs a handler with every statement it sends recorded; `failOn` makes statements matching it throw.
const run = async (handler, email, { failOn } = {}) => {
    const statements = [];
    const realConnect = pool.connect.bind(pool);
    const restore = [];
    pool.connect = async () => {
        const client = await realConnect();
        const realQuery = client.query.bind(client);
        const originalQuery = client.query;
        restore.push(() => { client.query = originalQuery; }); // pooled clients are reused: never leave a wrapper behind
        client.query = (sql, ...rest) => {
            if (typeof sql === 'string') {
                statements.push(kind(sql));
                if (failOn?.test(sql)) return Promise.reject(Object.assign(new Error('injected database failure'), { code: 'XX000' }));
            }
            return realQuery(sql, ...rest);
        };
        return client;
    };
    const response = { statusCode: null, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    let failure = null;
    try {
        await handler({ body: { email }, ip: '203.0.113.5', requestId: 'enumeration-test', get: () => undefined }, response, (error) => { failure = error; });
    } finally { pool.connect = realConnect; restore.forEach((undo) => undo()); }
    return { statements, response, failure };
};
const forgot = (email, options) => run(forgotPassword, email, options);
const resend = (email, options) => run(resendVerificationService, email, options);

describe('account enumeration: same work for real, throttled and unknown addresses (against PostgreSQL)', { skip: testDatabaseSkipReason, concurrency: false }, () => {
    before(resetSchema);
    after(async () => { await pool.end(); });
    beforeEach(async () => {
        await seedFixtures();
        await pool.query('TRUNCATE auth_challenges');
        await pool.query(`INSERT INTO users (email, username, password_hash, full_name) VALUES ('unverified@example.test', 'unverified', 'x', 'Un Verified')`);
    });

    test('REGRESSION: password reset sends the same statement sequence for a real, throttled and unknown address', async () => {
        const real = await forgot('owner@acme.test');
        const throttled = await forgot('owner@acme.test'); // inside the 60 s cooldown
        const unknown = await forgot('ghost@example.test');
        assert.ok(real.statements.length >= 6, `the real path is not trivially short: ${real.statements.join(' | ')}`);
        assert.deepEqual(throttled.statements, real.statements, 'a throttled real account looks the same to the database');
        assert.deepEqual(unknown.statements, real.statements, 'an unknown address looks the same to the database');
    });

    test('REGRESSION: resending a verification code sends the same statements for real, throttled, unknown and already-verified addresses', async () => {
        const real = await resend('unverified@example.test');
        const throttled = await resend('unverified@example.test');
        const unknown = await resend('ghost@example.test');
        const verified = await resend('owner@acme.test');
        assert.ok(real.statements.length >= 5);
        for (const other of [throttled, unknown, verified]) assert.deepEqual(other.statements, real.statements);
    });

    test('responses stay generic: identical status and body for every kind of address', async () => {
        const bodies = new Set();
        for (const email of ['owner@acme.test', 'owner@acme.test', 'ghost@example.test']) {
            const { response, failure } = await forgot(email);
            assert.equal(failure, null);
            assert.equal(response.statusCode, 202);
            bodies.add(JSON.stringify(response.body));
        }
        for (const email of ['unverified@example.test', 'unverified@example.test', 'ghost@example.test', 'owner@acme.test']) {
            const { response } = await resend(email);
            assert.equal(response.statusCode, 202);
            bodies.add(JSON.stringify(response.body));
        }
        assert.equal(bodies.size, 2, 'one body for resets, one for resends');
    });

    test('only a real, unthrottled account changes anything: the decoy path stores no challenge and no audit row', async () => {
        const challenges = () => count('SELECT COUNT(*) FROM auth_challenges');
        const audits = () => count(`SELECT COUNT(*) FROM audit_logs WHERE action LIKE 'PASSWORD_RESET%' OR action = 'DECOY'`);
        await forgot('ghost@example.test');
        assert.equal(await challenges(), 0);
        assert.equal(await audits(), 0);

        await forgot('owner@acme.test');
        assert.equal(await challenges(), 1);
        assert.equal(await audits(), 1);
        const live = await pool.query(`SELECT public_id, secret_hash FROM auth_challenges WHERE user_id = 1 AND superseded_at IS NULL AND consumed_at IS NULL`);

        await forgot('owner@acme.test'); // throttled: must not supersede, replace or add anything
        await forgot('ghost@example.test');
        assert.equal(await challenges(), 1);
        assert.equal(await audits(), 1);
        const after = await pool.query(`SELECT public_id, secret_hash FROM auth_challenges WHERE user_id = 1 AND superseded_at IS NULL AND consumed_at IS NULL`);
        assert.deepEqual(after.rows, live.rows, 'the earlier reset link is still the live one');
        assert.equal(await count(`SELECT COUNT(*) FROM auth_challenges WHERE superseded_at IS NOT NULL`), 0);
    });

    test('a real database failure is reported (500 path) for every kind of address, never hidden behind the generic answer', async () => {
        for (const email of ['owner@acme.test', 'ghost@example.test']) {
            const { response, failure } = await forgot(email, { failOn: /INSERT INTO auth_challenges/ });
            assert.ok(failure, `forgot ${email}: the error reached the error handler`);
            assert.equal(failure.message, 'injected database failure');
            assert.equal(response.statusCode, null, 'no generic success was sent');
        }
        for (const email of ['unverified@example.test', 'ghost@example.test']) {
            const { response, failure } = await resend(email, { failOn: /INSERT INTO auth_challenges/ });
            assert.ok(failure, `resend ${email}`);
            assert.equal(response.statusCode, null);
        }
        const lookupFailure = await forgot('ghost@example.test', { failOn: /FROM users/ });
        assert.ok(lookupFailure.failure && lookupFailure.response.statusCode === null, 'a failing account lookup is an error too');
        assert.equal(await count('SELECT COUNT(*) FROM auth_challenges'), 0, 'failures leave nothing behind');
    });

    test('the real cooldown and hourly limits still apply to a real account', async () => {
        await forgot('owner@acme.test');
        await pool.query(`UPDATE auth_challenges SET created_at = now() - interval '2 minutes' WHERE user_id = 1`);
        await forgot('owner@acme.test'); // past the cooldown: issues a second code
        assert.equal(await count(`SELECT COUNT(*) FROM auth_challenges WHERE user_id = 1`), 2);
        assert.equal(await count(`SELECT COUNT(*) FROM auth_challenges WHERE user_id = 1 AND superseded_at IS NULL`), 1, 'the first code was superseded');
        for (let i = 0; i < 6; i += 1) {
            await pool.query(`UPDATE auth_challenges SET created_at = now() - interval '2 minutes' WHERE user_id = 1`);
            await forgot('owner@acme.test');
        }
        assert.ok(await count(`SELECT COUNT(*) FROM auth_challenges WHERE user_id = 1`) <= 5, 'at most 5 codes per hour');
    });
});
