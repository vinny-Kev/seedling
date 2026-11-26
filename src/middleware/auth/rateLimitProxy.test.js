// Per-IP limiters must see the real client address behind the trusted proxy, not the proxy's address.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';

process.env.DATABASE_URL = '';
process.env.SESSION_SECRET ||= 'test-session-secret-0123456789abcdefghij';
process.env.DB_HOST ||= 'localhost';
process.env.DB_NAME ||= 'bean_test';
process.env.DB_USER ||= 'test';
process.env.DB_PASSWORD ||= 'test';
process.env.MAIL_TRANSPORT = 'capture';
process.env.APP_ORIGINS = 'http://localhost:5173';
delete process.env.RATE_LIMIT_STORE;

const { loginLimiter } = await import('./rateLimitMiddleware.js');

// Each case gets a fresh limiter-backed app; every request is a failed sign-in (the limiter counts failures only).
const failedLogins = async (trustProxy, forwardedFor) => {
    const app = express();
    app.set('trust proxy', trustProxy);
    app.post('/login', loginLimiter, (_req, res) => res.status(401).end());
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const statuses = [];
        for (const address of forwardedFor) {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/login`, { method: 'POST', headers: { 'X-Forwarded-For': address } });
            statuses.push(response.status);
        }
        return statuses;
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
};

const LIMIT = 20; // failed sign-ins per address in a window (see loginLimiter)

test('behind one trusted proxy each client address gets its own login budget', async () => {
    // LIMIT failures from A exhaust A's budget; B, a different real client, is unaffected.
    const statuses = await failedLogins(1, [...Array(LIMIT + 1).fill('198.51.100.1'), '198.51.100.2']);
    assert.deepEqual(statuses, [...Array(LIMIT).fill(401), 429, 401]);
});

test('with TRUST_PROXY=0 behind a proxy every client shares one bucket (the misconfiguration production now refuses)', async () => {
    const statuses = await failedLogins(0, Array.from({ length: LIMIT + 1 }, (_, index) => `198.51.100.${index + 1}`));
    assert.deepEqual(statuses, [...Array(LIMIT).fill(401), 429]);
});
