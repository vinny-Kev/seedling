import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config.js';
import { pool } from './db/pool.js';
import healthRoutes from './health/routes/health.routes.js';
import authRoutes from './auth/routes/auth.routes.js';
import tenantRoutes from './tenants/routes/tenant.routes.js';
import categoryRoutes from './categories/category.routes.js';
import productRoutes from './products/product.routes.js';
import inventoryRoutes from './inventory/routes/inventory.routes.js';
import auditRoutes from './audit_logs/routes/audit.routes.js';
import { requireTrustedOrigin } from './middleware/auth/originMiddleware.js';
import { sessionPolicy } from './middleware/auth/sessionAuthMiddleware.js';
import { errorHandler, notFoundHandler, requestContext } from './middleware/errorMiddleware.js';

export const createApp = () => {
    const app = express();
    const PostgresSessionStore = connectPgSimple(session);

    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxyHops);
    app.use(requestContext);
    app.use(helmet());
    // Public probes: before CORS, sessions and the origin check.
    app.use('/health', healthRoutes);
    // An unlisted origin simply gets no CORS headers; requireTrustedOrigin below refuses its writes.
    app.use(cors({ origin: [...config.allowedOrigins], credentials: true, allowedHeaders: ['Content-Type', 'Idempotency-Key'] }));
    app.use(express.json({ limit: '100kb' }));
    app.use(session({
        name: sessionPolicy.cookieName,
        store: new PostgresSessionStore({ pool, createTableIfMissing: true, pruneSessionInterval: config.nodeEnv === 'test' ? false : 900 }),
        secret: config.sessionSecret,
        resave: false,
        saveUninitialized: false,
        rolling: true,
        cookie: { httpOnly: true, maxAge: sessionPolicy.idleMs, sameSite: 'lax', secure: config.cookieSecure },
    }));
    app.use(requireTrustedOrigin);

    app.use('/auth', authRoutes);
    app.use('/tenants', tenantRoutes, categoryRoutes, productRoutes, inventoryRoutes, auditRoutes);

    app.use(notFoundHandler);
    app.use(errorHandler);
    return app;
};
