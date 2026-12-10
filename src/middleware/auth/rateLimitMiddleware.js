import rateLimit from 'express-rate-limit';

// Counters live in process memory: correct for one instance, per-instance behind a load balancer.
// The off switch exists for the test suite and is ignored outside NODE_ENV=test.
const limiter = (options) => rateLimit({
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_DISABLED === 'true',
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' } },
    ...options,
});

export const loginLimiter = limiter({ windowMs: 15 * 60 * 1000, limit: 20, skipSuccessfulRequests: true });

// Failed sign-ins per ACCOUNT (the IP limiter above only sees one address, which is shared behind a proxy).
export const loginAccountLimiter = limiter({
    windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true,
    keyGenerator: (req) => `acct:${String(req.body?.email ?? '').trim().toLowerCase().slice(0, 254)}`,
    validate: { keyGeneratorIpFallback: false },
});

export const signupLimiter = limiter({ windowMs: 60 * 60 * 1000, limit: 5 });

// Runs after authentication, so the budget is per user rather than per shared IP.
export const tenantCreationLimiter = limiter({
    windowMs: 60 * 60 * 1000, limit: 10,
    keyGenerator: (req) => `user:${req.user.id}`,
    validate: { keyGeneratorIpFallback: false },
});

// Adding by email tells the caller whether an account exists, so the number of tries is bounded.
export const memberAddLimiter = limiter({
    windowMs: 60 * 60 * 1000, limit: 30,
    keyGenerator: (req) => `user:${req.user.id}`,
    validate: { keyGeneratorIpFallback: false },
});
