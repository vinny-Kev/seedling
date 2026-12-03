// Identity building blocks that need no database: permission mapping, validators, mail templates and
// transport, challenge hashing and configuration validation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { devNull } from 'node:os';
import { test } from 'node:test';

process.env.DATABASE_URL = '';
process.env.SESSION_SECRET ||= 'test-session-secret-0123456789abcdefghij';
process.env.DB_HOST ||= 'localhost';
process.env.DB_NAME ||= 'bean_test';
process.env.DB_USER ||= 'test';
process.env.DB_PASSWORD ||= 'test';
process.env.MAIL_TRANSPORT = 'capture';
process.env.APP_ORIGINS = 'http://localhost:5173';

const { tenantRoleHasPermission, TENANT_ROLE_PERMISSIONS } = await import('../tenants/tenantPermissions.js');
const helpers = await import('./identityHelpers.js');
const { templates, appLink } = await import('../mail/templates.js');
const { sendMail, capturedMessages, clearCapturedMessages } = await import('../mail/mailer.js');
const challenges = await import('./challengeService.js');
const { hashRequest, readIdempotencyKey } = await import('./idempotency.js');

test('tenant roles map to a fixed, ordered permission set', () => {
    // R-002 (deliberate expectation change): a plain member holds no inventory permission through membership.
    assert.equal(tenantRoleHasPermission('member', 'INVENTORY_READ'), false);
    assert.equal(tenantRoleHasPermission('member', 'BRANCH_READ'), true);
    assert.equal(tenantRoleHasPermission('admin', 'INVENTORY_READ'), true);
    assert.equal(tenantRoleHasPermission('owner', 'INVENTORY_READ'), true);
    for (const permission of ['INVENTORY_CREATE', 'INVENTORY_UPDATE', 'INTEGRATIONS_READ', 'INTEGRATIONS_MANAGE', 'AUDIT_READ',
        'AUTOMATIONS_READ', 'AUTOMATIONS_MANAGE']) {
        assert.equal(tenantRoleHasPermission('member', permission), false, `member must not have ${permission}`);
        assert.equal(tenantRoleHasPermission('admin', permission), true);
        assert.equal(tenantRoleHasPermission('owner', permission), true);
    }
    assert.equal(tenantRoleHasPermission(null, 'INVENTORY_READ'), false, 'no membership, no access');
    assert.equal(tenantRoleHasPermission('superuser', 'INVENTORY_READ'), false);
    assert.equal(tenantRoleHasPermission('admin', 'PLATFORM_AUDIT_READ'), false, 'platform permissions are never derived from membership');
    assert.ok(TENANT_ROLE_PERMISSIONS.member.every((p) => TENANT_ROLE_PERMISSIONS.admin.includes(p)));
    assert.throws(() => { TENANT_ROLE_PERMISSIONS.member.push('X'); }, TypeError, 'the table is frozen');
});

test('full name, email and password validators', () => {
    for (const ok of ['Ada Lovelace', 'José de la Cruz', "Mary-Jane O'Neil", 'Li Wei', '张伟', 'R2 D2', 'Ada2']) {
        assert.equal(helpers.isValidFullName(helpers.normalizeFullName(`  ${ok}  `)), true, ok);
    }
    for (const bad of ['', 'A', 'x'.repeat(101), '12345', '2Ada', 'Ada <b>', 'Ada;DROP', '- Ada']) {
        assert.equal(helpers.isValidFullName(helpers.normalizeFullName(bad)), false, bad);
    }
    assert.equal(helpers.normalizeFullName('  Ada    Lovelace '), 'Ada Lovelace');
    assert.equal(helpers.normalizeEmail('  Ada@Example.COM '), 'ada@example.com');
    assert.equal(helpers.isValidEmail('a@b.co'), true);
    assert.equal(helpers.isValidEmail('no-at-sign'), false);
    assert.equal(helpers.isValidNewPassword('Str0ng!Pass'), true);
    for (const bad of ['short1!', 'alllowercase1!', 'NoDigits!!', 'No Space1!a', 'A1!a'.repeat(17), undefined, 12345678]) {
        assert.equal(helpers.isValidNewPassword(bad), false, String(bad));
    }
    assert.equal(helpers.maskEmail('sam@example.com'), 's***@example.com');
});

