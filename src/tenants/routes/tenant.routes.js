import express from 'express';
import { sessionAuthMiddleware } from '../../middleware/auth/sessionAuthMiddleware.js';
import { memberAddLimiter, tenantCreationLimiter } from '../../middleware/auth/rateLimitMiddleware.js';
import { paginationMiddleware } from '../../middleware/fetch/paginationMiddleware.js';
import { requireTenantMember } from '../../middleware/tenant/requireTenantMember.js';
import { createTenant, getTenant, listMyTenants, updateTenant } from '../services/tenantService.js';
import { addTenantMember, listTenantMembers, removeTenantMember, updateTenantMemberRole } from '../services/tenantMemberService.js';

const router = express.Router();

router.get('/', sessionAuthMiddleware, listMyTenants);
router.post('/', sessionAuthMiddleware, tenantCreationLimiter, createTenant);

// Tenant-scoped routes: authority comes from the caller's tenant_members role.
router.get('/:tenant_id', sessionAuthMiddleware, requireTenantMember(), getTenant);
router.patch('/:tenant_id', sessionAuthMiddleware, requireTenantMember('TENANT_MANAGE'), updateTenant);
router.get('/:tenant_id/members', sessionAuthMiddleware, requireTenantMember('MEMBERS_MANAGE'), paginationMiddleware, listTenantMembers);
router.post('/:tenant_id/members', sessionAuthMiddleware, requireTenantMember('MEMBERS_MANAGE'), memberAddLimiter, addTenantMember);
router.patch('/:tenant_id/members/:user_id', sessionAuthMiddleware, requireTenantMember('MEMBERS_MANAGE'), updateTenantMemberRole);
// No permission here: any member may remove themself. The service checks everything else.
router.delete('/:tenant_id/members/:user_id', sessionAuthMiddleware, requireTenantMember(), removeTenantMember);

export default router;
