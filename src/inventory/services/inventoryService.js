import { pool } from '../../db/pool.js';
import { fail, send, withTransaction } from '../../db/transaction.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { composeAuditLogs } from '../../audit_logs/auditLogService.js';
import { beginIdempotent, finishIdempotent, hashRequest, hasMalformedIdempotencyKey, malformedKey, readIdempotencyKey } from '../../identity/idempotency.js';
import { paginationResult } from '../../middleware/fetch/paginationMiddleware.js';
import { resolvePagination } from '../../util/pagination/paginationDefaults.js';
import { parsePositiveId } from '../../util/validations.js';
import { productNotFound } from '../../products/productService.js';

const maxQuantity = 2147483647;

const movementColumns = 'id, movement_type, delta, quantity_after, reason, actor_user_id, created_at';

const movementView = (row) => ({
    id: Number(row.id), type: row.movement_type, delta: row.delta, quantityAfter: row.quantity_after, reason: row.reason,
    actorUserId: Number(row.actor_user_id), createdAt: row.created_at,
});

// POST /:tenant_id/products/:product_id/movements
// The only code path that changes a quantity. Balance, movement and audit entry commit together or not at all.
export const recordStockMovementService = async (req, res) => {
    const productId = parsePositiveId(req.params.product_id);
    if (!productId) return send(res, productNotFound());
    if (hasMalformedIdempotencyKey(req)) return send(res, malformedKey());
    const { type, quantity, reason } = req.body;

    return send(res, await withTransaction(async (client) => {
        // A retried request with the same key replays the first response instead of moving stock twice.
        const key = readIdempotencyKey(req);
        const idempotency = { userId: req.user.id, scope: `movement:${req.tenant.id}:${productId}`, key };
        if (key) {
            const state = await beginIdempotent(client, { ...idempotency, requestHash: hashRequest(req.body) });
            if (state.replay) return state.replay;
            if (state.conflict) return fail(state.conflict.status, state.conflict.code, state.conflict.message);
        }

        // Row lock: concurrent movements of one product queue here, and each reads the quantity the previous one left.
        const item = (await client.query(
            `SELECT b.quantity, p.archived_at FROM inventory_balances b
             JOIN products p ON p.tenant_id = b.tenant_id AND p.id = b.product_id
             WHERE b.tenant_id = $1 AND b.product_id = $2 FOR UPDATE`,
            [req.tenant.id, productId],
        )).rows[0];
        // Another tenant's product and a missing one are indistinguishable.
        if (!item) return productNotFound();
        if (item.archived_at) return fail(409, 'PRODUCT_ARCHIVED', 'Restore this product before moving its stock.');

        const delta = type === 'stock_in' ? quantity : type === 'stock_out' ? -quantity : quantity - item.quantity;
        const quantityAfter = item.quantity + delta;
        if (quantityAfter < 0) return fail(409, 'INSUFFICIENT_STOCK', `Only ${item.quantity} in stock.`);
        if (quantityAfter > maxQuantity) return fail(400, 'INVALID_MOVEMENT', 'The resulting quantity is too large.');

        await client.query('UPDATE inventory_balances SET quantity = $3, updated_at = now() WHERE tenant_id = $1 AND product_id = $2',
            [req.tenant.id, productId, quantityAfter]);
        // An adjustment that matches the books (delta 0) is still recorded: it is evidence the stock was counted.
        const movement = (await client.query(
            `INSERT INTO inventory_movements (tenant_id, product_id, movement_type, delta, quantity_after, reason, actor_user_id, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${movementColumns}`,
            [req.tenant.id, productId, type, delta, quantityAfter, reason, req.user.id, req.requestId],
        )).rows[0];
        await composeAuditLogs(auditLog({ userId: req.user.id, tenantId: req.tenant.id, action: 'RECORD STOCK MOVEMENT', tableName: 'inventory_movements',
            recordId: movement.id, oldData: { productId, quantity: item.quantity }, newData: { productId, type, delta, quantity: quantityAfter, reason } }), client);

        const body = { data: movementView(movement) };
        if (key) await finishIdempotent(client, idempotency, 201, body);
        return { status: 201, body };
    }));
};

// GET /:tenant_id/products/:product_id/movements: the product's history, newest first. Ids are assigned under the row lock, so
// id order is ledger order; created_at is the transaction's start time and is not.
export const listStockMovementsService = async (req, res) => {
    const productId = parsePositiveId(req.params.product_id);
    const exists = productId && (await pool.query('SELECT 1 FROM products WHERE tenant_id = $1 AND id = $2', [req.tenant.id, productId])).rowCount;
    if (!exists) return send(res, productNotFound());
    const page = resolvePagination(req.pagination);
    const params = [req.tenant.id, productId];
    const { total } = (await pool.query('SELECT COUNT(*)::int AS total FROM inventory_movements WHERE tenant_id = $1 AND product_id = $2', params)).rows[0];
    const rows = await pool.query(
        `SELECT m.id, m.movement_type, m.delta, m.quantity_after, m.reason, m.actor_user_id, m.created_at, u.full_name AS actor FROM inventory_movements m JOIN users u ON u.id = m.actor_user_id
         WHERE m.tenant_id = $1 AND m.product_id = $2 ORDER BY m.id DESC LIMIT $3 OFFSET $4`,
        [...params, page.limit, page.offset]);
    return res.status(200).json({
        data: rows.rows.map((row) => ({ ...movementView(row), actor: row.actor })),
        pagination: paginationResult(page, total, rows.rowCount),
    });
};
