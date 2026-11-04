import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import express from 'express';
import { actorKey, classifyRequest, createAnomalyTracker, flagRequest } from './requestAnomaly.js';
import { rejectUnsafeInput } from './htmlInjectionMiddleware.js';

const fakeLog = () => {
    const entries = [];
    const push = (level) => (event, fields) => entries.push({ level, event, ...fields });
    return { entries, log: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') } };
};
const summary = (status, route = '/tenants/:tenant_id') => ({ status, method: 'GET', route, path: '/tenants/9' });

test('classification separates invalid, suspicious and unusual requests', () => {
    assert.deepEqual(classifyRequest(200), []);
    assert.deepEqual(classifyRequest(201), []);
    assert.deepEqual(classifyRequest(400), [{ category: 'invalid', reason: 'validation_failed' }]);
    assert.deepEqual(classifyRequest(403), [{ category: 'invalid', reason: 'authorization_denied' }]);
    assert.deepEqual(classifyRequest(404), [{ category: 'invalid', reason: 'not_found' }]);
    assert.deepEqual(classifyRequest(409), [{ category: 'unusual', reason: 'state_conflict' }]);
    assert.deepEqual(classifyRequest(429), [{ category: 'suspicious', reason: 'rate_limited' }]);
    assert.deepEqual(classifyRequest(500), [], 'server faults are not attributed to the caller');
    assert.deepEqual(classifyRequest(400, [{ category: 'suspicious', reason: 'unsafe_input:dangerous_tag' }]),
        [{ category: 'suspicious', reason: 'unsafe_input:dangerous_tag' }, { category: 'invalid', reason: 'validation_failed' }]);
    assert.deepEqual(classifyRequest(200, [{ category: 'unusual', reason: 'duplicate_integration_event' }]),
        [{ category: 'unusual', reason: 'duplicate_integration_event' }]);
});

test('actor keys prefer the account, then the integration, and hash anonymous addresses', () => {
    assert.equal(actorKey({ user: { id: 7 } }), 'user:7');
    assert.equal(actorKey({ integration: { id: 3 } }), 'integration:3');
    const anonymous = actorKey({ ip: '203.0.113.9' });
    assert.match(anonymous, /^ip:[0-9a-f]{16}$/);
    assert.ok(!anonymous.includes('203.0.113.9'));
});

test('one unusual request never escalates; repeated access denials do, once per window', () => {
    let clock = 0;
    const { entries, log } = fakeLog();
    const tracker = createAnomalyTracker({ now: () => clock, log });
    const req = { user: { id: 1 } };
    tracker.observe(req, summary(404));
    assert.equal(entries.filter((entry) => entry.event === 'request_anomaly_threshold').length, 0);
    for (let index = 0; index < 20; index += 1) tracker.observe(req, summary(index % 2 ? 403 : 404));
    const escalations = entries.filter((entry) => entry.event === 'request_anomaly_threshold');
    assert.deepEqual(escalations.map((entry) => entry.counter).sort(), ['access_denied', 'invalid']);
    assert.equal(escalations.find((entry) => entry.counter === 'access_denied').count, 10);
    // A new window starts counting again.
    clock = 5 * 60 * 1000;
    tracker.observe(req, summary(404));
    assert.equal(entries.filter((entry) => entry.event === 'request_anomaly_threshold').length, 2);
});

test('suspicious requests are logged individually and escalate at the lower threshold', () => {
    const { entries, log } = fakeLog();
    const tracker = createAnomalyTracker({ now: () => 0, log });
    for (let index = 0; index < 3; index += 1) {
        const req = { ip: '198.51.100.1' };
        flagRequest(req, 'suspicious', 'unsafe_input:dangerous_tag');
        tracker.observe(req, summary(400, '/inventory/tenants/:tenant_id/items'));
    }
    assert.equal(entries.filter((entry) => entry.event === 'request_suspicious').length, 3);
    assert.equal(entries.filter((entry) => entry.event === 'request_anomaly_threshold' && entry.counter === 'suspicious').length, 1);
});

test('tracked actors are bounded', () => {
    const { log } = fakeLog();
    const tracker = createAnomalyTracker({ now: () => 0, log, policy: { windowMs: 1000, maxTrackedActors: 5, thresholds: { invalid: 99 } } });
    for (let index = 0; index < 50; index += 1) tracker.observe({ user: { id: index } }, summary(400));
    assert.equal(tracker.trackedActors(), 5);
});

let server;
let base;
before(async () => {
    const app = express();
    app.use(express.json());
    app.use(rejectUnsafeInput);
    app.all('/echo', (req, res) => res.status(200).json({ ok: true, flagged: req.anomalySignals ?? null }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });

const post = (body) => fetch(`${base}/echo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('middleware rejects unsafe bodies with both error shapes and the offending field', async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
        const response = await post({ name: 'Widget', notes: [{ text: '<img src=x onerror=alert(1)>' }] });
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.message, 'The request contains content that is not allowed.');
        assert.equal(body.error.code, 'UNSAFE_INPUT');
        assert.equal(body.error.field, 'notes[0].text');
        assert.ok(!JSON.stringify(body).includes('onerror'), 'the payload is not echoed back');
    } finally { console.error = originalError; }
});

test('middleware inspects query strings too', async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
        const response = await fetch(`${base}/echo?search=${encodeURIComponent('<script>x</script>')}`);
        assert.equal(response.status, 400);
        assert.equal((await response.json()).error.field, 'search');
    } finally { console.error = originalError; }
});

test('middleware passes legitimate business data and credentials untouched', async () => {
    const response = await post({ name: 'Tom & Jerry R&D', sku: 'BEAN-42', quantity: 3, note: 'price < 100', password: 'Aa1!<b>xyz' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, flagged: null });
});
