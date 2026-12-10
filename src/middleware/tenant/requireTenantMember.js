import { pool } from '../../db/pool.js';
import { tenantRoleHasPermission } from '../../tenants/tenantPermissions.js';
import { parsePositiveId } from '../../util/validations.js';

// Resolves :tenant_id against the caller's membership. The URL value only selects a
// tenant; authority comes from tenant_members. Non-members get 404 so tenant IDs
// cannot be probed. Services that change membership re-check the caller's role under
// a tenant lock, since this snapshot can be stale.
export const requireTenantMember = (permission = null) => async (req, res, next) => {
    const tenantId = parsePositiveId(req.params.tenant_id);
    if (!tenantId) return res.status(400).json({ error: { code: 'INVALID_TENANT_ID', message: 'A valid tenant ID is required.' } });
    const tenant = (await pool.query(
        `SELECT t.id, t.name, t.slug, t.created_at, t.updated_at, tm.membership_role
         FROM tenants t JOIN tenant_members tm ON tm.tenant_id = t.id AND tm.user_id = $2
         WHERE t.id = $1`,
        [tenantId, req.user.id],
    )).rows[0];
    if (!tenant) return res.status(404).json({ error: { code: 'TENANT_NOT_FOUND', message: 'Tenant not found.' } });
    if (permission && !tenantRoleHasPermission(tenant.membership_role, permission)) {
        return res.status(403).json({ error: { code: 'PERMISSION_REQUIRED', message: 'Your role in this tenant does not allow this action.' } });
    }
    req.tenant = { id: tenantId, name: tenant.name, slug: tenant.slug, membershipRole: tenant.membership_role,
        createdAt: tenant.created_at, updatedAt: tenant.updated_at };
    return next();
};
