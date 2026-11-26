import express from 'express';

const router = express.Router();

import { validateSignupData, validateLoginData } from '../../middleware/auth/authMiddleware.js';
import {
    accountChangeLimiter, codeRequestLimiter, codeSubmitLimiter, loginAccountLimiter, loginLimiter, passwordResetLimiter, signupLimiter,
} from '../../middleware/auth/rateLimitMiddleware.js';
import { signupUserService, verifyEmailService, resendVerificationService } from '../services/signupUserService.js';
import { loginUser, logoutUser, verifyLoginMfa, verifyLoginStepUp } from '../services/userSessionService.js';
import { changePassword, confirmEmailChange, forgotPassword, requestEmailChange, resetPassword } from '../services/credentialService.js';
import { confirmMfa, enrollMfa, isEnrolled, regenerateRecoveryCodes } from '../services/mfaService.js';
import { sessionAuthMiddleware, sessionAuthAllowUnenrolled } from '../../middleware/auth/sessionAuthMiddleware.js';
import { findAccountPermissions } from '../services/currentUserService.js';
import { log } from '../../util/breadcrumb.js';

router.post('/signup/',
    log('SIGNUP', 'SIGNUP ROUTE START'),
    signupLimiter,
    validateSignupData,
    log('SIGNUP', 'SIGNUP DATA VALIDATED'),
    signupUserService,
);

router.post('/verify-email', codeSubmitLimiter, verifyEmailService);
router.post('/verify-email/resend', codeRequestLimiter, resendVerificationService);

router.post('/login/',
    loginLimiter,
    loginAccountLimiter,
    validateLoginData,
    log('LOGIN', 'LOGIN DATA VALIDATED'),
    loginUser,
)

// Second step of a sign-in that needs an emailed code (unrecognised device).
router.post('/login/verify', codeSubmitLimiter, verifyLoginStepUp);

router.post('/login/mfa', codeSubmitLimiter, verifyLoginMfa);

// MFA management. These accept a signed-in account that has not enrolled yet (that is how it enrols).
router.post('/mfa/enroll', sessionAuthAllowUnenrolled, accountChangeLimiter, enrollMfa);
router.post('/mfa/confirm', sessionAuthAllowUnenrolled, codeSubmitLimiter, confirmMfa);
router.post('/mfa/recovery-codes', sessionAuthAllowUnenrolled, codeSubmitLimiter, regenerateRecoveryCodes);

router.post('/logout',
    log('LOGOUT', 'LOGOUT ROUTE START'),
    logoutUser,
)

router.post('/password/forgot', codeRequestLimiter, forgotPassword);
router.post('/password/reset', passwordResetLimiter, resetPassword);

router.post('/password/change', sessionAuthAllowUnenrolled, accountChangeLimiter, changePassword);

router.post('/email-change/request', sessionAuthMiddleware, accountChangeLimiter, requestEmailChange);
router.post('/email-change/confirm', sessionAuthMiddleware, codeSubmitLimiter, confirmEmailChange);

router.get('/me',
    sessionAuthAllowUnenrolled,
    async (req, res, next) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.status(200).json({ user: { ...req.user, emailVerified: true, mfaEnrolled: await isEnrolled(req.user.id), permissions: await findAccountPermissions(req.user.id) } });
        } catch (error) {
            next(error);
        }
    }
)

export default router;
