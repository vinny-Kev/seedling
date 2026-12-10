import { pool } from '../db/pool.js';
import { fail, send, withTransaction } from '../db/transaction.js';
import { auditLog } from '../audit_logs/auditLog.js';
import { composeAuditLogs } from '../audit_logs/auditLogService.js';
import { parsePositiveId } from '../util/validations.js';
import { paginationResult } from '../middleware/fetch/paginationMiddleware.js';
import { resolvePagination } from '../util/pagination/paginationDefaults.js';
import { parseProduct } from './productValidation.js';

const select = `SELECT p.id, p.sku, p.name, p.description, p.unit, p.category_id, p.reorder_threshold, p.archived_at,
        p.created_at, p.updated_at, b.quantity FROM products p
    JOIN inventory_balances b ON b.tenant_id = p.tenant_id AND b.product_id = p.id`;

export const presentProduct = (row) => ({
    id: Number(row.id), sku: row.sku, name: row.name, description: row.description, unit: row.unit,
    categoryId: row.category_id === null ? null : Number(row.category_id),
    quantity: row.quantity, reorderThreshold: row.reorder_threshold,
    belowReorder: row.reorder_threshold !== null && row.quantity <= row.reorder_threshold,
    archived: row.archived_at !== null, createdAt: row.created_at, updatedAt: row.updated_at,
});

export const productNotFound = () => fail(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
const invalid = (message) => fail(400, 'INVALID_PRODUCT', message);
const findProduct = async (client, tenantId, id) => (await client.query(`${select} WHERE p.tenant_id = $1 AND p.id = $2`, [tenantId, id])).rows[0];
const audit = (client, req, action, recordId, oldData, newData) => composeAuditLogs(auditLog({
    userId: req.user.id, tenantId: req.tenant.id, action, tableName: 'products', recordId, oldData, newData,
}), client);

// GET /:tenant_id/products ?q= &categoryId= &status=active|archived|all &belowReorder=true
export const listProducts = async (req, res) => {
    const { q, categoryId, status = 'active', belowReorder } = req.query;
    if ((q !== undefined && (typeof q !== 'string' || q.length > 100))
        || (categoryId !== undefined && !(typeof categoryId === 'string' && parsePositiveId(categoryId)))
        || !['active', 'archived', 'all'].includes(status)
        || (belowReorder !== undefined && !['true', 'false'].includes(belowReorder))) {
        return send(res, fail(400, 'INVALID_FILTER', 'Check the q, categoryId, status and belowReorder parameters.'));
    }
    const params = [req.tenant.id];
    const where = ['p.tenant_id = $1'];
    const add = (clause, value) => { params.push(value); where.push(clause.replaceAll('?', `$${params.length}`)); };
    // Escaped so that % and _ typed by a user match literally.
    if (q) add('(p.name ILIKE ? OR p.sku ILIKE ?)', `%${q.replace(/[\\%_]/g, '\\$&')}%`);
    if (categoryId) add('p.category_id = ?', categoryId);
    if (status !== 'all') where.push(`p.archived_at IS ${status === 'active' ? '' : 'NOT '}NULL`);
    if (belowReorder === 'true') where.push('b.quantity <= p.reorder_threshold');

    const pagination = resolvePagination(req.pagination);
    const filter = ` WHERE ${where.join(' AND ')}`;
    const { total } = (await pool.query(`SELECT COUNT(*)::int AS total FROM (${select}${filter}) matches`, params)).rows[0];
    const rows = await pool.query(`${select}${filter} ORDER BY p.created_at DESC, p.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pagination.limit, pagination.offset]);
    return res.status(200).json({ data: rows.rows.map(presentProduct), pagination: paginationResult(pagination, total, rows.rowCount) });
};

export const getProduct = async (req, res) => {
    const id = parsePositiveId(req.params.product_id);
    const row = id && await findProduct(pool, req.tenant.id, id);
    return row ? res.status(200).json({ data: presentProduct(row) }) : send(res, productNotFound());
};

// A product starts at zero stock. Opening stock is recorded as a stock_in movement like any other.
export const createProduct = async (req, res) => {
    const { values, error } = parseProduct(req.body, { partial: false });
    if (error) return send(res, invalid(error));
    return send(res, await withTransaction(async (client) => {
        const { id } = (await client.query(
            `INSERT INTO products (tenant_id, category_id, sku, name, description, unit, reorder_threshold)
             VALUES ($1,$2,$3,$4,$5,COALESCE($6,'unit'),$7) RETURNING id`,
            [req.tenant.id, values.category_id ?? null, values.sku, values.name, values.description ?? null, values.unit ?? null, values.reorder_threshold ?? null],
        )).rows[0];
        await client.query('INSERT INTO inventory_balances (tenant_id, product_id) VALUES ($1,$2)', [req.tenant.id, id]);
        const product = presentProduct(await findProduct(client, req.tenant.id, id));
        await audit(client, req, 'CREATE PRODUCT', id, null, product);
        return { status: 201, body: { data: product } };
    }));
};

export const updateProduct = async (req, res) => {
    const id = parsePositiveId(req.params.product_id);
    if (!id) return send(res, productNotFound());
    const { values, error } = parseProduct(req.body, { partial: true });
    if (error) return send(res, invalid(error));
    const { updatedAt, archived, ...columns } = values;
    return send(res, await withTransaction(async (client) => {
        // The version check runs in SQL against the row this transaction has just locked, so no other writer can
        // slip in between the comparison and the UPDATE. Tolerance of 1 ms: JSON dates carry milliseconds, the
        // column carries microseconds.
        const locked = (await client.query(
            `SELECT ($3::timestamptz IS NULL OR ABS(EXTRACT(EPOCH FROM (updated_at - $3::timestamptz))) < 0.001) AS version_matches
             FROM products WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
            [req.tenant.id, id, updatedAt ?? null],
        )).rows[0];
        if (!locked) return productNotFound();
        if (!locked.version_matches) return fail(409, 'PRODUCT_STALE', 'This product changed since you loaded it. Reload it and try again.');
        const before = presentProduct(await findProduct(client, req.tenant.id, id));
        // Column names come from parseProduct's fixed list, never from the request.
        const params = [req.tenant.id, id];
        const sets = Object.entries(columns).map(([column, value]) => `${column} = $${params.push(value)}`);
        if (archived !== undefined) sets.push(`archived_at = ${archived ? 'COALESCE(archived_at, now())' : 'NULL'}`);
        await client.query(`UPDATE products SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE tenant_id = $1 AND id = $2`, params);
        const product = presentProduct(await findProduct(client, req.tenant.id, id));
        await audit(client, req, 'UPDATE PRODUCT', id, before, product);
        return { status: 200, body: { data: product } };
    }));
};
