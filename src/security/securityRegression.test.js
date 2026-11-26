import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
process.env.DATABASE_URL = '';
process.env.SESSION_SECRET ??= 'x'.repeat(40);

const { redactAuditData, auditLog } = await import('../audit_logs/auditLog.js');
const { verifyOtp } = await import('../identity/challengeService.js');
const { sessionAuthMiddleware } = await import('../middleware/auth/sessionAuthMiddleware.js');
const { isValidNewPassword, isValidEmail } = await import('../identity/identityHelpers.js');

// ---- V11 audit redaction ------------------------------------------------------------------------------
test('audit entries never carry secret-looking values, at any depth', () => {
    const entry = auditLog({ action: 'X', newData: { reason: 'ok', password: 'p', nested: { apiKey: 'k', list: [{ resetToken: 't', branch: 'b' }] }, otp: '123456', code: '999999', passwordHash: 'h' } });
    assert.deepEqual(entry.newData, { reason: 'ok', password: '[REDACTED]', nested: { apiKey: '[REDACTED]', list: [{ resetToken: '[REDACTED]', branch: 'b' }] }, otp: '[REDACTED]', code: '999999', passwordHash: '[REDACTED]' });
    const when = new Date();
    assert.equal(redactAuditData({ retryAt: when }).retryAt, when, 'Dates are kept intact');
    assert.equal(redactAuditData(null), null);
    assert.deepEqual(auditLog({ action: 'X' }).oldData, null);
});

// ---- V4 OTP: no fallback acceptance ---------------------------------------------------------------------
const fakeOtpClient = (secretHashFor) => {
    const state = { attempts: 0, consumed: false };
    return { state, query: async (sql) => {
        if (/FROM auth_challenges/.test(sql)) return { rows: [{ id: 1, public_id: 'pid', email: null, context: {}, secret_hash: secretHashFor(), attempts: state.attempts, max_attempts: 5, expires_at: new Date(Date.now() + 60000) }] };
        if (/SET attempts/.test(sql)) { state.attempts += 1; return { rows: [] }; }
        if (/SET consumed_at/.test(sql)) { state.consumed = true; return { rows: [] }; }
        throw new Error(`unexpected query ${sql}`);
    } };
};
test('malformed or wrong codes are never accepted, even when the real code is 000000', async () => {
    const { createHmac } = await import('node:crypto');
    const { config } = await import('../config.js');
    const hashOf = (code) => createHmac('sha256', config.otpPepper).update(['otp', 'login_step_up', 'pid', code].join('\u0000')).digest('hex');
    for (const bad of [undefined, null, 123456, {}, [], '12345', '1234567', 'abcdef', '000000 ', '0000000', ' 000000', '00000\n', '٠٠٠٠٠٠']) {
        const client = fakeOtpClient(() => hashOf('000000'));
        const result = await verifyOtp(client, { userId: 1, purpose: 'login_step_up', code: bad });
        assert.equal(result.ok, false, `accepted ${JSON.stringify(bad)}`);
        assert.equal(client.state.attempts, 1, 'a malformed code still counts as a failed attempt');
        assert.equal(client.state.consumed, false);
    }
    const right = fakeOtpClient(() => hashOf('000000'));
    assert.equal((await verifyOtp(right, { userId: 1, purpose: 'login_step_up', code: '000000' })).ok, true, 'the genuine code is accepted exactly');
    const locked = fakeOtpClient(() => hashOf('123456'));
    locked.state.attempts = 5;
    assert.deepEqual(await verifyOtp(locked, { userId: 1, purpose: 'login_step_up', code: '123456' }), { ok: false, reason: 'LOCKED' });
    const expired = fakeOtpClient(() => hashOf('123456'));
    const query = expired.query;
    expired.query = async (sql) => { const r = await query(sql); if (/FROM auth_challenges/.test(sql)) r.rows[0].expires_at = new Date(Date.now() - 1); return r; };
    assert.deepEqual(await verifyOtp(expired, { userId: 1, purpose: 'login_step_up', code: '123456' }), { ok: false, reason: 'EXPIRED' });
    for (let i = 0; i < 50; i += 1) assert.match(String(randomInt(0, 1_000_000)).padStart(6, '0'), /^\d{6}$/);
});

// ---- V6 session lifetime -----------------------------------------------------------------------------
const run = async (session) => {
    const res = { code: null, cleared: false, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, clearCookie() { this.cleared = true; } };
    let destroyed = false; let nexted = false;
    await sessionAuthMiddleware({ session: { ...session, destroy: (cb) => { destroyed = true; cb(); } } }, res, () => { nexted = true; });
    return { res, destroyed, nexted };
};
test('sessions with future, missing, non-integer or expired timestamps are destroyed and rejected', async () => {
    const hours = (n) => n * 3600 * 1000;
    for (const authenticatedAt of [Date.now() + hours(24), Date.now() + 1000, undefined, null, '1', 1.5, NaN, Date.now() - hours(6) - 1, Date.now() - hours(24 * 365)]) {
        const { res, destroyed, nexted } = await run({ userId: 1, authenticatedAt });
        assert.equal(res.code, 401, `kept ${String(authenticatedAt)}`);
        assert.equal(destroyed, true);
        assert.equal(res.cleared, true);
        assert.equal(nexted, false);
    }
    assert.equal((await run({})).res.code, 401);
});

// ---- V9 / V21 input policy ----------------------------------------------------------------------------
test('password policy: long passphrases allowed, weak/whitespace/oversized rejected', () => {
    assert.equal(isValidNewPassword('Correct-Horse-Battery-Staple-9'), true);
    for (const bad of ['Sh1!abc', 'alllowercase1!aaaa', 'ALLUPPERCASE1!AAAA', 'NoDigits!!Aaaaaa', 'NoSymbol1Aaaaaaa', 'Has Space1!aaaa', `Aa1!${'a'.repeat(100)}`, `Aa1!${'é'.repeat(40)}`, null, ['Aa1!aaaaaaaa'], {}]) {
        assert.equal(isValidNewPassword(bad), false, String(bad).slice(0, 20));
    }
});
test('emails with whitespace, control characters or header injection are rejected', () => {
    for (const bad of ['a@b.c\r\nBcc: evil@x.y', 'a b@c.de', 'a@@b.cd', '@b.cd', 'a@b', `${'a'.repeat(250)}@b.cd`, '']) assert.equal(isValidEmail(bad), false, bad);
    assert.equal(isValidEmail('person@example.test'), true);
});