test('email links are built from the trusted origin and keep secrets in the fragment', () => {
    const link = appLink('/reset-password', 'token=abc');
    assert.equal(link, 'http://localhost:5173/reset-password#token=abc');
    assert.equal(link.includes('?'), false);
    const reset = templates.passwordReset({ url: link, minutes: 60 });
    assert.match(reset.text, /#token=abc/);
    assert.match(reset.html, /href="http:\/\/localhost:5173\/reset-password#token=abc"/);
});

test('mail templates escape user-controlled text and never put codes in subjects', () => {
    const invitation = templates.invitation({ organization: '<script>alert(1)</script>', inviter: 'Eve "the" <b>Admin</b>', role: 'member', url: 'http://localhost:5173/x#token=t', days: 7 });
    assert.equal(invitation.html.includes('<script>'), false);
    assert.equal(invitation.html.includes('<b>'), false);
    assert.match(invitation.html, /&lt;script&gt;/);
    const code = templates.verifyEmail({ code: '482913', minutes: 10 });
    assert.equal(code.subject.includes('482913'), false);
    assert.match(code.text, /482913/);
});

test('the capture transport keeps messages in memory and strips header injection', async () => {
    clearCapturedMessages();
    const sent = await sendMail({ to: 'Victim@Example.test\r\nBcc: attacker@example.test', subject: 'Hi\r\nBcc: x@y.z', text: 't', html: '<p>t</p>', template: 'test' });
    assert.equal(sent, true);
    const [message] = capturedMessages();
    assert.equal(/[\r\n]/.test(message.to + message.subject), false);
    assert.equal(message.template, 'test');
    clearCapturedMessages();
});

test('one-time codes and tokens are random, hashed with a purpose binding, and never equal their hash', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => challenges.newToken()));
    assert.equal(tokens.size, 50);
    assert.ok([...tokens].every((token) => token.length >= 43));
    const token = [...tokens][0];
    assert.equal(challenges.hashToken('password_reset', token), challenges.hashToken('password_reset', token));
    assert.notEqual(challenges.hashToken('password_reset', token), challenges.hashToken('invitation', token), 'the purpose is part of the hash');
    assert.notEqual(challenges.hashToken('password_reset', token), token);
    assert.match(challenges.hashToken('password_reset', token), /^[0-9a-f]{64}$/);
    assert.notEqual(challenges.hashIp('1.2.3.4'), '1.2.3.4');
    assert.equal(challenges.policy.maxAttempts, 5);
    assert.equal(challenges.policy.cooldownSeconds, 60);
});

test('a challenge row stores a hash and the issue/verify queries use the documented binding', async () => {
    const calls = [];
    const row = { stored: null };
    const client = {
        query: async (sql, params = []) => {
            calls.push({ sql, params });
            if (sql.includes('INSERT INTO auth_challenges')) {
                row.stored = { publicId: params[0], purpose: params[2], hash: params[6], expires: params[8] };
                return { rows: [{ expires_at: new Date(Date.now() + 600_000) }] };
            }
            return { rows: [], rowCount: 0 };
        },
    };
    const issued = await challenges.issueChallenge(client, { userId: 9, purpose: 'verify_email', email: 'a@b.co' });
    assert.match(issued.secret, /^\d{6}$/);
    assert.notEqual(row.stored.hash, issued.secret);
    assert.equal(row.stored.purpose, 'verify_email');
    assert.equal(row.stored.expires, '10');
    assert.ok(calls[0].sql.includes('superseded_at = now()'), 'the previous live challenge is superseded first');
    const missing = await challenges.verifyOtp(client, { userId: 9, purpose: 'verify_email', code: issued.secret });
    assert.deepEqual(missing, { ok: false, reason: 'INVALID' }, 'no live challenge gives the same generic answer');
});

test('idempotency keys are validated and request hashes are stable', () => {
    const request = (value) => ({ get: () => value });
    assert.equal(readIdempotencyKey(request('form-key-0001')), 'form-key-0001');
    for (const bad of [undefined, '', 'short', 'x'.repeat(101), 'has space in it', 'bad/char/here']) assert.equal(readIdempotencyKey(request(bad)), null, String(bad));
    assert.equal(hashRequest({ a: 1 }), hashRequest({ a: 1 }));
    assert.notEqual(hashRequest({ a: 1 }), hashRequest({ a: 2 }));
});

