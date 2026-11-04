import { pool } from '../db/pool.js';
import { breadcrumb } from '../util/breadcrumb.js';
import { paginationResult } from '../middleware/fetch/paginationMiddleware.js';

export const composeAuditLogs = async (
    auditLog, client = pool
) => {
    breadcrumb('AUDIT_WRITE', `Recording ${auditLog.action}`);
    await client.query(
        `INSERT INTO audit_logs (
            user_id,
            tenant_id,
            action,
            table_name,
            record_id,
            old_data,
            new_data,
            created_at,
            branch_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
            auditLog.userId,
            auditLog.tenantId,
            auditLog.action,
            auditLog.tableName,
            auditLog.recordId,
            auditLog.oldData,
            auditLog.newData,
            auditLog.created_at,
            auditLog.branchId ?? null
        ]
        );

    return true;
}

// Several audit entries in one statement (same columns as composeAuditLogs), for set-based operations
// that would otherwise insert one row per loop iteration.
export const composeAuditLogsBatch = async (auditLogs, client = pool) => {
    if (!auditLogs.length) return true;
    breadcrumb('AUDIT_WRITE', `Recording ${auditLogs.length} audit entries`);
    const column = (pick) => auditLogs.map(pick);
    const json = (value) => (value === null || value === undefined ? null : JSON.stringify(value));
    await client.query(
        `INSERT INTO audit_logs (user_id, tenant_id, action, table_name, record_id, old_data, new_data, created_at, branch_id)
         SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::varchar[], $4::varchar[], $5::bigint[], $6::jsonb[], $7::jsonb[], $8::timestamptz[], $9::bigint[])`,
        [column((entry) => entry.userId), column((entry) => entry.tenantId), column((entry) => entry.action),
            column((entry) => entry.tableName), column((entry) => entry.recordId), column((entry) => json(entry.oldData)),
            column((entry) => json(entry.newData)), column((entry) => entry.created_at), column((entry) => entry.branchId ?? null)],
    );
    return true;
};

const listAuditLogs =({ tenantScoped }) => async (req, res, next) => {
    try {
        breadcrumb('SERVICE_START', 'Retrieving audit logs');

        const pagination = req.pagination;
        const hasPagination = Boolean(pagination);
        const { limit, offset } = pagination ?? {};
        const where = tenantScoped ? 'WHERE tenant_id = $1' : '';
        const scope = tenantScoped ? [req.tenant.id] : [];

        const query = `
            SELECT id, user_id, tenant_id, action, table_name, record_id, old_data, new_data, created_at
            FROM audit_logs
            ${where}
            ORDER BY created_at DESC, id DESC
            ${hasPagination ? `LIMIT $${scope.length + 1} OFFSET $${scope.length + 2}` : ''}
        `;
        const result = await pool.query(query, hasPagination ? [...scope, limit, offset] : scope);

        const responseObject = result.rows.map(item => ({
            id: item.id,
            userId: item.user_id,
            tenantId: item.tenant_id,
            action: item.action,
            tableName: item.table_name,
            recordId: item.record_id,
            oldData: item.old_data,
            newData: item.new_data,
            createdAt: item.created_at,
        }))
        const message = responseObject.length ? 'Audit logs retrieved successfully.' : 'No audit logs found.';

        if (hasPagination) {
            const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM audit_logs ${where}`, scope);
            const total = countResult.rows[0].total;

            return res.status(200).json({
                message,
                data: responseObject,
                pagination: paginationResult(pagination, total, responseObject.length),
            });
        }

        return res.status(200).json({ message, data: responseObject });
    } catch (error) {
        return next(error);
    }
}

export const getAuditLogs = listAuditLogs({ tenantScoped: false });
export const getTenantAuditLogs = listAuditLogs({ tenantScoped: true });
