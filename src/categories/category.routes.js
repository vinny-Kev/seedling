import express from 'express';
import { sessionAuthMiddleware } from '../middleware/auth/sessionAuthMiddleware.js';
import { paginationMiddleware } from '../middleware/fetch/paginationMiddleware.js';
import { requireTenantMember } from '../middleware/tenant/requireTenantMember.js';
import { createCategory, deleteCategory, listCategories, updateCategory } from './categoryService.js';

const router = express.Router();
const read = [sessionAuthMiddleware, requireTenantMember('CATALOG_READ')];
const write = [sessionAuthMiddleware, requireTenantMember('CATALOG_WRITE')];

router.get('/:tenant_id/categories', ...read, paginationMiddleware, listCategories);
router.post('/:tenant_id/categories', ...write, createCategory);
router.patch('/:tenant_id/categories/:category_id', ...write, updateCategory);
router.delete('/:tenant_id/categories/:category_id', ...write, deleteCategory);

export default router;