test('configuration fails fast with actionable messages', () => {
    const run = (env) => {
        try {
            execFileSync(process.execPath, ['--input-type=module', '-e', "import('./src/config.js').then(()=>console.log('OK'))"], {
                cwd: new URL('../..', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
                env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: devNull, SESSION_SECRET: process.env.SESSION_SECRET, DB_HOST: 'localhost', DB_NAME: 'x', DB_USER: 'x', DB_PASSWORD: 'x', APP_ORIGINS: 'http://localhost:5173', ...env },
            });
            return 'OK';
        } catch (error) {
            return String(error.stderr);
        }
    };
    assert.equal(run({ MAIL_TRANSPORT: 'capture' }), 'OK');
    assert.match(run({ MAIL_TRANSPORT: 'smtp', MAIL_FROM_ADDRESS: 'no-reply@example.com' }), /SMTP_HOST/);
    assert.match(run({ MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example.com' }), /MAIL_FROM_ADDRESS/);
    assert.match(run({ MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example.com', MAIL_FROM_ADDRESS: 'no-reply@example.com', SMTP_USER: 'u' }), /SMTP_USER and SMTP_PASSWORD/);
    assert.match(run({ MAIL_TRANSPORT: 'carrier-pigeon' }), /MAIL_TRANSPORT must be/);
    assert.match(run({ NODE_ENV: 'production', MAIL_TRANSPORT: 'outbox' }), /MAIL_TRANSPORT must be smtp in production/);
    assert.match(run({ MAIL_TRANSPORT: 'capture', APP_BASE_URL: 'https://evil.example' }), /APP_BASE_URL must be one of the APP_ORIGINS/);
    assert.match(run({ MAIL_TRANSPORT: 'capture', LOGIN_STEP_UP: 'sometimes' }), /LOGIN_STEP_UP/);
    assert.match(run({ MAIL_TRANSPORT: 'capture', OTP_PEPPER: 'short' }), /OTP_PEPPER/);
});

test('generated OTPs are six random digits from a CSPRNG, hashed at rest, and verify only with the exact code', async () => {
    const stored = [];
    const issue = async () => {
        let insert;
        const client = { query: async (sql, params = []) => {
            if (sql.includes('INSERT INTO auth_challenges')) {
                insert = params;
                return { rows: [{ expires_at: new Date(Date.now() + 600_000) }] };
            }
            return { rows: [], rowCount: 0 };
        } };
        const issued = await challenges.issueChallenge(client, { userId: 9, purpose: 'login_step_up', email: 'a@b.co' });
        stored.push({ issued, insert });
        return issued;
    };
    for (let i = 0; i < 300; i += 1) await issue();
    const codes = stored.map(({ issued }) => issued.secret);
    assert.ok(codes.every((code) => /^\d{6}$/.test(code)));
    assert.ok(new Set(codes).size > 250, 'codes are not constant or predictable');
    for (let digit = 0; digit < 10; digit += 1) assert.ok(codes.join('').includes(String(digit)), 'every digit occurs');

    // Verification path is unchanged: HMAC bound to purpose and challenge id, constant for the right code only.
    const { issued, insert } = stored[0];
    const [publicId, , purpose, , , , secretHash] = insert;
    const verify = (code, row = {}) => challenges.verifyOtp({
        query: async (sql) => (sql.includes('FROM auth_challenges')
            ? { rows: [{ id: 1, public_id: publicId, email: 'a@b.co', context: {}, secret_hash: secretHash, attempts: 0, max_attempts: 5,
                expires_at: new Date(Date.now() + 60_000), ...row }] }
            : { rows: [], rowCount: 1 }),
    }, { userId: 9, purpose, code });
    assert.equal((await verify(issued.secret)).ok, true);
    const wrong = issued.secret === '000000' ? '000001' : '000000';
    assert.deepEqual(await verify(wrong), { ok: false, reason: 'INVALID' });
    if (issued.secret !== '123123') assert.equal((await verify('123123')).ok, false, 'no universal code is accepted');
    assert.deepEqual(await verify(issued.secret, { expires_at: new Date(Date.now() - 1000) }), { ok: false, reason: 'EXPIRED' });
    assert.deepEqual(await verify(issued.secret, { attempts: 5 }), { ok: false, reason: 'LOCKED' });
});

test('TRUST_PROXY is required in production and strictly validated', () => {
    const run = (env) => {
        try {
            return execFileSync(process.execPath, ['--input-type=module', '-e', "const { config } = await import('./src/config.js'); console.log('OK ' + config.trustProxyHops)"], {
                cwd: new URL('../..', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
                env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: devNull, SESSION_SECRET: process.env.SESSION_SECRET, DB_HOST: 'localhost', DB_NAME: 'x', DB_USER: 'x', DB_PASSWORD: 'x',
                    APP_ORIGINS: 'http://localhost:5173', MAIL_TRANSPORT: 'capture', ...env },
            }).trim();
        } catch (error) {
            return String(error.stderr);
        }
    };
    const production = { NODE_ENV: 'production', MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example.com', MAIL_FROM_ADDRESS: 'no-reply@example.com',
        MFA_ENCRYPTION_KEY: 'a'.repeat(64), APP_ORIGINS: 'https://app.example.com', APP_BASE_URL: 'https://app.example.com' };
    // Production refuses to start without an explicit value (unset, empty and blank all count as unset).
    for (const value of [undefined, '', '   ']) {
        assert.match(run({ ...production, ...(value !== undefined && { TRUST_PROXY: value }) }), /TRUST_PROXY is required in production/, JSON.stringify(value));
    }
    // Legitimate deployments keep working, including an explicit 0 for direct connections.
    assert.equal(run({ ...production, TRUST_PROXY: '1' }), 'OK 1');
    assert.equal(run({ ...production, TRUST_PROXY: '0' }), 'OK 0');
    assert.equal(run({ ...production, TRUST_PROXY: ' 2 ' }), 'OK 2');
    assert.equal(run({ ...production, TRUST_PROXY: '5' }), 'OK 5');
    // Anything that is not a small hop count is rejected, in every environment.
    for (const value of ['true', 'false', 'loopback', '1,2', '1.5', '-1', '0x1', '1e0', '6', '99']) {
        assert.match(run({ ...production, TRUST_PROXY: value }), /TRUST_PROXY must be an integer between 0 and 5|between 0 and 5/, `production ${value}`);
        assert.match(run({ TRUST_PROXY: value }), /TRUST_PROXY/, `development ${value}`);
    }
    // Local development is unchanged: unset means no proxy.
    assert.equal(run({}), 'OK 0');
    assert.equal(run({ TRUST_PROXY: '1' }), 'OK 1');
});

test('server start and shutdown run the one-time-code cleanup worker (otherwise nothing ever deletes old codes)', async () => {
    const { readFile } = await import('node:fs/promises');
    const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
    assert.match(server, /import \{ startIdentityRetentionWorker \} from '\.\/identity\/identityRetentionService\.js'/);
    assert.match(server, /stopIdentityRetentionWorker = startIdentityRetentionWorker\(\)/);
    assert.match(server, /stopIdentityRetentionWorker\?\.\(\)/);
});

test('auditBestEffort confines a failed audit insert to a savepoint so the caller can still commit', async () => {
    const statements = [];
    const failingClient = {
        query: async (sql) => {
            statements.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
            if (sql.includes('INSERT INTO audit_logs')) throw new Error('audit table unavailable');
            return { rows: [], rowCount: 0 };
        },
    };
    const originalError = console.error;
    console.error = () => {};
    try {
        await helpers.auditBestEffort(failingClient, { userId: 1, action: 'EMAIL_VERIFY_FAILED' }, 'req-1');
    } finally { console.error = originalError; }
    assert.deepEqual(statements, ['SAVEPOINT audit_best_effort', 'INSERT INTO audit_logs', 'ROLLBACK TO SAVEPOINT']);

    statements.length = 0;
    const workingClient = { query: async (sql) => { statements.push(sql.trim().split(/\s+/).slice(0, 3).join(' ')); return { rows: [], rowCount: 1 }; } };
    await helpers.auditBestEffort(workingClient, { userId: 1, action: 'EMAIL_VERIFY_FAILED' }, 'req-1');
    assert.deepEqual(statements, ['SAVEPOINT audit_best_effort', 'INSERT INTO audit_logs', 'RELEASE SAVEPOINT audit_best_effort']);
});
