import { AsyncLocalStorage } from 'node:async_hooks';
import { PATTERNS } from './validations.js';

// Structured logging for the whole backend: one JSON object per line.
//   { time, level, event, requestId?, ...fields }
// The request context (request ID) lives in AsyncLocalStorage,
// so any code running inside a request logs with its requestId without being handed `req`.
//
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
    const line = JSON.stringify(entry);
    // guardrail-allow G5: this is the redacting logger itself.
    if (levels[level] >= levels.warn) console.error(line);
    // guardrail-allow G5: this is the redacting logger itself.
    else console.log(line);
};

// `context` is only needed where AsyncLocalStorage cannot follow (e.g. response 'finish' listeners).
export const logger = Object.freeze({
    debug: (event, fields, context) => write('debug', event, fields, context),
    info: (event, fields, context) => write('info', event, fields, context),
    warn: (event, fields, context) => write('warn', event, fields, context),
    error: (event, fields, context) => write('error', event, fields, context),
});

// Starts the request context and guarantees exactly one request_finish line per request, whether it
// succeeds, is rejected, throws, or the client disconnects.
export const startRequestLifecycle = (req, res, next) => {
    const context = { requestId: req.requestId, startedAt: process.hrtime.bigint() };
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
                ...(req.user?.id && { userId: req.user.id }),
                outcome: aborted ? 'aborted' : status >= 500 ? 'failed' : status >= 400 ? 'rejected' : 'succeeded',
                durationMs: Number(process.hrtime.bigint() - context.startedAt) / 1e6,
            };
            write(status >= 500 || aborted ? 'error' : status >= 400 ? 'warn' : 'info', 'request_finish', summary, context);
        };
        res.once('finish', () => finish(false));
        res.once('close', () => finish(!res.writableFinished));
        next();
    });
};
