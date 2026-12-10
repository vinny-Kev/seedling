import { pool } from '../../db/pool.js';
import { fail, send, withTransaction } from '../../db/transaction.js';
import { auditLog } from '../../audit_logs/auditLog.js';
import { composeAuditLogs } from '../../audit_logs/auditLogService.js';
import { compareToPattern, hasOnlyKeys, text } from '../../util/validations.js';
import { beginIdempotent, finishIdempotent, hashRequest, hasMalformedIdempotencyKey, malformedKey, readIdempotencyKey } from '../../identity/idempotency.js';

const view = (row, membershipRole) => ({ id: Number(row.id), name: row.name, slug: row.slug, membershipRole, createdAt: row.created_at, updatedAt: row.updated_at });

// Any signed-in account may create an organization and becomes its admin.
export const createTenant = async (req, res) => {
    const name = text(req.body?.name, 255);
    const slug = text(req.body?.slug, 100, { min: 3 });
    if (!hasOnlyKeys(req.body, ['name', 'slug']) || !name || !slug || !compareToPattern(slug, 'slug')) {
        return send(res, fail(400, 'INVALID_TENANT', 'Provide a name (1-255 characters) and a lowercase slug (3-100 characters, letters, digits and single hyphens).'));
    }
    if (hasMalformedIdempotencyKey(req)) return send(res, malformedKey());
    return send(res, await withTransaction(async (client) => {
        // A retried submission (same Idempotency-Key) replays the first response instead of creating a second company.
        const key = readIdempotencyKey(req);
        const idempotency = { userId: req.user.id, scope: 'create_tenant', key };
        if (key) {
            const state = await beginIdempotent(client, { ...idempotency, requestHash: hashRequest({ name, slug }) });
            if (state.replay) return state.replay;
            if (state.conflict) return fail(state.conflict.status, state.conflict.code, state.conflict.message);
        }
        const tenant = (await client.query('INSERT INTO tenants (name, slug) VALUES ($1,$2) RETURNING id, name, slug, created_at, updated_at', [name, slug])).rows[0];
        await client.query(`INSERT INTO tenant_members (tenant_id, user_id, membership_role) VALUES ($1,$2,'admin')`, [tenant.id, req.user.id]);
        await composeAuditLogs(auditLog({ userId: req.user.id, tenantId: tenant.id, action: 'CREATE TENANT', tableName: 'tenants',
            recordId: tenant.id, newData: { name, slug } }), client);
        const body = { data: view(tenant, 'admin') };
        if (key) await finishIdempotent(client, idempotency, 201, body);
        return { status: 201, body };
    }));
};

export const listMyTenants = async (req, res) => {
    const result = await pool.query(
        `SELECT t.id, t.name, t.slug, t.created_at, t.updated_at, tm.membership_role
         FROM tenant_members tm JOIN tenants t ON t.id = tm.tenant_id WHERE tm.user_id = $1 ORDER BY t.name, t.id`,
        [req.user.id],
    );
    return res.status(200).json({ data: result.rows.map((row) => view(row, row.membership_role)) });
};

export const getTenant = async (req, res) => {
    const { count } = (await pool.query('SELECT COUNT(*)::int AS count FROM tenant_members WHERE tenant_id = $1', [req.tenant.id])).rows[0];
    return res.status(200).json({ data: { ...req.tenant, memberCount: count } });
};

// Tenant settings. The slug is permanent.
export const updateTenant = async (req, res) => {
    const name = text(req.body?.name, 255);
    if (!hasOnlyKeys(req.body, ['name']) || !name) return send(res, fail(400, 'INVALID_TENANT', 'Provide a name (1-255 characters).'));
    return send(res, await withTransaction(async (client) => {
        const before = (await client.query('SELECT name FROM tenants WHERE id = $1 FOR UPDATE', [req.tenant.id])).rows[0];
        const after = (await client.query(
            'UPDATE tenants SET name = $2, updated_at = now() WHERE id = $1 RETURNING id, name, slug, created_at, updated_at', [req.tenant.id, name],
        )).rows[0];
        await composeAuditLogs(auditLog({ userId: req.user.id, tenantId: req.tenant.id, action: 'UPDATE TENANT', tableName: 'tenants',
            recordId: req.tenant.id, oldData: { name: before.name }, newData: { name } }), client);
        return { status: 200, body: { data: view(after, req.tenant.membershipRole) } };
    }));
};
