import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { clock, createSessionActivity, sessionPolicy, throttleSessionTouch } from './sessionActivity.js';

const { idleMs, touchThrottleMs } = sessionPolicy;
let now;
const realNow = clock.now;
beforeEach(() => { now = 1_000_000_000_000; clock.now = () => now; });
afterEach(() => { clock.now = realNow; });

// A store that records what would reach the database. `expiry` is the stored expiry in ms.
const fakeStore = () => {
    const store = { writes: [], expiry: new Map(), destroyed: [],
        set(sid, sess, cb) { this.writes.push({ kind: 'set', sid }); this.expiry.set(sid, new Date(sess.cookie.expires).getTime()); cb?.(null); },
        touch(sid, sess, cb) { this.writes.push({ kind: 'touch', sid }); this.expiry.set(sid, new Date(sess.cookie.expires).getTime()); cb?.(null); },
        destroy(sid, cb) { this.destroyed.push(sid); this.expiry.delete(sid); cb?.(null); } };
    return throttleSessionTouch(store);
};
// What express-session hands the store at the end of a response: a session whose cookie expires one idle period from now.
const sessionNow = () => ({ cookie: { expires: new Date(now + idleMs) }, userId: 7 });
const touch = (store, sid) => new Promise((resolve) => store.touch(sid, sessionNow(), resolve));

test('the policy is the documented one: one hour idle, at most one write a minute', () => {
    assert.equal(idleMs, 3_600_000);
    assert.equal(touchThrottleMs, 60_000);
});

test('REGRESSION: a thousand requests inside one minute cause one database write, not a thousand', async () => {
    const store = fakeStore();
    await new Promise((resolve) => store.set('sid-a', sessionNow(), resolve)); // login
    for (let i = 0; i < 1000; i += 1) { now += 50; await touch(store, 'sid-a'); }
    assert.equal(store.writes.filter((write) => write.kind === 'touch').length, 0, 'all inside the minute after the save: skipped');
    now += touchThrottleMs;
    await touch(store, 'sid-a');
    assert.equal(store.writes.filter((write) => write.kind === 'touch').length, 1, 'the first request after the minute writes');
    for (let i = 0; i < 500; i += 1) { now += 10; await touch(store, 'sid-a'); }
    assert.equal(store.writes.filter((write) => write.kind === 'touch').length, 1, 'and then the minute starts over');
});

test('the throttle is per session, always answers the caller, and a skipped touch never reaches the store', async () => {
    const store = fakeStore();
    await touch(store, 'one');
    await touch(store, 'two');
    await touch(store, 'one'); // skipped
    assert.deepEqual(store.writes.map((write) => write.sid), ['one', 'two']);
    let called = 0;
    store.touch('one', sessionNow(), () => { called += 1; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(called, 1, 'the callback runs exactly once even when the write is skipped');
});

test('every stored expiry is padded by the throttle window, for saves and touches alike', async () => {
    const store = fakeStore();
    await new Promise((resolve) => store.set('s', sessionNow(), resolve));
    assert.equal(store.expiry.get('s'), now + idleMs + touchThrottleMs);
    now += touchThrottleMs;
    await touch(store, 's');
    assert.equal(store.expiry.get('s'), now + idleMs + touchThrottleMs);
});

test('destroying a session forgets its throttle state, so a reused id would write at once', async () => {
    const store = fakeStore();
    await touch(store, 's');
    await new Promise((resolve) => store.destroy('s', resolve));
    await touch(store, 's');
    assert.equal(store.writes.filter((write) => write.kind === 'touch').length, 2);
    assert.deepEqual(store.destroyed, ['s']);
});

test('idle timeout is exact: an hour of inactivity is allowed, one millisecond more ends the session', () => {
    const activity = createSessionActivity();
    assert.equal(activity.record('s'), true);
    now += idleMs;
    assert.equal(activity.record('s'), true, 'exactly one hour later is still inside the timeout');
    now += idleMs + 1;
    assert.equal(activity.record('s'), false, 'one hour and a millisecond idle is over');
    assert.equal(activity.record('s'), true, 'an ended session is forgotten; a new login starts fresh');
});

test('active sessions never expire: a request every 59 minutes for a day keeps going', () => {
    const activity = createSessionActivity();
    for (let i = 0; i < 25; i += 1) { assert.equal(activity.record('busy'), true); now += idleMs - 60_000; }
});

test('a session nobody has seen since a restart is trusted (the stored expiry decides), then tracked exactly', () => {
    const activity = createSessionActivity();
    assert.equal(activity.record('after-restart'), true);
    now += idleMs + 1;
    assert.equal(activity.record('after-restart'), false);
});

test('tracking memory is bounded: stale entries are dropped as new ones arrive', () => {
    const activity = createSessionActivity();
    for (let i = 0; i < 100; i += 1) activity.record(`old-${i}`);
    now += idleMs + 1;
    activity.record('fresh');
    assert.equal(activity.size(), 1);
});

// The core claim, checked on thousands of random timelines: with the throttle and the padding, a session is alive exactly
// when it has been idle for no more than an hour, the stored expiry is never earlier than that, and never later than one
// throttle window after it; and writes stay near one per minute.
test('PROPERTY: throttled sessions match the ideal one-hour idle rule on random activity timelines', async () => {
    let seed = 12345;
    const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    let aliveChecks = 0;
    let expiredChecks = 0;
    for (let run = 0; run < 400; run += 1) {
        const store = fakeStore();
        const activity = createSessionActivity();
        const sid = `run-${run}`;
        now += 10 * idleMs; // keep runs apart so state from a previous run can never interfere
        const startedAt = now;
        await new Promise((resolve) => store.set(sid, sessionNow(), resolve));
        activity.record(sid);
        let lastActivity = now;
        for (let step = 0; step < 60; step += 1) {
            const roll = random();
            const gap = roll < 0.6 ? Math.floor(random() * 5_000) : roll < 0.9 ? Math.floor(random() * 3 * touchThrottleMs) : roll < 0.97 ? idleMs - 1_000 + Math.floor(random() * 2_000) : idleMs * 2;
            now += gap;
            const idle = now - lastActivity;
            const storedAlive = store.expiry.get(sid) >= now; // what the database would still return
            const appAlive = activity.record(sid);
            const ideal = idle <= idleMs;
            // The two layers together decide exactly like the ideal rule.
            assert.equal(storedAlive && appAlive, ideal, `run ${run} step ${step}: idle ${idle} ms`);
            if (!ideal) { expiredChecks += 1; break; }
            aliveChecks += 1;
            lastActivity = now;
            await touch(store, sid);
            const stored = store.expiry.get(sid);
            assert.ok(stored >= lastActivity + idleMs, 'the stored expiry is never earlier than last activity plus an hour');
            assert.ok(stored <= lastActivity + idleMs + touchThrottleMs, 'and never more than one throttle window later');
        }
        const minutes = Math.ceil((lastActivity - startedAt) / touchThrottleMs) + 1;
        assert.ok(store.writes.length <= minutes + 1, `${store.writes.length} writes over ${minutes} minutes`);
    }
    assert.ok(aliveChecks > 5000 && expiredChecks > 20, `the timelines exercised both outcomes (${aliveChecks} alive, ${expiredChecks} expired)`);
});
