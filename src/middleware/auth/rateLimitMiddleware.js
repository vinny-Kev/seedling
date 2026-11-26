import rateLimit from 'express-rate-limit';
import { pool } from '../../db/pool.js';

// Default: per-process memory counters (fine for one API replica). RATE_LIMIT_STORE=postgres shares the
// counters through the database (migration 021) so limits hold across replicas; if the database is
// unreachable the request fails (500) rather than skipping the limit. Each limiter gets its own key prefix.
const sharedStore = process.env.RATE_LIMIT_STORE === 'postgres';
export class PostgresStore {
    constructor(prefix) { this.prefix = prefix; }
    init(options) { this.windowMs = options.windowMs; }
    async increment(key) {
        const { rows: [row] } = await pool.query(
            `INSERT INTO rate_limit_hits (key, hits, reset_at) VALUES ($1, 1, now() + $2 * interval '1 millisecond')
             ON CONFLICT (key) DO UPDATE SET
                 hits = CASE WHEN rate_limit_hits.reset_at <= now() THEN 1 ELSE rate_limit_hits.hits + 1 END,
                 reset_at = CASE WHEN rate_limit_hits.reset_at <= now() THEN now() + $2 * interval '1 millisecond' ELSE rate_limit_hits.reset_at END
             RETURNING hits, reset_at`,
            [`${this.prefix}:${key}`, this.windowMs],
        );
        if (Math.random() < 0.001) pool.query(`DELETE FROM rate_limit_hits WHERE reset_at < now() - interval '1 day'`).catch(() => {});
        return { totalHits: row.hits, resetTime: row.reset_at };
    }
    async decrement(key) {
        await pool.query('UPDATE rate_limit_hits SET hits = GREATEST(hits - 1, 0) WHERE key = $1', [`${this.prefix}:${key}`]);
    }
    async resetKey(key) { await pool.query('DELETE FROM rate_limit_hits WHERE key = $1', [`${this.prefix}:${key}`]); }
}
const limiter = (name, options) => rateLimit({ ...options, ...(sharedStore && { store: new PostgresStore(name) }) });

export const loginLimiter = limiter('loginLimiter', {
    windowMs: 15 * 60 * 1000, 
    // Staff at one branch share an IP; the per-account limiter below is the tight brake.
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        message: 'Too many login attempts from this IP, please try again after 15 minutes.'
    },
    skipSuccessfulRequests: true,
})

export const signupLimiter = limiter('signupLimiter', {
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false
})

// Identity endpoints. All answer 429 with the standard error envelope.
const limited = (message) => ({ error: { code: 'RATE_LIMITED', message } });
const base = { standardHeaders: 'draft-8', legacyHeaders: false };

// Failed sign-ins per ACCOUNT (the IP limiter above only sees one address, which is shared behind a proxy).
export const loginAccountLimiter = limiter('loginAccountLimiter', {
    ...base, windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true,
    keyGenerator: (req) => `acct:${String(req.body?.email ?? '').trim().toLowerCase().slice(0, 254)}`,
    validate: { keyGeneratorIpFallback: false },
    message: limited('Too many sign-in attempts for this account. Try again later.'),
});
export const codeSubmitLimiter = limiter('codeSubmitLimiter', { ...base, windowMs: 15 * 60 * 1000, limit: 20, message: limited('Too many code attempts. Try again later.') });
export const codeRequestLimiter = limiter('codeRequestLimiter', { ...base, windowMs: 60 * 60 * 1000, limit: 10, message: limited('Too many requests. Try again later.') });
export const passwordResetLimiter = limiter('passwordResetLimiter', { ...base, windowMs: 15 * 60 * 1000, limit: 10, message: limited('Too many attempts. Try again later.') });
export const accountChangeLimiter = limiter('accountChangeLimiter', {
    ...base, windowMs: 60 * 60 * 1000, limit: 10,
    keyGenerator: (req) => `user:${req.user.id}`,
    validate: { keyGeneratorIpFallback: false },
    message: limited('Too many account change requests. Try again later.'),
});
