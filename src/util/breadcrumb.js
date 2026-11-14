import { AsyncLocalStorage } from 'node:async_hooks';
import { PATTERNS } from './validations.js';
import { pushLog } from './logBuffer.js';

// Structured logging for the whole backend: one JSON object per line.
//   { time, level, event, requestId?, ...fields }
// The request context (request ID, executed stages, database counters) lives in AsyncLocalStorage,
// so any code running inside a request logs with its requestId without being handed `req`
// (the same idea as MarginMind's MDC-backed RequestIdFilter.current()).
// Never pass request bodies, headers, cookies, SQL text, codes or credentials as fields; keys that
// look sensitive (PATTERNS.sensitive_key) are redacted anyway as a second line of defense.

const levels = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 100 });
const threshold = levels[process.env.LOG_LEVEL?.trim().toLowerCase()] ?? levels.info;

export const requestStore = new AsyncLocalStorage();
export const currentRequest = () => requestStore.getStore() ?? null;

const maxDepth = 4;
const maxArrayItems = 20;
const maxStringLength = 300;

export const redact = (value, depth = 0) => {
    if (typeof value === 'string') return value.length > maxStringLength ? `${value.slice(0, maxStringLength)}…` : value;
    if (value === null || typeof value !== 'object') return typeof value === 'bigint' ? String(value) : value;
    if (value instanceof Date) return value.toISOString();
    if (depth >= maxDepth) return '[TRUNCATED]';
    if (Array.isArray(value)) return value.slice(0, maxArrayItems).map((item) => redact(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key, PATTERNS.sensitive_key.test(key) ? '[REDACTED]' : redact(item, depth + 1),
    ]));
};

const write = (level, event, fields = {}, context = currentRequest()) => {
    if (levels[level] < threshold) return;
    const entry = {
        time: new Date().toISOString(),
        level,
        event,
        ...(context?.requestId && { requestId: context.requestId }),
        ...redact(fields),
    };
    // The platform dashboard's log inspector reads this in-process copy; it is the same redacted entry as stdout.
    pushLog(entry);
    const line = JSON.stringify(entry);
    if (levels[level] >= levels.warn) console.error(line);
    else console.log(line);
};

// `context` is only needed where AsyncLocalStorage cannot follow (e.g. response 'finish' listeners).
export const logger = Object.freeze({
    debug: (event, fields, context) => write('debug', event, fields, context),
    info: (event, fields, context) => write('info', event, fields, context),
    warn: (event, fields, context) => write('warn', event, fields, context),
    error: (event, fields, context) => write('error', event, fields, context),
});

// Records a named stage of the current request (ROUTE IDENTIFIED, VALIDATION COMPLETE, SERVICE START...).
// The stage list is repeated in the request_finish line, so a failed request shows how far it got.
export const breadcrumb = (action, message) => {
    const context = currentRequest();
    context?.stages.push(message ? `${action}: ${message}` : action);
    write('debug', 'stage', { stage: action, message }, context);
};

// Route-chain form of breadcrumb: `log('INVENTORY_ADD', 'INVENTORY DATA VALIDATED')`.
// Place it only BEFORE handlers that send the response; completion is logged by request_finish.
export const log = (action, message) => (req, res, next) => {
    breadcrumb(action, message);
    next();
};

// Starts the request context and guarantees exactly one request_finish line per request, whether it
// succeeds, is rejected, throws, or the client disconnects. `onFinish(summary)` lets other observers
// (request anomaly detection) see the same summary without registering their own listeners.
export const startRequestLifecycle = (req, res, next, { onFinish = null } = {}) => {
    const context = { requestId: req.requestId, startedAt: process.hrtime.bigint(), stages: [], db: { queries: 0, failed: 0, ms: 0 } };
    requestStore.run(context, () => {
        write('info', 'request_start', { method: req.method, path: req.path }, context);
        let finished = false;
        const finish = (aborted) => {
            if (finished) return;
            finished = true;
            const status = res.statusCode;
            const summary = {
                method: req.method,
                path: req.originalUrl.split('?')[0],
                route: req.route?.path ? `${req.baseUrl ?? ''}${req.route.path}` : null,
                status,
                // Set by sessionAuthMiddleware; lets the dashboard's log inspector filter by user ID.
                ...(req.user?.id && { userId: req.user.id }),
                outcome: aborted ? 'aborted' : status >= 500 ? 'failed' : status >= 400 ? 'rejected' : 'succeeded',
                durationMs: Number(process.hrtime.bigint() - context.startedAt) / 1e6,
                stages: context.stages,
                db: { queries: context.db.queries, failed: context.db.failed, ms: Math.round(context.db.ms * 100) / 100 },
            };
            write(status >= 500 || aborted ? 'error' : status >= 400 ? 'warn' : 'info', 'request_finish', summary, context);
            onFinish?.(req, summary, context);
        };
        res.once('finish', () => finish(false));
        res.once('close', () => finish(!res.writableFinished));
        next();
    });
};

// Database instrumentation: counts and times queries made inside a request (no SQL text is logged).
// Attach to every pooled client; pool.query goes through client.query, so nothing is counted twice.
export const instrumentDatabaseClient = (client) => {
    const query = client.query;
    client.query = function instrumentedQuery(...args) {
        const context = currentRequest();
        if (!context) return query.apply(this, args);
        const started = performance.now();
        context.db.queries += 1;
        const settle = (ok) => {
            const elapsed = performance.now() - started;
            context.db.ms += elapsed;
            if (!ok) context.db.failed += 1;
            write('debug', 'db_query', { ok, durationMs: Math.round(elapsed * 100) / 100 }, context);
        };
        // pool.query calls client.query callback-style; promise-style calls return a thenable.
        const callback = typeof args.at(-1) === 'function' ? args.at(-1) : null;
        if (callback) {
            args[args.length - 1] = function settledCallback(error, ...rest) {
                settle(!error);
                return callback.call(this, error, ...rest);
            };
        }
        const result = query.apply(this, args);
        if (!callback && result && typeof result.then === 'function') result.then(() => settle(true), () => settle(false));
        return result;
    };
    return client;
};
