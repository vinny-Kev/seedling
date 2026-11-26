import assert from 'node:assert/strict';
import { after, before, beforeEach, describe } from 'node:test';
import { pool } from '../db/pool.js';
import { integrationTest as test, reportBlockedIntegrationCheck } from '../integrations/tests/integrationTestReporter.js';
import { count, resetSchema, seedFixtures, testDatabaseSkipReason } from '../integrations/tests/support/testDatabase.js';
import { runIdentityRetention, startIdentityRetentionWorker } from './identityRetentionService.js';

if (testDatabaseSkipReason) {
    reportBlockedIntegrationCheck('PostgreSQL one-time-code retention tests', 'a local *_test database is configured',
        `skipped: ${testDatabaseSkipReason}`);
}

// One row per interesting state (the live-challenge unique index allows one open code per user and purpose). `expires` is relative to now; created_at is set an hour earlier like a real code.
let serial = 0;
const challenge = async (name, { expires, consumed = false, superseded = false, userId = 1, purpose = 'verify_email' }) => {
    serial += 1;
    await pool.query(
        `INSERT INTO auth_challenges (user_id, purpose, kind, email, secret_hash, expires_at, created_at, consumed_at, superseded_at, context)
         VALUES ($1, $2, 'otp', $3::text, $4, now() + $5::interval, now() + $5::interval - interval '10 minutes',
                 CASE WHEN $6::boolean THEN now() + $5::interval - interval '5 minutes' END,
                 CASE WHEN $7::boolean THEN now() + $5::interval - interval '5 minutes' END, jsonb_build_object('name', $3::text))`,
        [userId, purpose, name, String(serial).padStart(64, '0'), expires, consumed, superseded]);
};
const names = async () => (await pool.query(`SELECT context->>'name' AS name FROM auth_challenges ORDER BY id`)).rows.map((row) => row.name);

describe('one-time-code retention against PostgreSQL', { skip: testDatabaseSkipReason, concurrency: false }, () => {
    before(resetSchema);
    after(async () => { await pool.end(); });
    beforeEach(async () => { await seedFixtures(); await pool.query('TRUNCATE auth_challenges'); });

    const seedMix = async () => {
        await challenge('lapsed-8-days', { expires: '-8 days' });
        await challenge('used-9-days', { expires: '-9 days', consumed: true, purpose: 'password_reset' });
        await challenge('superseded-30-days', { expires: '-30 days', superseded: true, purpose: 'login_step_up' });
        await challenge('other-user-8-days', { expires: '-8 days', userId: 2 });
        await challenge('lapsed-6-days', { expires: '-6 days', userId: 3 });
        await challenge('lapsed-1-hour', { expires: '-1 hour', purpose: 'email_change' });
        await challenge('live', { expires: '10 minutes', purpose: 'sensitive_action' });
        await challenge('used-recently', { expires: '5 minutes', consumed: true });
    };

    test('REGRESSION: finished codes older than a week are deleted; recent, live and used-today codes are kept', async () => {
        await seedMix();
        const deleted = await runIdentityRetention();
        assert.equal(deleted, 4);
        assert.deepEqual(await names(), ['lapsed-6-days', 'lapsed-1-hour', 'live', 'used-recently']);
        assert.equal(await runIdentityRetention(), 0, 'running again deletes nothing more');
    });

    test('deletion is batched: a small batch removes only that many rows per call', async () => {
        await seedMix();
        assert.equal(await runIdentityRetention({ batchSize: 3 }), 3);
        assert.equal(await count(`SELECT COUNT(*) FROM auth_challenges WHERE expires_at < now() - interval '7 days'`), 1);
        assert.equal(await runIdentityRetention({ batchSize: 3 }), 1);
        assert.equal(await count('SELECT COUNT(*) FROM auth_challenges'), 4);
    });

    test('the worker cleans on start, keeps draining full batches, and stops cleanly', async () => {
        for (let i = 0; i < 7; i += 1) await challenge(`old-${i}`, { expires: `-${8 + i} days`, consumed: true });
        await challenge('live', { expires: '10 minutes' });
        const stop = startIdentityRetentionWorker({ intervalMs: 3_600_000, batchSize: 2 });
        try {
            for (let attempt = 0; attempt < 100 && (await count('SELECT COUNT(*) FROM auth_challenges')) > 1; attempt += 1) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            assert.deepEqual(await names(), ['live'], 'four batches of two drained seven old rows');
        } finally { stop(); }
    });

    test('active one-time codes still verify after a cleanup run (no live row is ever touched)', async () => {
        await seedMix();
        await runIdentityRetention();
        const live = await pool.query(`SELECT 1 FROM auth_challenges WHERE context->>'name' = 'live' AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > now()`);
        assert.equal(live.rowCount, 1);
    });
});
