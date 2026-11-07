// Session idle timeout without a database write on every request.
//
// express-session is configured with `rolling: true` and a one-hour cookie, so every request used to run an UPDATE on
// the session row to push its expiry out. Two small pieces keep the same one-hour IDLE timeout with at most one write per
// session per minute:
//
//   throttleSessionTouch(store)  skips a touch when this session was written less than a minute ago. Every expiry that
//                                is written is padded by that minute, so the stored expiry is never EARLIER than
//                                (last activity + one hour); the browser cookie still rolls exactly on every response.
//   sessionActivity.record(sid)  remembers the exact time of each authenticated request in memory and refuses a session
//                                that was idle for more than an hour, so the padding never makes a session LAST longer
//                                than an hour. (After a restart, or on another replica, nothing is remembered and the
//                                stored expiry decides: at most one extra minute, never less than an hour.)
//
// Only real requests move either clock; the periodic write itself never extends a session beyond what activity earned.
export const sessionPolicy = Object.freeze({ idleMs: 60 * 60 * 1000, touchThrottleMs: 60 * 1000 });

// The clock both pieces read. Tests replace `clock.now`; nothing else should.
export const clock = { now: () => Date.now() };

const maxTracked = 50_000;

// Drops the oldest entries that are past `maxAgeMs` (Maps iterate oldest first because entries are re-inserted on update).
const prune = (map, maxAgeMs) => {
    const cutoff = clock.now() - maxAgeMs;
    for (const [sid, at] of map) {
        if (at >= cutoff && map.size <= maxTracked) break;
        map.delete(sid);
    }
};

export const createSessionActivity = ({ idleMs = sessionPolicy.idleMs } = {}) => {
    const lastSeen = new Map();
    return {
        // Notes activity for this session now. Returns false (and forgets it) when it had been idle longer than idleMs.
        record(sid) {
            const at = clock.now();
            const previous = lastSeen.get(sid);
            lastSeen.delete(sid);
            if (previous !== undefined && at - previous > idleMs) return false;
            lastSeen.set(sid, at);
            prune(lastSeen, idleMs);
            return true;
        },
        forget(sid) { lastSeen.delete(sid); },
        size: () => lastSeen.size,
    };
};

export const sessionActivity = createSessionActivity();

const padded = (sess, throttleMs) => {
    const expires = sess?.cookie?.expires;
    if (!expires) return sess;
    return { ...sess, cookie: { ...(typeof sess.cookie.toJSON === 'function' ? sess.cookie.toJSON() : sess.cookie), expires: new Date(new Date(expires).getTime() + throttleMs) } };
};

// Wraps `store.touch`, `store.set` and `store.destroy` in place (same instance, so store.close() etc. keep working).
export const throttleSessionTouch = (store, { throttleMs = sessionPolicy.touchThrottleMs } = {}) => {
    const lastWrite = new Map();
    const { set, touch, destroy } = { set: store.set.bind(store), touch: store.touch.bind(store), destroy: store.destroy.bind(store) };
    const written = (sid) => { lastWrite.delete(sid); lastWrite.set(sid, clock.now()); prune(lastWrite, throttleMs * 2); };

    // A full save (login, regenerate) refreshes the expiry too, so it counts as a write and carries the same padding.
    store.set = (sid, sess, callback) => { written(sid); return set(sid, padded(sess, throttleMs), callback); };
    store.destroy = (sid, callback) => { lastWrite.delete(sid); return destroy(sid, callback); };
    store.touch = (sid, sess, callback) => {
        const last = lastWrite.get(sid);
        if (last !== undefined && clock.now() - last < throttleMs) {
            if (callback) process.nextTick(callback, null);
            return undefined;
        }
        written(sid);
        return touch(sid, padded(sess, throttleMs), callback);
    };
    return store;
};
