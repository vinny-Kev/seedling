import { randomBytes } from 'node:crypto';
import { pool } from '../../db/pool.js';
import { hashToken, hashDeviceToken, newToken } from '../../identity/challengeService.js';
import { audit, auditBestEffort, deviceCookieName, deviceCookieOptions, revokeUserSessions, sendError } from '../../identity/identityHelpers.js';
import { decryptSecret, encryptSecret, matchStep, newSecret, otpauthUri } from '../../identity/totp.js';

const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
const RECOVERY_COUNT = 10;
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const newRecoveryCode = () => {
    const chars = [...randomBytes(10)].map((byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]).join('');
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
};
const recoveryHash = (userId, code) => hashToken(`mfa_recovery:${userId}`, code.toUpperCase());

export const isEnrolled = async (userId, client = pool) =>
    (await client.query('SELECT 1 FROM user_mfa_factors WHERE user_id = $1 AND confirmed_at IS NOT NULL', [userId])).rowCount > 0;

// Checks an authenticator code (6 digits) or a recovery code (XXXXX-XXXXX) for a user. `client` must be in a
// transaction: the factor row is locked, so concurrent attempts are serialised and a code works once. A failed
// attempt is counted and must be committed by the caller. { ok:true, method } | { ok:false, reason: INVALID|LOCKED }
// pending=true checks the not-yet-confirmed factor (enrolment); recovery codes are not accepted there.
export const verifySecondFactor = async (client, userId, input, { pending = false } = {}) => {
    const factor = (await client.query(
        `SELECT secret_enc, last_step, failed_attempts, locked_until > now() AS locked
         FROM user_mfa_factors WHERE user_id = $1 AND (confirmed_at IS NOT NULL) <> $2 FOR UPDATE`,
        [userId, pending],
    )).rows[0];
    if (!factor) return { ok: false, reason: 'INVALID' };
    if (factor.locked) return { ok: false, reason: 'LOCKED' };

    const text = typeof input === 'string' ? input.trim() : '';
    let method = null;
    if (/^\d{6}$/.test(text)) {
        const step = matchStep(decryptSecret(factor.secret_enc), text);
        if (step !== null && step > Number(factor.last_step)) {
            await client.query('UPDATE user_mfa_factors SET last_step = $2, failed_attempts = 0 WHERE user_id = $1', [userId, step]);
            method = 'totp';
        }
    } else if (!pending && /^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$/.test(text)) {
        const used = await client.query(
            'UPDATE user_recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL',
            [userId, recoveryHash(userId, text)],
        );
        if (used.rowCount === 1) method = 'recovery_code';
    }
    if (method) return { ok: true, method };

    const failures = factor.failed_attempts + 1;
    const lock = failures >= MAX_FAILURES;
    await client.query(
        `UPDATE user_mfa_factors SET failed_attempts = $2,
                locked_until = CASE WHEN $3::boolean THEN now() + make_interval(mins => $4::int) ELSE locked_until END
         WHERE user_id = $1`,
        [userId, lock ? 0 : failures, lock, LOCK_MINUTES],
    );
    return { ok: false, reason: lock ? 'LOCKED' : 'INVALID' };
};

export const sendMfaFailure = (res, reason) => (reason === 'LOCKED'
    ? sendError(res, 429, 'MFA_LOCKED', `Too many incorrect codes. Try again in ${LOCK_MINUTES} minutes.`)
    : sendError(res, 400, 'MFA_INVALID', 'That code is not correct.'));

export const withTransaction = async (work) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
};

