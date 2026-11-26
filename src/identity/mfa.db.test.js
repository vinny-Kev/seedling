import assert from 'node:assert/strict';
import { after, before, beforeEach, describe } from 'node:test';
import bcrypt from 'bcrypt';

// Enforcement is off under NODE_ENV=test for the older suites; this file switches it on before config loads.
process.env.MFA_REQUIRED = 'true';
// Per-test limiter counters live in the database so each test can start from zero.
process.env.RATE_LIMIT_STORE = 'postgres';
const { pool } = await import('../db/pool.js');
const { integrationTest: test, reportBlockedIntegrationCheck } = await import('../integrations/tests/integrationTestReporter.js');
const { count, resetSchema, seedFixtures, testDatabaseSkipReason } = await import('../integrations/tests/support/testDatabase.js');
const { startTestServer, trustedOrigin } = await import('../integrations/tests/support/testServer.js');
const { codeForStep, stepAt } = await import('./totp.js');

const skip = testDatabaseSkipReason || (!trustedOrigin && 'APP_ORIGINS must contain at least one origin for the CSRF origin check.');
if (skip) reportBlockedIntegrationCheck('PostgreSQL MFA tests', 'a local *_test database and APP_ORIGINS', `skipped: ${skip}`);

const password = 'Str0ng!Pass-Phrase';
const email = 'mfa@example.test';
const createAccount = async (address = email) => (await pool.query(
    `INSERT INTO users (username, email, password_hash, full_name, email_verified_at) VALUES ($1, $2, $3, 'Test Person', now()) RETURNING id`,
    [address.split('@')[0], address, await bcrypt.hash(password, 4)])).rows[0].id;

