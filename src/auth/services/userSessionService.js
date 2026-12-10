import { composeAuditLogs } from '../../audit_logs/auditLogService.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { destroySession } from '../../util/sessionUtils.js';
import { sessionPolicy } from '../../middleware/auth/sessionAuthMiddleware.js';
import { logger } from '../../util/breadcrumb.js';

const regenerateSession = (req) => new Promise((resolve, reject) => {
    req.session.regenerate((error) => error ? reject(error) : resolve());
});

const saveSession = (req) => new Promise((resolve, reject) => {
    req.session.save((error) => error ? reject(error) : resolve());
});

export const loginUser = async (req, res) => {
    const { user } = req;
    // The session ID is regenerated first (session fixation).
    await regenerateSession(req);
    req.session.userId = user.id;
    req.session.authenticatedAt = Date.now();
    await saveSession(req);
    await composeAuditLogs(auditLog({ userId: user.id, action: 'LOGIN_SUCCESS', tableName: 'session', recordId: user.id }));
    return res.status(200).json({ data: user });
};

export const logoutUser = async (req, res) => {
    const userId = req.session?.userId;
    if (userId) {
        // Logging out must always succeed, so a failed audit write is reported but not fatal.
        await composeAuditLogs(auditLog({ userId, action: 'LOGOUT', tableName: 'session', recordId: userId }))
            .catch(() => logger.error('audit_write_failed', { action: 'LOGOUT' }));
        await destroySession(req);
    }
    res.clearCookie(sessionPolicy.cookieName, { path: '/' });
    return res.status(204).end();
};
