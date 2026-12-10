import { findCurrentUserById } from '../../auth/services/currentUserService.js';
import { destroySession } from '../../util/sessionUtils.js';

// Two limits: the idle timeout is the session cookie's maxAge (rolling), the absolute one is checked here.
export const sessionPolicy = Object.freeze({ cookieName: 'seedling.sid', idleMs: 60 * 60 * 1000, absoluteMs: 6 * 60 * 60 * 1000 });

export const sessionAuthMiddleware = async (req, res, next) => {
    const unauthorized = () => res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in to continue.' } });
    const { userId, authenticatedAt } = req.session ?? {};
    if (!userId) return unauthorized();

    const age = Date.now() - authenticatedAt;
    // The account is re-read on every request, so disabling it takes effect immediately.
    const user = Number.isSafeInteger(authenticatedAt) && age >= 0 && age < sessionPolicy.absoluteMs && await findCurrentUserById(userId);
    if (!user) {
        await destroySession(req);
        return unauthorized();
    }
    req.user = user;
    return next();
};
