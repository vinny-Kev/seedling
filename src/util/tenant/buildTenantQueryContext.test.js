import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTenantQueryContext } from './buildTenantQueryContext.js';
import { DEFAULT_PAGINATION } from '../pagination/paginationDefaults.js';

// Fake client: answers only the three queries the helper can make, keyed by table, so no database is needed.
const fakeClient = ({ member = null, assigned = [], branch = null } = {}) => ({
    queries: [],
    async query(sql, params) {
        this.queries.push({ sql, params });
        if (sql.includes('FROM tenant_members WHERE')) return { rows: member ? [{ branch_scope: member }] : [] };
        if (sql.includes('FROM tenant_member_branches')) return { rows: assigned.map((branch_id) => ({ branch_id })) };
        if (sql.includes('FROM branches WHERE')) return { rows: branch ? [branch] : [] };
        throw new Error(`unexpected query: ${sql}`);
    },
});

test('a non-member gets an empty reach, never an unrestricted one', async () => {
    const ctx = await buildTenantQueryContext({ client: fakeClient(), tenantId: 1, userId: 9 });
    assert.deepEqual(ctx.scope, { all: false, ids: [] });
    assert.deepEqual(ctx.branchFilter, { all: false, ids: [] });
});

test("'all' scope is the only way to reach every branch", async () => {
    const ctx = await buildTenantQueryContext({ client: fakeClient({ member: 'all' }), tenantId: 1, userId: 2 });
    assert.equal(ctx.branchFilter.all, true);
});

test('restricted members receive only their assigned branch ids', async () => {
    const ctx = await buildTenantQueryContext({ client: fakeClient({ member: 'assigned', assigned: [4, 7] }), tenantId: 1, userId: 2 });
    assert.deepEqual(ctx.branchFilter, { all: false, ids: [4, 7] });
});

test('pagination defaults to a bounded first page when none is supplied', async () => {
    const ctx = await buildTenantQueryContext({ client: fakeClient(), tenantId: 1, userId: 2 });
    assert.equal(ctx.limit, DEFAULT_PAGINATION.limit);
    assert.equal(ctx.offset, DEFAULT_PAGINATION.offset);
});

test('supplied pagination is used as-is', async () => {
    const ctx = await buildTenantQueryContext({ client: fakeClient(), tenantId: 1, userId: 2, pagination: { limit: 5, offset: 10 } });
    assert.deepEqual([ctx.limit, ctx.offset], [5, 10]);
});

test('an invalid branch id is rejected before any query runs', async () => {
    const client = fakeClient();
    await assert.rejects(buildTenantQueryContext({ client, tenantId: 1, userId: 2, branchId: 0 }), { status: 400, code: 'INVALID_BRANCH_ID' });
    await assert.rejects(buildTenantQueryContext({ client, tenantId: 1, userId: 2, branchId: 1.5 }), { code: 'INVALID_BRANCH_ID' });
    assert.equal(client.queries.length, 0);
});

test('a branch outside the caller reach looks exactly like a missing branch', async () => {
    const client = fakeClient({ member: 'assigned', assigned: [4], branch: { id: 8, status: 'active' } });
    await assert.rejects(buildTenantQueryContext({ client, tenantId: 1, userId: 2, branchId: 8 }), { status: 404, code: 'BRANCH_NOT_FOUND' });
});

test('an assigned branch is accepted and returned as the filter', async () => {
    const client = fakeClient({ member: 'assigned', assigned: [4], branch: { id: 4, status: 'active', tenant_id: 1 } });
    const ctx = await buildTenantQueryContext({ client, tenantId: 1, userId: 2, branchId: 4 });
    assert.equal(ctx.branchId, 4);
});
