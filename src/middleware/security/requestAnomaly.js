import { createHash } from 'node:crypto';
import { logger } from '../../util/breadcrumb.js';

// Request anomaly recognition (bean-docs/docs/REQUEST_ANOMALY_DETECTION.md).
// Observes finished requests; it never blocks, bans or changes a response. Guard clauses, RBAC,
// tenant checks and rate limiters stay where they are and decide independently of this module.
//
// Categories:
//   invalid    - a request the API rejected (validation, authentication, authorization, not found).
//   suspicious - input or behavior with no legitimate use (markup injection, rate limit hit).
//   unusual    - legitimate but noteworthy business activity (state conflicts, duplicate deliveries).
// Single requests are only counted; thresholds per actor and window escalate to a warn log.

export const anomalyPolicy = Object.freeze({
    windowMs: 5 * 60 * 1000,
    maxTrackedActors: 10_000,
    thresholds: Object.freeze({
        invalid: 20, // repeated rejected requests (broken client or fuzzing)
        access_denied: 10, // 403/404 responses: ID probing, IDOR or cross-tenant attempts
        suspicious: 3,
    }),
});

const statusCategories = Object.freeze({
    400: ['invalid', 'validation_failed'],
    401: ['invalid', 'authentication_failed'],
    403: ['invalid', 'authorization_denied'],
    404: ['invalid', 'not_found'],
    409: ['unusual', 'state_conflict'],
    413: ['invalid', 'payload_too_large'],
    422: ['invalid', 'unprocessable'],
    429: ['suspicious', 'rate_limited'],
});

// Code that recognizes something specific (unsafe markup, a replayed event) records it here.
export const flagRequest = (req, category, reason) => {
    (req.anomalySignals ??= []).push({ category, reason });
};

export const classifyRequest = (status, signals = []) => {
    const classified = signals.map(({ category, reason }) => ({ category, reason }));
    const fromStatus = statusCategories[status];
    if (fromStatus && !classified.some((signal) => signal.category === fromStatus[0])) {
        classified.push({ category: fromStatus[0], reason: fromStatus[1] });
    }
    return classified;
};

// Authenticated users are tracked by account, integrations by integration, anonymous callers by a
// hash of the address (raw IPs are not written to logs).
export const actorKey = (req) => {
    if (req.user?.id) return `user:${req.user.id}`;
    if (req.integration?.id) return `integration:${req.integration.id}`;
    const address = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
    return `ip:${createHash('sha256').update(address).digest('hex').slice(0, 16)}`;
};

export const createAnomalyTracker = ({ policy = anomalyPolicy, now = () => Date.now(), log = logger } = {}) => {
    const actors = new Map();

    const record = (key, counter) => {
        const time = now();
        let entry = actors.get(key);
        if (!entry || time - entry.windowStart >= policy.windowMs) {
            actors.delete(key);
            entry = { windowStart: time, counts: {}, escalated: new Set() };
            if (actors.size >= policy.maxTrackedActors) actors.delete(actors.keys().next().value);
            actors.set(key, entry);
        }
        entry.counts[counter] = (entry.counts[counter] ?? 0) + 1;
        const threshold = policy.thresholds[counter];
        if (threshold && entry.counts[counter] >= threshold && !entry.escalated.has(counter)) {
            entry.escalated.add(counter);
            return { counter, count: entry.counts[counter], threshold };
        }
        return null;
    };

    const observe = (req, summary, context) => {
        const signals = classifyRequest(summary.status, req.anomalySignals);
        if (!signals.length) return signals;
        const key = actorKey(req);
        for (const signal of signals) {
            if (signal.category === 'suspicious') {
                log.warn('request_suspicious', { actor: key, reason: signal.reason, method: summary.method, route: summary.route ?? summary.path, status: summary.status }, context);
            } else if (signal.category === 'unusual') {
                log.info('request_unusual', { actor: key, reason: signal.reason, method: summary.method, route: summary.route ?? summary.path, status: summary.status }, context);
            }
            const counters = [signal.category];
            if (['authorization_denied', 'not_found'].includes(signal.reason)) counters.push('access_denied');
            for (const counter of counters) {
                const escalation = record(key, counter);
                if (escalation) {
                    log.warn('request_anomaly_threshold', { actor: key, ...escalation, windowSeconds: policy.windowMs / 1000,
                        lastReason: signal.reason, route: summary.route ?? summary.path }, context);
                }
            }
        }
        return signals;
    };

    return { observe, trackedActors: () => actors.size };
};

export const requestAnomalyTracker = createAnomalyTracker();
