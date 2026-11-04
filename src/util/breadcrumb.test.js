import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { breadcrumb, currentRequest, instrumentDatabaseClient, log, logger, redact, startRequestLifecycle } from './breadcrumb.js';

// Capture log lines instead of printing them.
const lines = [];
const original = { log: console.log, error: console.error };
before(() => {
    console.log = (line) => lines.push(JSON.parse(line));
    console.error = (line) => lines.push(JSON.parse(line));
});
after(() => Object.assign(console, original));
beforeEach(() => { lines.length = 0; });

const finishes = () => lines.filter((line) => line.event === 'request_finish');

const listen = async (configure) => {
    const app = express();
    app.use((req, res, next) => {
        req.requestId = 'req-test';
        startRequestLifecycle(req, res, next, { onFinish: (_req, summary) => observed.push(summary) });
    });
    configure(app);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
};
const observed = [];

test('redact hides sensitive keys at any depth and bounds size', () => {
    const value = redact({ email: 'a@b.co', password: 'x', nested: { apiKey: 'k', credential_hash: 'h', list: [{ token: 't' }] }, code: '123456', long: 'y'.repeat(1000) });
    assert.equal(value.password, '[REDACTED]');
    assert.equal(value.nested.apiKey, '[REDACTED]');
    assert.equal(value.nested.credential_hash, '[REDACTED]');
    assert.equal(value.nested.list[0].token, '[REDACTED]');
    assert.equal(value.code, '[REDACTED]');
    assert.equal(value.email, 'a@b.co');
    assert.ok(value.long.length < 400);
    assert.equal(redact({ a: { b: { c: { d: { e: 1 } } } } }).a.b.c.d, '[TRUNCATED]');
});

test('logger writes one JSON line with level, event and the active requestId', async () => {
    logger.warn('outside_request', { detail: 1 });
    const res = { once: () => {}, statusCode: 200, writableFinished: true };
    await new Promise((resolve) => startRequestLifecycle({ requestId: 'abc', method: 'GET', path: '/x', originalUrl: '/x' }, res, async () => {
        await Promise.resolve();
        await new Promise((done) => setTimeout(done, 1));
        logger.info('inside_request', { password: 'secret' });
        resolve();
    }));
    const outside = lines.find((line) => line.event === 'outside_request');
    const inside = lines.find((line) => line.event === 'inside_request');
    assert.equal(outside.level, 'warn');
    assert.equal(outside.requestId, undefined);
    assert.equal(inside.requestId, 'abc', 'request ID follows async work');
    assert.equal(inside.password, '[REDACTED]');
    assert.ok(Date.parse(inside.time));
});

test('successful request: start, stages and exactly one finish with duration', async () => {
    const { server, base } = await listen((app) => app.get('/ok', log('DEMO', 'VALIDATION COMPLETE'), (req, res) => {
        breadcrumb('SERVICE_START', 'demo');
        res.status(200).json({ ok: true });
    }));
    try {
        observed.length = 0;
        await (await fetch(`${base}/ok?token=secret`)).json();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const [finish] = finishes();
        assert.equal(finishes().length, 1);
        assert.ok(lines.some((line) => line.event === 'request_start' && line.path === '/ok'));
        assert.equal(finish.status, 200);
        assert.equal(finish.outcome, 'succeeded');
        assert.equal(finish.path, '/ok', 'query strings are never logged');
        assert.equal(finish.route, '/ok');
        assert.deepEqual(finish.stages, ['DEMO: VALIDATION COMPLETE', 'SERVICE_START: demo']);
        assert.equal(typeof finish.durationMs, 'number');
        assert.equal(finish.requestId, 'req-test');
        assert.equal(observed.length, 1, 'onFinish observers run once');
    } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('failed and rejected requests still log exactly one finish at the right level', async () => {
    const { server, base } = await listen((app) => {
        app.get('/boom', () => { throw new Error('kaboom'); });
        app.get('/bad', (req, res) => res.status(400).json({ message: 'no' }));
        app.use((error, req, res, _next) => res.status(500).json({ error: 'x' }));
    });
    try {
        await fetch(`${base}/boom`);
        await fetch(`${base}/bad`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const [boom, bad] = finishes();
        assert.equal(finishes().length, 2);
        assert.deepEqual([boom.status, boom.outcome, boom.level], [500, 'failed', 'error']);
        assert.deepEqual([bad.status, bad.outcome, bad.level], [400, 'rejected', 'warn']);
        assert.ok(!JSON.stringify(lines).includes('kaboom'), 'error messages are not logged by the lifecycle');
    } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('client disconnect before the response is logged once as aborted', async () => {
    let release;
    const { server, base } = await listen((app) => app.get('/slow', (req, res) => { release = () => res.end(); }));
    try {
        const controller = new AbortController();
        const pending = fetch(`${base}/slow`, { signal: controller.signal }).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 50));
        controller.abort();
        await pending;
        await new Promise((resolve) => setTimeout(resolve, 50));
        release?.();
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(finishes().length, 1);
        assert.equal(finishes()[0].outcome, 'aborted');
    } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('database instrumentation counts queries and failures only inside a request', async () => {
    const client = instrumentDatabaseClient({
        query(sql, values, callback) {
            if (typeof callback === 'function') {
                setTimeout(() => callback(sql === 'FAIL' ? new Error('boom') : null, { rows: [] }), 2);
                return undefined;
            }
            return new Promise((resolve, reject) => setTimeout(() => (sql === 'FAIL' ? reject(new Error('boom')) : resolve({ rows: [] })), 2));
        },
    });
    await client.query('SELECT 1'); // no request context: not counted, no error
    const res = { once: () => {}, statusCode: 200 };
    let context;
    await new Promise((resolve) => startRequestLifecycle({ requestId: 'db', method: 'GET', path: '/', originalUrl: '/' }, res, async () => {
        context = currentRequest();
        await client.query('SELECT 1');
        await client.query('SELECT 2');
        await client.query('FAIL').catch(() => {});
        // Callback style, as pg's Pool.query uses internally.
        await new Promise((done) => client.query('SELECT 3', [], () => done()));
        await new Promise((done) => client.query('FAIL', [], () => done()));
        resolve();
    }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(context.db.queries, 5);
    assert.equal(context.db.failed, 2);
    assert.ok(context.db.ms >= 8, `callback and promise queries are both timed (${context.db.ms} ms)`);
});
