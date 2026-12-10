import express from 'express';
import { validateSignupData, validateLoginData } from '../../middleware/auth/authMiddleware.js';
import { loginAccountLimiter, loginLimiter, signupLimiter } from '../../middleware/auth/rateLimitMiddleware.js';
import { sessionAuthMiddleware } from '../../middleware/auth/sessionAuthMiddleware.js';
import { signupUserService } from '../services/signupUserService.js';
import { loginUser, logoutUser } from '../services/userSessionService.js';

const router = express.Router();

router.post('/signup', signupLimiter, validateSignupData, signupUserService);
router.post('/login', loginLimiter, loginAccountLimiter, validateLoginData, loginUser);
router.post('/logout', logoutUser);
router.get('/me', sessionAuthMiddleware, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ data: req.user });
});

export default router;
