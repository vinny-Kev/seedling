import { pool } from '../../db/pool.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { composeAuditLogs } from '../../audit_logs/auditLogService.js';
import { breadcrumb, logger } from '../../util/breadcrumb.js';
import { paginationResult } from '../../middleware/fetch/paginationMiddleware.js';
import { BranchError, branchScope, branchingEnabled, guardBranch, loadWritableBranch } from '../../branches/services/branchAccess.js';
import { buildTenantQueryContext, resolvePagination } from '../../utils/index.js';
import { parsePositiveId } from '../../util/validations.js';

// Branch rules (bean-docs/docs/branches/MULTI_BRANCH_ARCHITECTURE.md): with branching off, everything behaves as
// before (branch_id stays NULL). With branching on, stock writes name an active branch the caller may reach,
// and unassigned (NULL-branch) legacy stock is frozen until it is claimed into a branch.
const present = (item, withBranch) => ({
    id: item.id,
    name: item.name,
    sku: item.sku,
    quantity: item.quantity,
    unit: item.unit,
    itemType: item.item_type,
    consumptionPolicy: item.consumption_policy,
    reorderThreshold: item.reorder_threshold ?? null,
    // Only meaningful when a threshold is set; false otherwise.
    belowReorder: item.reorder_threshold !== null && item.reorder_threshold !== undefined && item.quantity <= item.reorder_threshold,
    ...(withBranch && { branchId: item.branch_id === null || item.branch_id === undefined ? null : Number(item.branch_id) }),
    createdAt: item.created_at,
    ...(item.updated_at !== undefined && { updatedAt: item.updated_at }),
});

const itemColumns = 'id, tenant_id, branch_id, name, sku, quantity, unit, item_type, consumption_policy, reorder_threshold, created_at, updated_at';

const recordMovement = (client, { tenantId, branchId, inventoryId, delta, quantityAfter, reason, userId, requestId, movementType = 'adjustment', note = null }) => client.query(
    `INSERT INTO inventory_movements (tenant_id, branch_id, inventory_id, delta, quantity_after, reason, source, actor_user_id, correlation_id, movement_type, note)
     VALUES ($1,$2,$3,$4,$5,$6,'manual',$7,$8,$9,$10)`,
    [tenantId, branchId, inventoryId, delta, quantityAfter, reason, userId, requestId ?? null, movementType, note],
);

const rollbackQuietly = async (client) => {
    if (client) await client.query('ROLLBACK').catch(() => { logger.error('transaction_rollback_failed'); });
};

