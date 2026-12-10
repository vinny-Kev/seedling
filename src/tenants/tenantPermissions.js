// What each membership role may do inside its own tenant. There are no account-wide roles: a role in one
// tenant says nothing about any other.
const operator = ['CATALOG_READ', 'INVENTORY_READ', 'STOCK_MOVE'];
const admin = [...operator, 'CATALOG_WRITE', 'STOCK_ADJUST', 'MEMBERS_MANAGE', 'TENANT_MANAGE', 'AUDIT_READ'];

export const TENANT_ROLE_PERMISSIONS = Object.freeze({
    operator: Object.freeze(operator),
    admin: Object.freeze(admin),
});

export const TENANT_ROLES = Object.freeze(Object.keys(TENANT_ROLE_PERMISSIONS));

export const tenantRoleHasPermission = (role, permission) => TENANT_ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