const issueRecoveryCodes = async (client, userId) => {
    const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
    await client.query('DELETE FROM user_recovery_codes WHERE user_id = $1', [userId]);
    for (const code of codes) {
        await client.query('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, recoveryHash(userId, code)]);
    }
    return codes;
};

// POST /auth/mfa/enroll: starts (or restarts) enrolment. The secret is shown once, to scan or type into the app.
export const enrollMfa = async (req, res, next) => {
    try {
        const userId = req.user.id;
        if (await isEnrolled(userId)) return sendError(res, 409, 'MFA_ALREADY_ENROLLED', 'Multi-factor authentication is already set up.');
        // An unconfirmed setup is reused for an hour (reloads and double requests must not replace the secret that is
        // already in the user's authenticator app). The upsert keeps the winner of a race. It may only ever touch an
        // UNCONFIRMED factor: if a confirmation commits after the check above, the update is skipped (no row comes back)
        // and the confirmed authenticator is left exactly as it was.
        const upserted = await pool.query(
            `INSERT INTO user_mfa_factors (user_id, secret_enc) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET
                 secret_enc = CASE WHEN user_mfa_factors.created_at > now() - interval '1 hour' THEN user_mfa_factors.secret_enc ELSE EXCLUDED.secret_enc END,
                 created_at = CASE WHEN user_mfa_factors.created_at > now() - interval '1 hour' THEN user_mfa_factors.created_at ELSE now() END,
                 last_step = 0
             WHERE user_mfa_factors.confirmed_at IS NULL
             RETURNING secret_enc`,
            [userId, encryptSecret(newSecret())],
        );
        if (!upserted.rowCount) return sendError(res, 409, 'MFA_ALREADY_ENROLLED', 'Multi-factor authentication is already set up.');
        const stored = upserted.rows[0].secret_enc;
        const secret = decryptSecret(stored);
        res.set('Cache-Control', 'no-store');
        return res.status(200).json({ secret, otpauthUri: otpauthUri(req.user.email, secret) });
    } catch (error) {
        return next(error);
    }
};

// POST /auth/mfa/confirm { code }: activates the factor, returns the recovery codes once, ends the user's other
// sessions and forgets every device trusted before MFA (they must pass TOTP again). This browser becomes trusted.
export const confirmMfa = async (req, res, next) => {
    try {
        const userId = req.user.id;
        const outcome = await withTransaction(async (client) => {
            const result = await verifySecondFactor(client, userId, req.body?.code, { pending: true });
            if (!result.ok) {
                await auditBestEffort(client, { userId, action: 'MFA_ENROLL_FAILED', tableName: 'user_mfa_factors', recordId: userId, newData: { reason: result.reason } });
                return result;
            }
            await client.query('UPDATE user_mfa_factors SET confirmed_at = now() WHERE user_id = $1', [userId]);
            const recoveryCodes = await issueRecoveryCodes(client, userId);
            await client.query('DELETE FROM trusted_devices WHERE user_id = $1', [userId]);
            const token = newToken();
            await client.query('INSERT INTO trusted_devices (user_id, token_hash) VALUES ($1, $2)', [userId, hashDeviceToken(token)]);
            await revokeUserSessions(client, userId, { exceptSid: req.sessionID });
            await audit(client, { userId, action: 'MFA_ENROLLED', tableName: 'user_mfa_factors', recordId: userId });
            return { ok: true, recoveryCodes, token };
        });
        if (!outcome.ok) return sendMfaFailure(res, outcome.reason);
        res.cookie(deviceCookieName(userId), outcome.token, deviceCookieOptions);
        res.set('Cache-Control', 'no-store');
        return res.status(200).json({ enrolled: true, recoveryCodes: outcome.recoveryCodes });
    } catch (error) {
        return next(error);
    }
};

// POST /auth/mfa/recovery-codes { code }: replaces the recovery codes; needs a current authenticator code.
export const regenerateRecoveryCodes = async (req, res, next) => {
    try {
        const userId = req.user.id;
        const code = String(req.body?.code ?? '').trim();
        const outcome = await withTransaction(async (client) => {
            const result = await verifySecondFactor(client, userId, /^\d{6}$/.test(code) ? code : '');
            if (!result.ok) return result; // committed: the failed-attempt count must persist
            const recoveryCodes = await issueRecoveryCodes(client, userId);
            await audit(client, { userId, action: 'MFA_RECOVERY_CODES_REGENERATED', tableName: 'user_recovery_codes', recordId: userId });
            return { ok: true, recoveryCodes };
        });
        if (!outcome.ok) return sendMfaFailure(res, outcome.reason);
        res.set('Cache-Control', 'no-store');
        return res.status(200).json({ recoveryCodes: outcome.recoveryCodes });
    } catch (error) {
        return next(error);
    }
};
