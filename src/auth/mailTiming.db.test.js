import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, beforeEach, describe } from 'node:test';

// A fake SMTP server that accepts connections and never greets: the real mailer (nodemailer) then waits out its
// 10 s greeting timeout. Public endpoints must not wait for it, because whether a message is sent depends on whether
// the address has an account, so waiting would reveal accounts by response time.
const sockets = new Set();
let connections = 0;
const smtp = net.createServer((socket) => { connections += 1; sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); });
await new Promise((resolve) => smtp.listen(0, '127.0.0.1', resolve));
// Never keeps the process alive: when the database tests are skipped this file must still exit.
smtp.unref();

process.env.MAIL_TRANSPORT = 'smtp';
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = String(smtp.address().port);
process.env.SMTP_SECURE = 'false';
process.env.MAIL_FROM_ADDRESS = 'no-reply@example.test';
delete process.env.SMTP_USER;
delete process.env.SMTP_PASSWORD;

const { pool } = await import('../db/pool.js');
const { integrationTest: test, reportBlockedIntegrationCheck } = await import('../integrations/tests/integrationTestReporter.js');
const { resetSchema, seedFixtures, testDatabaseSkipReason } = await import('../integrations/tests/support/testDatabase.js');
const { startTestServer } = await import('../integrations/tests/support/testServer.js');

if (testDatabaseSkipReason) reportBlockedIntegrationCheck('PostgreSQL mail timing tests', 'a local *_test database is configured', `skipped: ${testDatabaseSkipReason}`);

const SLOW_MAIL_MS = 10_000; // nodemailer greetingTimeout in src/mail/mailer.js
const FAST_ENOUGH_MS = 3_000;

describe('public endpoints do not wait for SMTP (against PostgreSQL)', { skip: testDatabaseSkipReason, concurrency: false }, () => {
    let server;
    before(async () => { await resetSchema(); server = await startTestServer(); });
    after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => smtp.close(resolve));
        await server?.close();
        await pool.end();
    });
    beforeEach(async () => {
        await seedFixtures();
        await pool.query(`TRUNCATE auth_challenges`);
        await pool.query(`INSERT INTO users (email, username, password_hash, full_name) VALUES ('unverified@example.test', 'unverified', 'x', 'Un Verified')`);
    });

    const timed = async (path, email) => {
        const started = Date.now();
        const response = await server.client()('POST', path, { body: { email } });
        return { response, ms: Date.now() - started };
    };
    const connectionsAfter = async (before) => {
        for (let attempt = 0; attempt < 50 && connections === before; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
        return connections - before;
    };

    test('REGRESSION: password reset answers at once for a real account while the mail server stalls, and the mail is still attempted', async () => {
        const start = connections;
        const known = await timed('/auth/password/forgot', 'owner@acme.test');
        assert.equal(known.response.status, 202);
        assert.ok(known.ms < FAST_ENOUGH_MS, `answered in ${known.ms} ms; the mail server stalls for ${SLOW_MAIL_MS} ms`);
        assert.ok(await connectionsAfter(start) >= 1, 'the message is still handed to the mail transport');
        assert.equal(await pool.query(`SELECT 1 FROM auth_challenges WHERE purpose='password_reset'`).then((r) => r.rowCount), 1);
    });

    test('an unknown address gets the same answer, with no mail attempt and no stored challenge', async () => {
        const start = connections;
        const unknown = await timed('/auth/password/forgot', 'ghost@example.test');
        assert.equal(unknown.response.status, 202);
        assert.ok(unknown.ms < FAST_ENOUGH_MS);
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(connections, start, 'nothing was sent for an address without an account');
        assert.equal(await pool.query(`SELECT 1 FROM auth_challenges`).then((r) => r.rowCount), 0);
    });

    test('resending a verification code answers at once while the mail server stalls', async () => {
        const start = connections;
        const resend = await timed('/auth/verify-email/resend', 'unverified@example.test');
        assert.equal(resend.response.status, 202);
        assert.ok(resend.ms < FAST_ENOUGH_MS, `answered in ${resend.ms} ms`);
        assert.ok(await connectionsAfter(start) >= 1);
    });

    test('signing up answers at once for a new address and for one that already has an account', async () => {
        const fresh = await server.client()('POST', '/auth/signup', { body: { fullName: 'New Person', username: 'newperson', email: 'new@example.test', password: 'Str0ng!Pass-Phrase' } });
        assert.equal(fresh.status, 202);
        const startedExisting = Date.now();
        const existing = await server.client()('POST', '/auth/signup', { body: { fullName: 'Again Person', username: 'againperson', email: 'owner@acme.test', password: 'Str0ng!Pass-Phrase' } });
        assert.equal(existing.status, 202);
        assert.ok(Date.now() - startedExisting < FAST_ENOUGH_MS);
    });
});
