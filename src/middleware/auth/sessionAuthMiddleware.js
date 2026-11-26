import { findCurrentUserById } from "../../auth/services/currentUserService.js";
import { destroySession } from "../../util/sessionUtils.js";
import { config } from "../../config.js";
import { isEnrolled } from "../../auth/services/mfaService.js";
import { sendError } from "../../identity/identityHelpers.js";
import { sessionActivity } from "./sessionActivity.js";

const absoluteSessionLifetime = 1000 * 60 *60 * 6;
const clearSessionCookie = (res) => res.clearCookie('bean.sid', {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/',
});

const authenticate = (enforceMfa) => async (req, res, next) => {
    const userId = req.session?.userId;
    const authenticatedAt = req.session?.authenticatedAt;

    if (!userId) {
        return res.status(401).json({ message: 'Unauthorized. Please authenticate.' });
    }
    if (!Number.isSafeInteger(authenticatedAt) || authenticatedAt > Date.now()) {
        try {
            await destroySession(req);
            clearSessionCookie(res);
            return res.status(401).json({ message: 'Unauthorized. Please authenticate.' });
        } catch (error) {
            return next(error);
        }
    }
    // Exact one-hour idle timeout (the stored expiry is padded, see sessionActivity.js). Every authenticated request counts.
    if (!sessionActivity.record(req.sessionID)) {
        try {
            await destroySession(req);
            clearSessionCookie(res);
            return res.status(401).json({ message: 'Session expired. Please log in again.' });
        } catch (error) {
            return next(error);
        }
    }
    const sessionAge = Date.now() - authenticatedAt;

    if(sessionAge >= absoluteSessionLifetime) {
        try {
            await destroySession(req);
            clearSessionCookie(res);
            return res.status(401).json({ message: 'Session expired. Please log in again.' });
        }
        catch (error) {
            return next(error);
        }
    }

    try {
        const user = await findCurrentUserById(userId);
        if(!user) {
            await destroySession(req);
            clearSessionCookie(res);
            return res.status(401).json({ message: 'Unauthorized. Please authenticate.' });
        }
        req.user = {
            id: user.id,
            email: user.email,
            username: user.username,
            fullName: user.fullName,
            roleId: user.roleId,
            credentialChangeRequired: user.credentialChangeRequired,
        };
        // A temporary credential only opens the change-password flow until it is replaced (server-side, not a UI hint).
        if (user.credentialChangeRequired && !(req.baseUrl === '/auth' && ['/me', '/password/change', '/logout'].includes(req.path))) {
            return res.status(403).json({ error: { code: 'PASSWORD_CHANGE_REQUIRED', message: 'Change your temporary password to continue.' } });
        }
        // Every account must have enrolled in MFA; until then only the enrolment endpoints (and /me, logout) work.
        // The password change is an enrolment-free endpoint too: a temporary credential is replaced first, then MFA is set up.
        if (enforceMfa && config.mfaRequired && !(await isEnrolled(user.id))) {
            return sendError(res, 403, 'MFA_ENROLLMENT_REQUIRED', 'Set up multi-factor authentication to continue.');
        }
        return next();

    } catch (error) {
        return next(error);
    }
}

export const sessionAuthMiddleware = authenticate(true);
export const sessionAuthAllowUnenrolled = authenticate(false);
