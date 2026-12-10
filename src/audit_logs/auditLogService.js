import { pool } from '../db/pool.js';
import { paginationResult } from '../middleware/fetch/paginationMiddleware.js';
import { resolvePagination } from '../util/pagination/paginationDefaults.js';

// Pass the transaction's client so the entry commits or rolls back with the change it describes.
export const composeAuditLogs = (entry, client = pool) => client.query(
    `INSERT INTO audit_logs (user_id, tenant_id, action, table_name, record_id, old_data, new_data)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [entry.userId, entry.tenantId, entry.action, entry.tableName, entry.recordId, entry.oldData, entry.newData],
);

export const getTenantAuditLogs = async (req, res) => {
    const pagination = resolvePagination(req.pagination);
    const total = (await pool.query('SELECT COUNT(*)::int AS total FROM audit_logs WHERE tenant_id = $1', [req.tenant.id])).rows[0].total;
    const rows = await pool.query(
        `SELECT id, user_id, action, table_name, record_id, old_data, new_data, created_at
         FROM audit_logs WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [req.tenant.id, pagination.limit, pagination.offset],
    );
    return res.status(200).json({
        data: rows.rows.map((row) => ({
            id: Number(row.id), userId: row.user_id === null ? null : Number(row.user_id), action: row.action, tableName: row.table_name,
            recordId: row.record_id === null ? null : Number(row.record_id), oldData: row.old_data, newData: row.new_data, createdAt: row.created_at,
        })),
        pagination: paginationResult(pagination, total, rows.rowCount),
    });
};
