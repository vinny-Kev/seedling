import { pool } from '../db/pool.js';
import { fail, send, withTransaction } from '../db/transaction.js';
import { auditLog } from '../audit_logs/auditLog.js';
import { composeAuditLogs } from '../audit_logs/auditLogService.js';
import { hasOnlyKeys, parsePositiveId, text } from '../util/validations.js';
import { paginationResult } from '../middleware/fetch/paginationMiddleware.js';
import { resolvePagination } from '../util/pagination/paginationDefaults.js';

const columns = 'id, name, created_at, updated_at';
const view = (row) => ({ id: Number(row.id), name: row.name, createdAt: row.created_at, updatedAt: row.updated_at });
const notFound = () => fail(404, 'CATEGORY_NOT_FOUND', 'Category not found.');
const invalid = () => fail(400, 'INVALID_CATEGORY', 'Provide a name of 1-100 characters.');
const audit = (client, req, action, recordId, oldData, newData) => composeAuditLogs(auditLog({
    userId: req.user.id, tenantId: req.tenant.id, action, tableName: 'categories', recordId, oldData, newData,
}), client);

export const listCategories = async (req, res) => {
    const pagination = resolvePagination(req.pagination);
    const { total } = (await pool.query('SELECT COUNT(*)::int AS total FROM categories WHERE tenant_id = $1', [req.tenant.id])).rows[0];
    const rows = await pool.query(`SELECT ${columns} FROM categories WHERE tenant_id = $1 ORDER BY lower(name), id LIMIT $2 OFFSET $3`,
        [req.tenant.id, pagination.limit, pagination.offset]);
    return res.status(200).json({ data: rows.rows.map(view), pagination: paginationResult(pagination, total, rows.rowCount) });
};

export const createCategory = async (req, res) => {
    const name = text(req.body?.name, 100);
    if (!hasOnlyKeys(req.body, ['name']) || !name) return send(res, invalid());
    return send(res, await withTransaction(async (client) => {
        const row = (await client.query(`INSERT INTO categories (tenant_id, name) VALUES ($1,$2) RETURNING ${columns}`, [req.tenant.id, name])).rows[0];
        await audit(client, req, 'CREATE CATEGORY', row.id, null, { name });
        return { status: 201, body: { data: view(row) } };
    }));
};

export const updateCategory = async (req, res) => {
    const id = parsePositiveId(req.params.category_id);
    const name = text(req.body?.name, 100);
    if (!id) return send(res, notFound());
    if (!hasOnlyKeys(req.body, ['name']) || !name) return send(res, invalid());
    return send(res, await withTransaction(async (client) => {
        const before = (await client.query('SELECT name FROM categories WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [req.tenant.id, id])).rows[0];
        if (!before) return notFound();
        const row = (await client.query(`UPDATE categories SET name = $3, updated_at = now() WHERE tenant_id = $1 AND id = $2 RETURNING ${columns}`,
            [req.tenant.id, id, name])).rows[0];
        await audit(client, req, 'UPDATE CATEGORY', id, { name: before.name }, { name });
        return { status: 200, body: { data: view(row) } };
    }));
};

export const deleteCategory = async (req, res) => {
    const id = parsePositiveId(req.params.category_id);
    if (!id) return send(res, notFound());
    try {
        return send(res, await withTransaction(async (client) => {
            const row = (await client.query('DELETE FROM categories WHERE tenant_id = $1 AND id = $2 RETURNING name', [req.tenant.id, id])).rows[0];
            if (!row) return notFound();
            await audit(client, req, 'DELETE CATEGORY', id, { name: row.name }, null);
            return { status: 204 };
        }));
    } catch (error) {
        // The same foreign key that rejects a foreign category on a product rejects deleting one in use.
        if (error.constraint === 'fk_products_category') return send(res, fail(409, 'CATEGORY_IN_USE', 'Products still use this category.'));
        throw error;
    }
};