export const readInventoryService = async (req, res, next) => {
    try {
        breadcrumb('SERVICE_START', 'Reading inventory');

        // Raw input is parsed here, so a malformed branch returns 400 instead of widening to every branch.
        const rawBranch = req.params.branch_id ?? req.query.branchId;
        let branchId = null;
        if (rawBranch !== undefined) {
            branchId = parsePositiveId(String(rawBranch));
            if (!branchId) return res.status(400).json({ error: { code: 'INVALID_BRANCH_ID', message: 'A valid branch ID is required.' } });
        }
        // Always bounded (QA-002): without paging parameters the first page of 20 is returned with its pagination block.
        const ctx = await buildTenantQueryContext({ client: pool, tenantId: req.tenant.id, userId: req.user.id, branchId, pagination: req.pagination });
        const { limit, offset } = ctx;
        const filter = `tenant_id = $1 AND (CASE WHEN $2::boolean THEN true ELSE branch_id = ANY($3::bigint[]) END)
            AND ($4::bigint IS NULL OR branch_id = $4)`;
        const params = [req.tenant.id, ctx.branchFilter.all, ctx.branchFilter.ids, branchId];
        const query = `
            SELECT ${itemColumns}
            FROM inventory
            WHERE ${filter}
            ORDER BY created_at DESC, id DESC
            LIMIT $5 OFFSET $6
        `;
        const result = await pool.query(query, [...params, limit, offset]);
        breadcrumb('DATABASE_COMPLETE', 'Inventory rows read');

        const auditEntry = auditLog({
            userId: req.user.id,
            tenantId: req.tenant.id,
            action: 'READ INVENTORY',
            tableName: 'inventory',
            recordId: null,
            branchId,
            oldData: null,
            newData: { tenantId: req.tenant.id, ...(branchId && { branchId }) },
        })
        try {
            await composeAuditLogs(auditEntry);
        } catch {
            logger.error('audit_write_failed', { action: 'READ INVENTORY' });
        }

        const responseObject = result.rows.map((item) => ({ ...present(item, req.tenant.branchingEnabled), updatedAt: item.updated_at }));

        const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM inventory WHERE ${filter}`, params);
        const total = countResult.rows[0].total;

        return res.status(200).json({
            message: responseObject.length
                ? 'Inventory data retrieved successfully.'
                : 'No inventory data found.',
            data: responseObject,
            pagination: paginationResult(ctx, total, responseObject.length),
        });
    } catch (error) {
        return guardBranch(res, next, error);
    }
};

export const addInvetoryItemService = async (req, res, next) => {
    let client;

    try {
        client = await pool.connect();
        await client.query('BEGIN');

        const { name, sku, quantity, unit, branchId, itemType, consumptionPolicy, reorderThreshold } = req.body;
        const enabled = await branchingEnabled(client, req.tenant.id);
        let branch = null;
        if (branchId !== undefined) {
            if (!enabled) throw new BranchError(409, 'BRANCHING_DISABLED', 'Branching is not enabled for this tenant.');
            branch = await loadWritableBranch(client, { tenantId: req.tenant.id, userId: req.user.id, branchId });
        } else if (enabled) {
            throw new BranchError(400, 'BRANCH_REQUIRED', 'This tenant uses branches: provide the branchId that owns this stock.');
        }

        const result = await client.query(
            `
            INSERT INTO inventory (tenant_id, branch_id, name, sku, quantity, unit, item_type, consumption_policy, reorder_threshold)
            VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'finished_good'), COALESCE($8, 'on_sale'), $9)
            RETURNING ${itemColumns}
            `,
            [req.tenant.id, branch ? branch.id : null, name, sku ?? null, quantity ?? 0, unit ?? 'unit', itemType ?? null, consumptionPolicy ?? null, reorderThreshold ?? null]
        );

        const item = result.rows[0];
        if (!item) {
            throw new Error('Inventory insert returned no item.');
        }
        if (branch && item.quantity !== 0) {
            await recordMovement(client, { tenantId: req.tenant.id, branchId: branch.id, inventoryId: item.id, delta: item.quantity,
                quantityAfter: item.quantity, reason: 'initial_stock', movementType: 'receipt', userId: req.user.id, requestId: req.requestId });
        }

        const auditEntry = auditLog({
            userId: req.user.id,
            tenantId: req.tenant.id,
            action: 'CREATE INVENTORY',
            tableName: 'inventory',
            recordId: item.id,
            branchId: branch ? Number(branch.id) : null,
            oldData: null,
            newData: item,
        })

        await composeAuditLogs(auditEntry, client)
        await client.query('COMMIT');

        return res.status(200).json({ message: 'Inventory data inserted successfully.', data: present(item, enabled) });
    }
    catch (err){
        await rollbackQuietly(client);

        if (err.code === '23505') {
            return res.status(409).json({ message: 'An inventory item with this SKU already exists.' });
        }
        return guardBranch(res, next, err);
    }
    finally{
        client?.release();
    }
};


export const updateInventoryItemService = async (req, res, next) => {
    let client;

    try {
        client = await pool.connect();
        await client.query('BEGIN');

        const { name, sku, quantity, unit, branchId, itemType, consumptionPolicy, reorderThreshold, updatedAt } = req.body;

        // The version check runs in SQL against the row this transaction has just locked, so no sale or other
        // writer can slip in between the comparison and the UPDATE. Tolerance of 1 ms: JSON dates carry
        // milliseconds, the column carries microseconds.
        const existingResult = await client.query(
            `
            SELECT ${itemColumns},
                   ($3::timestamptz IS NULL OR ABS(EXTRACT(EPOCH FROM (updated_at - $3::timestamptz))) < 0.001) AS version_matches
            FROM inventory
            WHERE id = $1 AND tenant_id = $2
            FOR UPDATE
            `,
            [req.params.id, req.tenant.id, updatedAt ?? null]
        );

        const { version_matches: versionMatches, ...oldItem } = existingResult.rows[0] ?? {};
        if (!existingResult.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Inventory item not found.' });
        }

        const enabled = await branchingEnabled(client, req.tenant.id);
        let branch = null;
        if (oldItem.branch_id !== null) {
            if (!enabled) throw new BranchError(409, 'BRANCHING_DISABLED', 'This stock belongs to a branch and branching is disabled.');
            if (branchId !== undefined && Number(branchId) !== Number(oldItem.branch_id)) {
                throw new BranchError(400, 'BRANCH_IMMUTABLE', 'Stock cannot be moved to another branch by editing it.');
            }
            try {
                branch = await loadWritableBranch(client, { tenantId: req.tenant.id, userId: req.user.id, branchId: oldItem.branch_id });
            } catch (error) {
                if (error.code === 'BRANCH_NOT_FOUND') {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ message: 'Inventory item not found.' });
                }
                throw error;
            }
        } else {
            if (branchId !== undefined) {
                throw new BranchError(400, 'BRANCH_ASSIGNMENT_NOT_ALLOWED', 'Use the claim-inventory endpoint to assign unassigned stock to a branch.');
            }
            if (enabled) {
                const scope = await branchScope(client, req.tenant.id, req.user.id);
                if (!scope.all) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ message: 'Inventory item not found.' });
                }
                throw new BranchError(409, 'BRANCH_REQUIRED', 'Unassigned stock is frozen while branching is enabled: assign it to a branch first.');
            }
        }

        // Checked after the branch rules so a caller outside the item's reach still gets 404, never a conflict.
        if (!versionMatches) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: { code: 'INVENTORY_STALE', requestId: req.requestId,
                message: 'This item changed since you loaded it (for example a sale was recorded). Reload it and try again.' } });
        }

        const result = await client.query(
            `
            UPDATE inventory
            SET name = $1,
                sku = $2,
                quantity = $3,
                unit = $4,
                -- Classification is optional on update: omitted fields keep their value (older clients send none).
                item_type = COALESCE($7, item_type),
                -- An item that stops being non-stock without naming a policy goes back to the default instead of
                -- silently keeping 'none' (which would mean its sales never deduct stock).
                consumption_policy = CASE WHEN $8::text IS NOT NULL THEN $8::text
                    WHEN $7::text IS NOT NULL AND $7::text <> 'non_stock' AND item_type = 'non_stock' THEN 'on_sale'
                    ELSE consumption_policy END,
                reorder_threshold = CASE WHEN $9::boolean THEN $10::integer ELSE reorder_threshold END,
                updated_at = NOW()
            WHERE id = $5 AND tenant_id = $6
            RETURNING ${itemColumns}
            `,
            [name, sku ?? null, quantity ?? 0, unit ?? 'unit', req.params.id, req.tenant.id, itemType ?? null, consumptionPolicy ?? null,
                reorderThreshold !== undefined, reorderThreshold ?? null]
        );

        const item = result.rows[0];
        if (!item) {
            throw new Error('Inventory update returned no item.');
        }
        if (branch && item.quantity !== oldItem.quantity) {
            await recordMovement(client, { tenantId: req.tenant.id, branchId: branch.id, inventoryId: item.id,
                delta: item.quantity - oldItem.quantity, quantityAfter: item.quantity, reason: 'manual_adjustment',
                userId: req.user.id, requestId: req.requestId });
        }

        const auditEntry = auditLog({
            userId: req.user.id,
            tenantId: req.tenant.id,
            action: 'UPDATE INVENTORY',
            tableName: 'inventory',
            recordId: item.id,
            branchId: branch ? Number(branch.id) : null,
            oldData: oldItem,
            newData: item,
        })
        await composeAuditLogs(auditEntry, client)
        await client.query('COMMIT');

        return res.status(200).json({ message: 'Inventory item updated successfully.', data: present(item, enabled) });
    }
    catch (err){
        await rollbackQuietly(client);

        if (err.code === '23505') {
            return res.status(409).json({ message: 'Another inventory item already uses this SKU.' });
        }

        return guardBranch(res, next, err);
    }
    finally{
        client?.release();
    }
}

// ---- Stock movements: the ledger is the record of WHY a quantity changed ------------------------------------
// receipt adds stock (goods received); issue and waste remove it (manual or periodic consumption, spoilage);
// count sets the quantity to what was physically counted and records the difference. Quantity and ledger row
// commit together. Only branch-owned stock has a ledger (inventory_movements requires a branch).
const MOVEMENT_REASON = { receipt: 'goods_received', issue: 'manual_issue', waste: 'waste', count: 'stock_count' };

const loadLedgerItem = async (client, req, lock = '') => {
    const item = (await client.query(`SELECT ${itemColumns} FROM inventory WHERE id = $1 AND tenant_id = $2 ${lock}`, [req.params.id, req.tenant.id])).rows[0];
    const scope = item ? await branchScope(client, req.tenant.id, req.user.id) : null;
    // Another tenant's item, a missing one and one outside the caller's branch reach are indistinguishable.
    if (!item || (!scope.all && (item.branch_id === null || !scope.ids.includes(Number(item.branch_id))))) return null;
    return item;
};

// POST /inventory/tenants/:tenant_id/items/:id/movements { type, quantity, note? }
export const recordStockMovementService = async (req, res, next) => {
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const { type, quantity, note } = req.body;
        const item = await loadLedgerItem(client, req, 'FOR UPDATE');
        if (!item) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Inventory item not found.' }); }
        if (item.branch_id === null) throw new BranchError(409, 'BRANCH_REQUIRED', 'Stock movements are recorded for branch-owned stock: assign this item to a branch first.');
        const branch = await loadWritableBranch(client, { tenantId: req.tenant.id, userId: req.user.id, branchId: item.branch_id });
        if (item.consumption_policy === 'none') throw new BranchError(409, 'ITEM_NOT_STOCKED', 'This item is not stock-tracked, so it has no quantity to move.');
        const delta = type === 'receipt' ? quantity : type === 'count' ? quantity - item.quantity : -quantity;
        const quantityAfter = item.quantity + delta;
        if (quantityAfter < 0) throw new BranchError(409, 'INSUFFICIENT_STOCK', `Only ${item.quantity} in stock.`);
        if (quantityAfter > 2147483647) throw new BranchError(400, 'INVALID_QUANTITY', 'The resulting quantity is too large.');
        const updated = (await client.query(`UPDATE inventory SET quantity = $1, updated_at = NOW() WHERE id = $2 RETURNING ${itemColumns}`, [quantityAfter, item.id])).rows[0];
        // A count that matches the books is still recorded: it is evidence the stock was checked.
        await recordMovement(client, { tenantId: req.tenant.id, branchId: branch.id, inventoryId: item.id, delta, quantityAfter,
            reason: MOVEMENT_REASON[type], movementType: type, note: note ?? null, userId: req.user.id, requestId: req.requestId });
        await composeAuditLogs(auditLog({ userId: req.user.id, tenantId: req.tenant.id, action: 'RECORD STOCK MOVEMENT', tableName: 'inventory_movements',
            recordId: item.id, branchId: Number(branch.id), oldData: { quantity: item.quantity }, newData: { type, delta, quantity: quantityAfter } }), client);
        await client.query('COMMIT');
        return res.status(201).json({ message: 'Stock movement recorded.', data: { item: present(updated, true), movement: { type, delta, quantityAfter } } });
    } catch (err) {
        await rollbackQuietly(client);
        if (err.code === 'BRANCH_NOT_FOUND') return res.status(404).json({ message: 'Inventory item not found.' });
        return guardBranch(res, next, err);
    } finally { client?.release(); }
};

// GET /inventory/tenants/:tenant_id/items/:id/movements: the item's history, newest first.
export const listStockMovementsService = async (req, res, next) => {
    try {
        const item = await loadLedgerItem(pool, req);
        if (!item) return res.status(404).json({ message: 'Inventory item not found.' });
        const page = resolvePagination(req.pagination);
        const total = (await pool.query('SELECT COUNT(*)::int AS total FROM inventory_movements WHERE inventory_id = $1 AND tenant_id = $2', [item.id, req.tenant.id])).rows[0].total;
        const rows = await pool.query(
            `SELECT m.id, m.delta, m.quantity_after, m.reason, m.source, m.movement_type, m.note, m.created_at, COALESCE(u.full_name, u.username) AS actor
             FROM inventory_movements m LEFT JOIN users u ON u.id = m.actor_user_id
             WHERE m.inventory_id = $1 AND m.tenant_id = $2 ORDER BY m.created_at DESC, m.id DESC LIMIT $3 OFFSET $4`,
            [item.id, req.tenant.id, page.limit, page.offset]);
        return res.status(200).json({
            message: rows.rowCount ? 'Stock movements retrieved successfully.' : 'No stock movements recorded for this item.',
            data: rows.rows.map((row) => ({ id: Number(row.id), type: row.movement_type, delta: row.delta, quantityAfter: row.quantity_after,
                reason: row.reason, source: row.source, note: row.note, actor: row.actor, createdAt: row.created_at })),
            item: present(item, true), pagination: paginationResult(page, total, rows.rowCount),
        });
    } catch (error) { return guardBranch(res, next, error); }
};
