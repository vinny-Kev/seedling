import { BranchError, branchScope, loadAccessibleBranch } from '../../branches/services/branchAccess.js';
import { resolvePagination } from '../pagination/paginationDefaults.js';

// Internal service helper: resolves what a tenant-scoped read may touch, from explicit values only.
// It never reads req or res. Callers parse and validate raw input first (HTTP concerns stay in the service).
//
// Returns:
//   scope       { all, ids }  the caller's branch reach, exactly as branchScope() reports it
//   branchFilter  { all, ids }  the same reach with ids guaranteed to be an array, for SQL parameters
//   branchId    the validated requested branch, or null for "no branch filter"
//   page, limit, offset  bounded pagination (defaults from DEFAULT_PAGINATION); ctx can be passed to paginationResult
//
// Security: a missing or non-member scope is { all: false, ids: [] }, which matches no rows in SQL. It is never
// treated as unrestricted. Only `all: true` widens reach, and only branchScope() can set it.
//
// Throws BranchError (404 BRANCH_NOT_FOUND) for a branch that is unknown, in another tenant, or outside the
// caller's reach. Those cases are indistinguishable on purpose.
export const buildTenantQueryContext = async ({ client, tenantId, userId, branchId = null, pagination }) => {
    if (branchId !== null && (!Number.isSafeInteger(branchId) || branchId <= 0)) {
        throw new BranchError(400, 'INVALID_BRANCH_ID', 'A valid branch ID is required.');
    }
    const scope = await branchScope(client, tenantId, userId);
    if (branchId !== null) await loadAccessibleBranch(client, { tenantId, userId, branchId });
    const { page, limit, offset } = resolvePagination(pagination);
    return {
        tenantId,
        userId,
        scope,
        branchFilter: { all: scope.all, ids: scope.ids ?? [] },
        branchId,
        page,
        limit,
        offset,
    };
};
