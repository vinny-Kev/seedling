import express from 'express';
import { sessionAuthMiddleware } from '../../middleware/auth/sessionAuthMiddleware.js';
import { paginationMiddleware } from '../../middleware/fetch/paginationMiddleware.js';
import { requireTenantMember } from '../../middleware/tenant/requireTenantMember.js';
import { stockMovementMiddleware } from '../../middleware/inventory/inventoryMiddleware.js';
import { listStockMovementsService, recordStockMovementService } from '../services/inventoryService.js';

const router = express.Router();

router.post('/:tenant_id/products/:product_id/movements',
    sessionAuthMiddleware,
    requireTenantMember('STOCK_MOVE'),
    stockMovementMiddleware,
    recordStockMovementService,
);

router.get('/:tenant_id/products/:product_id/movements',
    sessionAuthMiddleware,
    requireTenantMember('INVENTORY_READ'),
    paginationMiddleware,
    listStockMovementsService,
);

export default router;
