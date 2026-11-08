import { pool } from '../../db/pool.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { composeAuditLogs } from '../../audit_logs/auditLogService.js';
import { breadcrumb, logger } from '../../util/breadcrumb.js';
import { paginationResult } from '../../middleware/fetch/paginationMiddleware.js';
import { BranchError, branchScope, branchingEnabled, guardBranch, loadWritableBranch } from '../../branches/services/branchAccess.js';
import { buildTenantQueryContext } from '../../utils/index.js';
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
    ...(withBranch && { branchId: item.branch_id === null || item.branch_id === undefined ? null : Number(item.branch_id) }),
    createdAt: item.created_at,
    ...(item.updated_at !== undefined && { updatedAt: item.updated_at }),
});

const recordMovement = (client, { tenantId, branchId, inventoryId, delta, quantityAfter, reason, userId, requestId }) => client.query(
    `INSERT INTO inventory_movements (tenant_id, branch_id, inventory_id, delta, quantity_after, reason, source, actor_user_id, correlation_id)
     VALUES ($1,$2,$3,$4,$5,$6,'manual',$7,$8)`,
    [tenantId, branchId, inventoryId, delta, quantityAfter, reason, userId, requestId ?? null],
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
            SELECT id, name, sku, quantity, unit, branch_id, created_at, updated_at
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

        const { name, sku, quantity, unit, branchId } = req.body;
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
            INSERT INTO inventory (tenant_id, branch_id, name, sku, quantity, unit)
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id, tenant_id, branch_id, name, sku, quantity, unit, created_at
            `,
            [req.tenant.id, branch ? branch.id : null, name, sku ?? null, quantity ?? 0, unit ?? 'unit']
        );

        const item = result.rows[0];
        if (!item) {
            throw new Error('Inventory insert returned no item.');
        }
        if (branch && item.quantity !== 0) {
            await recordMovement(client, { tenantId: req.tenant.id, branchId: branch.id, inventoryId: item.id, delta: item.quantity,
                quantityAfter: item.quantity, reason: 'initial_stock', userId: req.user.id, requestId: req.requestId });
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

        const { name, sku, quantity, unit, branchId, updatedAt } = req.body;

        // The version check runs in SQL against the row this transaction has just locked, so no sale or other
        // writer can slip in between the comparison and the UPDATE. Tolerance of 1 ms: JSON dates carry
        // milliseconds, the column carries microseconds.
        const existingResult = await client.query(
            `
            SELECT id, tenant_id, branch_id, name, sku, quantity, unit, created_at, updated_at,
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
                updated_at = NOW()
            WHERE id = $5 AND tenant_id = $6
            RETURNING id, tenant_id, branch_id, name, sku, quantity, unit, created_at, updated_at
            `,
            [name, sku ?? null, quantity ?? 0, unit ?? 'unit', req.params.id, req.tenant.id]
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
