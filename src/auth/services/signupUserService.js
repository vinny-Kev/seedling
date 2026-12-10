import bcrypt from 'bcrypt';
import { fail, send, withTransaction } from '../../db/transaction.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { composeAuditLogs } from '../../audit_logs/auditLogService.js';

// There is no email verification, so a taken address has to be reported: signup reveals which accounts exist.
export const signupUserService = async (req, res) => {
    const { fullName, username, email, password } = req.body;
    const passwordHash = await bcrypt.hash(password, 12);
    return send(res, await withTransaction(async (client) => {
        const user = (await client.query(
            `INSERT INTO users (username, email, password_hash, full_name) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
            [username, email, passwordHash, fullName],
        )).rows[0];
        if (!user) return fail(409, 'ACCOUNT_EXISTS', 'That email address or username is already registered.');
        await composeAuditLogs(auditLog({ userId: user.id, action: 'SIGNUP', tableName: 'users', recordId: user.id, newData: { username } }), client);
        return { status: 201, body: { data: { id: Number(user.id), username, email, fullName } } };
    }));
};
