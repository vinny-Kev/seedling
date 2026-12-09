// Organization-level permissions derived from the membership role (owner / admin / member).
//
// Effective access to a tenant-scoped action is:
//     the account role grants the permission (legacy / platform accounts, unchanged)
//  OR (account has no role or the default "standard" role) the caller's membership role in THAT tenant
//     grants it (this table). Accounts with any other role are never elevated by their membership.
// So a user who is only a plain member of company B gets exactly the "member" permissions there,
// regardless of any role they hold elsewhere. Routes still verify membership and, where an action is
// owner/admin-only, the exact membership role.
// A plain member holds no inventory permission through membership (R-002): reading stock needs an owner/admin
// membership, or an account role that explicitly holds INVENTORY_READ. Members may still list the branches they reach.
// OPERATIONS_ACCESS lets a member submit and read branch reports, but only for branches explicitly assigned to them
// (operationsCore.reportingReach); a plain member with no assignment sees nothing through it.
const readOnly = ['BRANCH_READ', 'OPERATIONS_ACCESS'];
const manage = ['INVENTORY_READ', 'INVENTORY_CREATE', 'INVENTORY_UPDATE', 'INTEGRATIONS_READ', 'INTEGRATIONS_MANAGE', 'AUDIT_READ',
    'BRANCH_READ', 'BRANCH_MANAGE', 'SALES_READ', 'AUTOMATIONS_READ', 'AUTOMATIONS_MANAGE', 'OPERATIONS_ACCESS', 'OPERATIONS_MANAGE', 'ASSETS_READ', 'ASSETS_MANAGE',
    // Bean Connect: per-person work data. Owners and admins only; the routes also require the owner/admin tenant role.
    'CONNECT_CONTEXT_READ',
    // HR directory (the organization data Bean Connect reads): owners and admins only, like the routes require.
    'HR_DIRECTORY_MANAGE'];
// Enabling/disabling branching and integration branch policy are owner-only.
const ownerOnly = ['BRANCH_SETTINGS'];

export const TENANT_ROLE_PERMISSIONS = Object.freeze({
    member: Object.freeze(readOnly),
    admin: Object.freeze(manage),
    owner: Object.freeze([...manage, ...ownerOnly]),
});

export const tenantRoleHasPermission = (role, permission) => TENANT_ROLE_PERMISSIONS[role]?.includes(permission) ?? false;

// Membership roles a tenant member can hold. Used to validate role changes and to check role lists.
export const TENANT_ROLES = Object.freeze(['owner', 'admin', 'member']);

export const isTenantManager = (role) => role === 'owner' || role === 'admin';
