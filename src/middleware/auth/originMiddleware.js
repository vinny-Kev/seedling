import { config } from '../../config.js';

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

// CSRF defense for cookie sessions: unsafe methods must come from a listed origin.
export const requireTrustedOrigin = (req, res, next) => {
    if (safeMethods.has(req.method) || config.allowedOrigins.has(req.get('origin'))) return next();
    return res.status(403).json({ error: { code: 'ORIGIN_DENIED', message: 'Request origin is not allowed.', requestId: req.requestId } });
};
