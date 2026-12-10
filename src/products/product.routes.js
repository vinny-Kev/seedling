import express from 'express';
import { sessionAuthMiddleware } from '../middleware/auth/sessionAuthMiddleware.js';
import { paginationMiddleware } from '../middleware/fetch/paginationMiddleware.js';
import { requireTenantMember } from '../middleware/tenant/requireTenantMember.js';
import { createProduct, getProduct, listProducts, updateProduct } from './productService.js';

const router = express.Router();
const read = [sessionAuthMiddleware, requireTenantMember('CATALOG_READ')];
const write = [sessionAuthMiddleware, requireTenantMember('CATALOG_WRITE')];

router.get('/:tenant_id/products', ...read, paginationMiddleware, listProducts);
router.post('/:tenant_id/products', ...write, createProduct);
router.get('/:tenant_id/products/:product_id', ...read, getProduct);
router.patch('/:tenant_id/products/:product_id', ...write, updateProduct);

export default router;
