import express from 'express';
import { sessionAuthMiddleware } from '../../middleware/auth/sessionAuthMiddleware.js';
import { paginationMiddleware } from '../../middleware/fetch/paginationMiddleware.js';
import { requireTenantMember } from '../../middleware/tenant/requireTenantMember.js';
import { getTenantAuditLogs } from '../auditLogService.js';

const router = express.Router();

router.get('/:tenant_id/audit-logs', sessionAuthMiddleware, requireTenantMember('AUDIT_READ'), paginationMiddleware, getTenantAuditLogs);

export default router;
