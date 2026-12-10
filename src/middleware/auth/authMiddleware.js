import { randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import { compareToPattern, hasOnlyKeys, inRangeOfLength, text } from '../../util/validations.js';
import { pool } from '../../db/pool.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { composeAuditLogs } from '../../audit_logs/auditLogService.js';
import { logger } from '../../util/breadcrumb.js';

// Same cost as stored password hashes; matches no password anyone holds.
const dummyPasswordHash = bcrypt.hash(randomBytes(32).toString('base64url'), 12);

const normalizeEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
// bcrypt reads only the first 72 bytes, so longer passwords are refused rather than silently truncated.
const fitsBcrypt = (password) => typeof password === 'string' && password.length > 0 && Buffer.byteLength(password, 'utf8') <= 72;

const bad = (res, message) => res.status(400).json({ error: { code: 'INVALID_REQUEST', message } });

export const validateSignupData = (req, res, next) => {
    const body = req.body;
    if (!hasOnlyKeys(body, ['fullName', 'username', 'email', 'password'])) return bad(res, 'Send fullName, username, email and password.');
    const fullName = text(body.fullName, 100, { min: 2 })?.replace(/\s+/g, ' ');
    const username = text(body.username, 20, { min: 3 });
    const email = normalizeEmail(body.email);
    const { password } = body;

    if (!fullName || !compareToPattern(fullName, 'full_name')) return bad(res, 'Enter your full name (2 to 100 characters).');
    if (!username || !compareToPattern(username, 'username')) return bad(res, 'Username must be 3 to 20 alphanumeric characters.');
    if (email.length > 254 || !compareToPattern(email, 'email')) return bad(res, 'A valid email address is required.');
    if (!fitsBcrypt(password) || !compareToPattern(password, 'password') || !inRangeOfLength(password, 8, 64)) {
        return bad(res, 'Password must be 8 to 64 characters, include upper and lower case letters, a number and a symbol, and use at most 72 UTF-8 bytes.');
    }
    req.body = { fullName, username, email, password };
    return next();
};

export const validateLoginData = async (req, res, next) => {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    if (!email || email.length > 254 || !fitsBcrypt(password)) return bad(res, 'Email and password are required.');

    const user = (await pool.query(
        'SELECT id, email, username, full_name, password_hash FROM users WHERE lower(email) = $1 AND is_disabled = false', [email],
    )).rows[0];
    // Always pay for one bcrypt comparison so response time does not reveal which emails have accounts.
    const matches = await bcrypt.compare(password, user ? user.password_hash : await dummyPasswordHash);

    if (!user || !matches) {
        // Only failures against a real account are recorded, so anonymous guessing cannot grow the audit
        // table. The entry holds no email or password. A failed audit write must not change the response.
        if (user) {
            await composeAuditLogs(auditLog({ userId: user.id, action: 'LOGIN_FAILURE', tableName: 'session', recordId: user.id }))
                .catch(() => logger.error('audit_write_failed', { action: 'LOGIN_FAILURE' }));
        }
        return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' } });
    }
    req.user = { id: Number(user.id), email: user.email, username: user.username, fullName: user.full_name };
    return next();
};