describe('TOTP multi-factor authentication against PostgreSQL', { skip, concurrency: false }, () => {
    let server;
    before(async () => { await resetSchema(); server = await startTestServer({ realSessions: true }); });
    after(async () => { await server.close(); });
    beforeEach(async () => { await seedFixtures(); await pool.query('TRUNCATE rate_limit_hits, session, auth_challenges, user_mfa_factors, user_recovery_codes, trusted_devices CASCADE'); });

    const login = (device) => device('POST', '/auth/login', { body: { email, password } });
    // Enrols the account from a fresh browser; returns { device, secret, recoveryCodes, userId, lastStep }.
    const enrol = async () => {
        const userId = await createAccount();
        const device = server.client();
        assert.equal((await login(device)).status, 200);
        const { body } = await device('POST', '/auth/mfa/enroll');
        const step = stepAt();
        const confirm = await device('POST', '/auth/mfa/confirm', { body: { code: codeForStep(body.secret, step) } });
        assert.equal(confirm.status, 200);
        return { device, secret: body.secret, recoveryCodes: confirm.body.recoveryCodes, userId, lastStep: step };
    };

    test('an account that has not enrolled is blocked from the app until it does, but can reach enrolment', async () => {
        await createAccount();
        const device = server.client();
        const first = await login(device);
        assert.equal(first.status, 200);
        assert.equal(first.body.user.mfaEnrolled, false, 'the login response itself says enrolment is needed');
        const blocked = await device('POST', '/auth/email-change/request', { body: {} });
        assert.equal(blocked.status, 403);
        assert.equal(blocked.body.error.code, 'MFA_ENROLLMENT_REQUIRED');
        const me = await device('GET', '/auth/me');
        assert.equal(me.status, 200);
        assert.equal(me.body.user.mfaEnrolled, false);
        assert.equal((await device('POST', '/auth/mfa/enroll')).status, 200);
    });

    test('an account with a temporary password replaces it first and then enrols: neither step waits for the other', async () => {
        const userId = await createAccount();
        await pool.query('UPDATE users SET must_change_password = true WHERE id = $1', [userId]);
        const device = server.client();
        assert.equal((await login(device)).status, 200);
        const early = await device('POST', '/auth/mfa/enroll');
        assert.deepEqual([early.status, early.body.error.code], [403, 'PASSWORD_CHANGE_REQUIRED']);
        const changed = await device('POST', '/auth/password/change', { body: { currentPassword: password, newPassword: 'N3w!Pass-Phrase9' } });
        assert.equal(changed.status, 200);
        assert.equal((await device('POST', '/auth/mfa/enroll')).status, 200);
    });

    test('enrolment needs a valid code; the secret is encrypted at rest and recovery codes are hashed', async () => {
        await createAccount();
        const device = server.client();
        await login(device);
        const { body } = await device('POST', '/auth/mfa/enroll');
        assert.match(body.otpauthUri, /^otpauth:\/\/totp\//);
        assert.equal((await device('POST', '/auth/mfa/confirm', { body: { code: '000000' } })).status, 400);
        assert.equal(await count('SELECT COUNT(*) FROM user_mfa_factors WHERE confirmed_at IS NOT NULL'), 0);
        const confirm = await device('POST', '/auth/mfa/confirm', { body: { code: codeForStep(body.secret, stepAt()) } });
        assert.equal(confirm.status, 200);
        assert.equal(confirm.body.recoveryCodes.length, 10);
        const stored = (await pool.query('SELECT secret_enc FROM user_mfa_factors')).rows[0].secret_enc;
        assert.ok(!stored.includes(body.secret), 'no plaintext secret in the database');
        const hashes = (await pool.query('SELECT code_hash FROM user_recovery_codes')).rows.map((r) => r.code_hash).join();
        assert.ok(confirm.body.recoveryCodes.every((code) => !hashes.includes(code)), 'no plaintext recovery codes');
        assert.notEqual((await device('POST', '/auth/email-change/request', { body: {} })).status, 403, 'enrolled: no longer blocked');
        assert.equal((await device('POST', '/auth/mfa/enroll')).status, 409);
    });

    test('repeating enrolment (reload, double request) keeps the same secret, so the app entry stays valid', async () => {
        await createAccount();
        const device = server.client();
        await login(device);
        const first = (await device('POST', '/auth/mfa/enroll')).body.secret;
        const again = await Promise.all([device('POST', '/auth/mfa/enroll'), device('POST', '/auth/mfa/enroll')]);
        assert.ok(again.every((r) => r.body.secret === first));
        assert.equal((await device('POST', '/auth/mfa/confirm', { body: { code: codeForStep(first, stepAt()) } })).status, 200);
    });

    test('a new browser needs TOTP; a trusted browser needs only the password', async () => {
        const { device, secret, lastStep } = await enrol();
        const other = server.client();
        const first = await login(other);
        assert.equal(first.status, 202);
        assert.equal(first.body.challenge, 'totp');
        assert.equal((await other('GET', '/auth/me')).status, 401, 'password alone does not authenticate');
        assert.equal((await other('POST', '/auth/login/mfa', { body: { code: '123456' } })).status, 400);
        const done = await other('POST', '/auth/login/mfa', { body: { code: codeForStep(secret, lastStep + 1) } });
        assert.equal(done.status, 200);
        assert.equal((await other('GET', '/auth/me')).status, 200);
        // The same browser is now trusted, as is the one that enrolled.
        for (const browser of [other, device]) {
            await browser('POST', '/auth/logout');
            assert.equal((await login(browser)).status, 200);
        }
    });

    test('a used code cannot be replayed, and only one of two simultaneous submissions wins', async () => {
        const { secret, lastStep } = await enrol();
        const [a, b] = [server.client(), server.client()];
        assert.equal((await login(a)).status, 202);
        assert.equal((await login(b)).status, 202);
        const code = codeForStep(secret, lastStep + 1);
        const results = await Promise.all([a, b].map((d) => d('POST', '/auth/login/mfa', { body: { code } })));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
        const c = server.client();
        await login(c);
        assert.equal((await c('POST', '/auth/login/mfa', { body: { code } })).status, 400, 'same code again is rejected');
    });

    test('five wrong codes lock the factor, even for the right code', async () => {
        const { secret, lastStep } = await enrol();
        const device = server.client();
        await login(device);
        const statuses = [];
        for (let i = 0; i < 5; i += 1) statuses.push((await device('POST', '/auth/login/mfa', { body: { code: '111111' } })).status);
        assert.deepEqual(statuses, [400, 400, 400, 400, 429]);
        const locked = await device('POST', '/auth/login/mfa', { body: { code: codeForStep(secret, lastStep + 1) } });
        assert.equal(locked.status, 429);
        assert.equal(locked.body.error.code, 'MFA_LOCKED');
    });

    test('a recovery code signs in once and then is spent', async () => {
        const { recoveryCodes } = await enrol();
        const first = server.client();
        await login(first);
        assert.equal((await first('POST', '/auth/login/mfa', { body: { code: recoveryCodes[0] } })).status, 200);
        const second = server.client();
        await login(second);
        assert.equal((await second('POST', '/auth/login/mfa', { body: { code: recoveryCodes[0] } })).status, 400);
        assert.equal((await second('POST', '/auth/login/mfa', { body: { code: recoveryCodes[1].toLowerCase() } })).status, 200, 'case-insensitive');
    });

    test('the second step does nothing without a password step first', async () => {
        await enrol();
        const stranger = server.client();
        const response = await stranger('POST', '/auth/login/mfa', { body: { code: '123456' } });
        assert.equal(response.status, 401);
        assert.equal(response.body.error.code, 'MFA_SESSION_EXPIRED');
    });

    test('finishing enrolment ends the other sessions and forgets earlier trusted devices', async () => {
        const userId = await createAccount();
        const mine = server.client();
        await login(mine);
        // An older session and an older trusted device, as left behind by a browser that signed in before MFA.
        await pool.query(`INSERT INTO session (sid, sess, expire) VALUES ('stale-sid', $1, now() + interval '1 hour')`,
            [JSON.stringify({ cookie: { originalMaxAge: 3600000 }, userId: String(userId), authenticatedAt: Date.now() })]);
        await pool.query(`INSERT INTO trusted_devices (user_id, token_hash) VALUES ($1, 'stale-device-hash')`, [userId]);
        assert.equal(await count('SELECT COUNT(*) FROM trusted_devices WHERE user_id = $1', [userId]), 2);
        const { body } = await mine('POST', '/auth/mfa/enroll');
        await mine('POST', '/auth/mfa/confirm', { body: { code: codeForStep(body.secret, stepAt()) } });
        assert.equal(await count(`SELECT COUNT(*) FROM session WHERE sid = 'stale-sid'`), 0, 'other session revoked');
        assert.equal((await mine('GET', '/auth/me')).status, 200, 'the enrolling session survives');
        assert.equal(await count('SELECT COUNT(*) FROM trusted_devices WHERE user_id = $1', [userId]), 1);
        assert.equal(await count(`SELECT COUNT(*) FROM trusted_devices WHERE token_hash = 'stale-device-hash'`), 0);
    });

    test('recovery codes can be regenerated with a fresh authenticator code, and the old ones die', async () => {
        const { device, secret, recoveryCodes, lastStep } = await enrol();
        assert.equal((await device('POST', '/auth/mfa/recovery-codes', { body: { code: recoveryCodes[0] } })).status, 400, 'a recovery code is not enough');
        const fresh = await device('POST', '/auth/mfa/recovery-codes', { body: { code: codeForStep(secret, lastStep + 1) } });
        assert.equal(fresh.status, 200);
        assert.equal(fresh.body.recoveryCodes.length, 10);
        const other = server.client();
        await login(other);
        assert.equal((await other('POST', '/auth/login/mfa', { body: { code: recoveryCodes[1] } })).status, 400);
        assert.equal((await other('POST', '/auth/login/mfa', { body: { code: fresh.body.recoveryCodes[0] } })).status, 200);
    });

    test('audit rows record the events but never a secret, code or recovery code', async () => {
        const { secret, recoveryCodes } = await enrol();
        const other = server.client();
        await login(other);
        await other('POST', '/auth/login/mfa', { body: { code: '111111' } });
        const rows = JSON.stringify((await pool.query('SELECT action, old_data, new_data FROM audit_logs')).rows);
        assert.ok(rows.includes('MFA_ENROLLED') && rows.includes('LOGIN_MFA_FAILED'));
        for (const sensitive of [secret, '111111', ...recoveryCodes]) assert.ok(!rows.includes(sensitive));
    });
    describe('enrolment integrity: a confirmed authenticator is never replaced by another enrolment attempt', () => {
        const factor = async (userId) => (await pool.query('SELECT secret_enc, confirmed_at, created_at FROM user_mfa_factors WHERE user_id = $1', [userId])).rows[0];
        const loginWithCode = async (code) => {
            const other = server.client();
            await login(other);
            return other('POST', '/auth/login/mfa', { body: { code } });
        };

        test('REGRESSION: an enrolment that races a confirmation cannot overwrite the confirmed secret', async () => {
            // The account is unconfirmed when enrolment checks it; a confirmation then commits while the upsert waits on the row.
            const userId = await createAccount();
            const device = server.client();
            await login(device);
            const first = (await device('POST', '/auth/mfa/enroll')).body;
            const before = await factor(userId);
            const holder = await pool.connect();
            let pending;
            try {
                await holder.query('BEGIN');
                await holder.query(`UPDATE user_mfa_factors SET confirmed_at = now(), created_at = now() - interval '2 hours' WHERE user_id = $1`, [userId]);
                pending = device('POST', '/auth/mfa/enroll');
                await new Promise((resolve) => setTimeout(resolve, 300));
                await holder.query('COMMIT');
            } finally { holder.release(); }
            const raced = await pending;
            assert.equal(raced.status, 409, 'the late enrolment is refused');
            assert.equal(raced.body.error.code, 'MFA_ALREADY_ENROLLED');
            const after = await factor(userId);
            assert.equal(after.secret_enc, before.secret_enc, 'the confirmed secret is untouched');
            assert.notEqual(after.confirmed_at, null);
            assert.equal((await loginWithCode(codeForStep(first.secret, stepAt() + 1))).status, 200, 'the original authenticator still works');
        });

        test('a confirmed account cannot restart enrolment even when its row is old, and nothing changes', async () => {
            const { device, userId, secret, lastStep } = await enrol();
            await pool.query(`UPDATE user_mfa_factors SET created_at = now() - interval '3 hours' WHERE user_id = $1`, [userId]);
            const before = await factor(userId);
            const again = await device('POST', '/auth/mfa/enroll');
            assert.equal(again.status, 409);
            assert.equal(again.body.error.code, 'MFA_ALREADY_ENROLLED');
            assert.equal(again.body.secret, undefined, 'no secret is returned');
            assert.deepEqual(await factor(userId), before);
            assert.equal((await loginWithCode(codeForStep(secret, lastStep + 1))).status, 200);
        });

        test('confirming again, with a valid or wrong code, neither re-confirms nor touches recovery codes', async () => {
            const { device, userId, secret, lastStep } = await enrol();
            const codes = async () => JSON.stringify((await pool.query('SELECT code_hash, used_at FROM user_recovery_codes WHERE user_id = $1 ORDER BY id', [userId])).rows);
            const before = await codes();
            for (const code of [codeForStep(secret, lastStep + 1), '000000']) {
                const response = await device('POST', '/auth/mfa/confirm', { body: { code } });
                assert.equal(response.status, 400, 'there is no pending factor to confirm');
                assert.equal(response.body.recoveryCodes, undefined);
            }
            assert.equal(await codes(), before);
            assert.equal((await loginWithCode(codeForStep(secret, lastStep + 1))).status, 200);
        });

        test('a failed confirmation leaves enrolment pending and the same secret usable; a stale pending setup is replaced', async () => {
            const userId = await createAccount();
            const device = server.client();
            await login(device);
            const { secret } = (await device('POST', '/auth/mfa/enroll')).body;
            assert.equal((await device('POST', '/auth/mfa/confirm', { body: { code: '000000' } })).status, 400);
            assert.equal((await factor(userId)).confirmed_at, null, 'still not confirmed');
            assert.equal((await device('POST', '/auth/mfa/enroll')).body.secret, secret, 'a reload keeps the secret in the same authenticator app');

            await pool.query(`UPDATE user_mfa_factors SET created_at = now() - interval '2 hours' WHERE user_id = $1`, [userId]);
            const replaced = (await device('POST', '/auth/mfa/enroll')).body.secret;
            assert.notEqual(replaced, secret, 'an abandoned, unconfirmed setup may be replaced');
            assert.equal((await device('POST', '/auth/mfa/confirm', { body: { code: codeForStep(secret, stepAt()) } })).status, 400, 'the abandoned secret no longer confirms');
            assert.equal((await device('POST', '/auth/mfa/confirm', { body: { code: codeForStep(replaced, stepAt()) } })).status, 200);
        });

        test('many simultaneous enrolments for a new account leave one consistent factor with one secret', async () => {
            const userId = await createAccount();
            const device = server.client();
            await login(device);
            const results = await Promise.all(Array.from({ length: 6 }, () => device('POST', '/auth/mfa/enroll')));
            assert.ok(results.every((result) => result.status === 200));
            assert.equal(new Set(results.map((result) => result.body.secret)).size, 1, 'every caller got the same secret');
            assert.equal(await count(`SELECT COUNT(*) FROM user_mfa_factors WHERE user_id = ${userId}`), 1);
            assert.equal((await device('POST', '/auth/mfa/confirm', { body: { code: codeForStep(results[0].body.secret, stepAt()) } })).status, 200);
        });

        test('simultaneous enrolment and confirmation: the account ends confirmed with the secret that was confirmed', async () => {
            const userId = await createAccount();
            const device = server.client();
            await login(device);
            const { secret } = (await device('POST', '/auth/mfa/enroll')).body;
            const [confirm, enroll] = await Promise.all([
                device('POST', '/auth/mfa/confirm', { body: { code: codeForStep(secret, stepAt()) } }),
                device('POST', '/auth/mfa/enroll'),
            ]);
            assert.equal(confirm.status, 200);
            assert.ok([200, 409].includes(enroll.status));
            if (enroll.status === 200) assert.equal(enroll.body.secret, secret, 'a late enrolment can only see the same pending secret');
            const row = await factor(userId);
            assert.notEqual(row.confirmed_at, null);
            assert.equal((await loginWithCode(codeForStep(secret, stepAt() + 1))).status, 200, 'the confirmed secret is the one in use');
        });
    });
});
