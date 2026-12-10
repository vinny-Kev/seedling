import { pool } from '../../db/pool.js';
import { fail, send, withTransaction } from '../../db/transaction.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { composeAuditLogs } from '../../audit_logs/auditLogService.js';
import { compareToPattern, hasOnlyKeys, parsePositiveId } from '../../util/validations.js';
import { TENANT_ROLES, tenantRoleHasPermission } from '../tenantPermissions.js';
import { paginationResult } from '../../middleware/fetch/paginationMiddleware.js';
import { resolvePagination } from '../../util/pagination/paginationDefaults.js';

// Membership rules
// - admin: add members, change another member's role, remove any member.
// - operator: no membership changes, but may leave.
// - Nobody can change their own role, and a tenant always keeps at least one admin.

const memberView = (row) => ({
    userId: Number(row.user_id), username: row.username, email: row.email, membershipRole: row.membership_role,
    joinedAt: row.joined_at, accountStatus: row.is_disabled ? 'disabled' : 'active',
});
const memberQuery = `SELECT tm.user_id, u.username, u.email, u.is_disabled, tm.membership_role, tm.created_at AS joined_at
    FROM tenant_members tm JOIN users u ON u.id = tm.user_id WHERE tm.tenant_id = $1`;
const findMember = async (client, tenantId, userId) => (await client.query(`${memberQuery} AND tm.user_id = $2`, [tenantId, userId])).rows[0];

// Runs a membership change with the tenant row locked and the caller's role re-read under the lock, so two
// admins acting on each other at the same moment cannot leave the tenant without one.
const withLockedTenant = (req, work) => withTransaction(async (client) => {
    await client.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [req.tenant.id]);
    const actor = await findMember(client, req.tenant.id, req.user.id);
    return actor ? work(client, actor.membership_role) : fail(404, 'TENANT_NOT_FOUND', 'Tenant not found.');
});

const forbidden = () => fail(403, 'PERMISSION_REQUIRED', 'Your role in this tenant does not allow this action.');
const notFound = () => fail(404, 'MEMBER_NOT_FOUND', 'Member not found.');
const invalidUser = () => fail(400, 'INVALID_USER_ID', 'A valid user ID is required.');

const audit = (client, req, action, targetUserId, oldRole, newRole) => composeAuditLogs(auditLog({
    userId: req.user.id, tenantId: req.tenant.id, action, tableName: 'tenant_members', recordId: targetUserId,
    oldData: oldRole ? { userId: targetUserId, membershipRole: oldRole } : null,
    newData: newRole ? { userId: targetUserId, membershipRole: newRole } : null,
}), client);

export const listTenantMembers = async (req, res) => {
    const pagination = resolvePagination(req.pagination);
    const { total } = (await pool.query('SELECT COUNT(*)::int AS total FROM tenant_members WHERE tenant_id = $1', [req.tenant.id])).rows[0];
    const rows = await pool.query(`${memberQuery} ORDER BY tm.created_at, tm.user_id LIMIT $2 OFFSET $3`,
        [req.tenant.id, pagination.limit, pagination.offset]);
    return res.status(200).json({ data: rows.rows.map(memberView), pagination: paginationResult(pagination, total, rows.rowCount) });
};

export const addTenantMember = async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const role = req.body?.role ?? 'operator';
    if (!hasOnlyKeys(req.body, ['email', 'role']) || email.length > 254 || !compareToPattern(email, 'email') || !TENANT_ROLES.includes(role)) {
        return send(res, fail(400, 'INVALID_MEMBER', 'Provide the email of an existing account and an optional role (admin or operator).'));
    }
    return send(res, await withLockedTenant(req, async (client, actorRole) => {
        if (!tenantRoleHasPermission(actorRole, 'MEMBERS_MANAGE')) return forbidden();
        const user = (await client.query('SELECT id FROM users WHERE lower(email) = $1 AND is_disabled = false', [email])).rows[0];
        if (!user) return fail(404, 'USER_NOT_FOUND', 'No active account has that email address.');
        const inserted = await client.query(
            `INSERT INTO tenant_members (tenant_id, user_id, membership_role) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
            [req.tenant.id, user.id, role]);
        if (!inserted.rowCount) return fail(409, 'ALREADY_MEMBER', 'That account is already a member of this tenant.');
        await audit(client, req, 'ADD TENANT MEMBER', Number(user.id), null, role);
        return { status: 201, body: { data: memberView(await findMember(client, req.tenant.id, user.id)) } };
    }));
};

export const updateTenantMemberRole = async (req, res) => {
    const userId = parsePositiveId(req.params.user_id);
    if (!userId) return send(res, invalidUser());
    const role = req.body?.role;
    if (!hasOnlyKeys(req.body, ['role']) || !TENANT_ROLES.includes(role)) {
        return send(res, fail(400, 'INVALID_ROLE_CHANGE', 'Provide a role (admin or operator).'));
    }
    return send(res, await withLockedTenant(req, async (client, actorRole) => {
        if (!tenantRoleHasPermission(actorRole, 'MEMBERS_MANAGE')) return forbidden();
        // The caller stays an admin, so demoting someone else can never remove the last one.
        if (userId === Number(req.user.id)) return fail(403, 'CANNOT_CHANGE_OWN_ROLE', 'You cannot change your own role.');
        const target = await findMember(client, req.tenant.id, userId);
        if (!target) return notFound();
        if (target.membership_role !== role) {
            await client.query('UPDATE tenant_members SET membership_role = $3 WHERE tenant_id = $1 AND user_id = $2', [req.tenant.id, userId, role]);
            await audit(client, req, 'UPDATE TENANT MEMBER ROLE', userId, target.membership_role, role);
        }
        return { status: 200, body: { data: memberView(await findMember(client, req.tenant.id, userId)) } };
    }));
};

export const removeTenantMember = async (req, res) => {
    const userId = parsePositiveId(req.params.user_id);
    if (!userId) return send(res, invalidUser());
    return send(res, await withLockedTenant(req, async (client, actorRole) => {
        if (userId !== Number(req.user.id) && !tenantRoleHasPermission(actorRole, 'MEMBERS_MANAGE')) return forbidden();
        const target = await findMember(client, req.tenant.id, userId);
        if (!target) return notFound();
        if (target.membership_role === 'admin') {
            const others = await client.query(
                `SELECT 1 FROM tenant_members tm JOIN users u ON u.id = tm.user_id
                 WHERE tm.tenant_id = $1 AND tm.user_id <> $2 AND tm.membership_role = 'admin' AND u.is_disabled = false`,
                [req.tenant.id, userId]);
            if (!others.rowCount) return fail(409, 'LAST_ADMIN', 'A tenant must keep at least one admin. Promote another member first.');
        }
        await client.query('DELETE FROM tenant_members WHERE tenant_id = $1 AND user_id = $2', [req.tenant.id, userId]);
        await audit(client, req, 'REMOVE TENANT MEMBER', userId, target.membership_role, null);
        return { status: 204 };
    }));
};
