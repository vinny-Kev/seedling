// Tenant membership reads shared by middleware and services. Pure data access: the caller decides what the role
// means. Pass a pool or a client; a client keeps the read inside the caller's transaction.

// The caller's role in a tenant that has not been deleted, or null.
// Used when the tenant ID comes from a query or body rather than the route, so requireTenantMember can't run.
export const findMembershipRole = async (client, tenantId, userId) => (await client.query(
    `SELECT tm.membership_role FROM tenant_members tm JOIN tenants t ON t.id=tm.tenant_id
     WHERE tm.tenant_id=$1 AND tm.user_id=$2 AND t.status<>'deleted'`, [tenantId, userId],
)).rows[0]?.membership_role ?? null;
