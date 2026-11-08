import assert from 'node:assert/strict';
import { after, before, beforeEach, describe } from 'node:test';
import { pool } from '../db/pool.js';
import { integrationTest as test, reportBlockedIntegrationCheck } from '../integrations/tests/integrationTestReporter.js';
import { processIntegrationEventBatch } from '../integrations/services/integrationEventWorker.js';
import { one, resetSchema, saleEvent, SECRETS, seedFixtures, testDatabaseSkipReason } from '../integrations/tests/support/testDatabase.js';
import { startTestServer } from '../integrations/tests/support/testServer.js';

if (testDatabaseSkipReason) reportBlockedIntegrationCheck('PostgreSQL inventory authorization tests', 'a *_test database is configured', `skipped: ${testDatabaseSkipReason}`);

// Regression tests for the hardening checkpoint:
//   R-002  a plain member holds no inventory permission through membership
//   QA-001 stock mutations need an owner/admin MEMBERSHIP even when the account role holds the permission
//   QA-002 the inventory list is always paginated (default page of 20)
// Fixture users (testDatabase.js): 1 dev owner, 2 dev plain member, 3 Globex owner, 4 dev non-member, 6 staff admin of tenant 1.
const OWNER = 1;
const DEV_MEMBER = 2;
const GLOBEX_OWNER = 3;
const DEV_OUTSIDER = 4;
const STAFF_ADMIN = 6;
const ROLELESS_MEMBER = 201;
const STANDARD_MEMBER = 202;
const STANDARD_ADMIN = 203;
const DEV_ADMIN = 204;

let server;
let api;
const call = (method, path, user, body) => api(method, path, { user, body });
const items = (user, query = '') => call('GET', `/inventory/tenants/1/items${query}`, user);
const create = (user, body = {}) => call('POST', '/inventory/tenants/1/items', user, { name: 'Gamma bag', sku: 'GAMMA-1', quantity: 3, unit: 'unit', ...body });
const update = (user, id, body = {}) => call('PUT', `/inventory/tenants/1/items/${id}`, user, { name: 'Bean bag', sku: 'BEAN-42', quantity: 99, unit: 'unit', ...body });
const quantity = async () => (await one(`SELECT quantity FROM inventory WHERE id=1`)).quantity;
const code = (response) => response.body?.error?.code;

describe('inventory authorization and pagination against PostgreSQL', { skip: testDatabaseSkipReason, concurrency: false }, () => {
    before(async () => {
        await resetSchema();
        server = await startTestServer();
        api = server.api;
    });
    after(async () => {
        await server?.close();
        await pool.end();
    });
    beforeEach(async () => {
        await seedFixtures();
        await pool.query(`
            INSERT INTO users (id, email, username, password_hash, role_id, email_verified_at) OVERRIDING SYSTEM VALUE
            SELECT u.id, u.email, u.username, 'x', (SELECT id FROM roles WHERE name = u.role_name), now()
            FROM (VALUES (201, 'roleless@acme.test', 'roleless', NULL), (202, 'stdmember@acme.test', 'stdmember', 'standard'),
                         (203, 'stdadmin@acme.test', 'stdadmin', 'standard'), (204, 'devadmin@acme.test', 'devadmin', 'dev'))
                AS u(id, email, username, role_name);
            INSERT INTO tenant_members (tenant_id, user_id, membership_role)
                VALUES (1, 201, 'member'), (1, 202, 'member'), (1, 203, 'admin'), (1, 204, 'admin');`);
    });

    describe('R-002: plain members have no inventory permission through membership', () => {
        test('role-less and standard-role members get 403 on every inventory read route, but can still list their branches', async () => {
            await call('PUT', '/tenants/1/branching', OWNER, { enabled: true });
            const branch = (await call('POST', '/tenants/1/branches', OWNER, { name: 'Manila' })).body.data.id;
            for (const user of [ROLELESS_MEMBER, STANDARD_MEMBER]) {
                for (const path of ['/inventory/tenants/1/items', `/inventory/tenants/1/branches/${branch}/items`, '/tenants/1/inventory/consolidated']) {
                    const response = await call('GET', path, user);
                    assert.equal(response.status, 403, `${user} ${path}`);
                    assert.equal(code(response), 'PERMISSION_REQUIRED');
                    assert.equal(response.body.data, undefined, 'no inventory data is returned');
                }
                const branches = await call('GET', '/tenants/1/branches', user);
                assert.equal(branches.status, 200, 'BRANCH_READ remains a membership permission');
                assert.deepEqual(branches.body.data.map((b) => b.id), [branch]);
            }
        });

        test('owners and admins read through membership; an account role that holds INVENTORY_READ is the explicit grant for a plain member', async () => {
            for (const user of [OWNER, STANDARD_ADMIN, DEV_ADMIN, STAFF_ADMIN, DEV_MEMBER]) {
                const response = await items(user);
                assert.equal(response.status, 200, `user ${user}`);
                assert.ok(response.body.data.some((row) => row.sku === 'BEAN-42'));
            }
            assert.equal((await items(GLOBEX_OWNER)).status, 404, 'another tenant is still invisible');
            assert.equal((await items(DEV_OUTSIDER)).status, 404, 'a non-member with the dev role still sees nothing');
        });
    });

    describe('QA-001: the account role cannot stand in for tenant membership on stock mutations', () => {
        test('a dev-role plain member is refused on POST and PUT and nothing changes', async () => {
            const before = await one('SELECT count(*)::int AS n FROM inventory WHERE tenant_id=1');
            const post = await create(DEV_MEMBER);
            assert.equal(post.status, 403);
            assert.equal(code(post), 'TENANT_ROLE_REQUIRED');
            const put = await update(DEV_MEMBER, 1);
            assert.equal(put.status, 403);
            assert.equal(code(put), 'TENANT_ROLE_REQUIRED');
            assert.equal((await one('SELECT count(*)::int AS n FROM inventory WHERE tenant_id=1')).n, before.n);
            assert.equal(await quantity(), 10);
            assert.equal((await one(`SELECT count(*)::int AS n FROM audit_logs WHERE action IN ('CREATE INVENTORY','UPDATE INVENTORY')`)).n, 0);
        });

        test('role-less and standard-role members are refused too, at the permission check', async () => {
            for (const user of [ROLELESS_MEMBER, STANDARD_MEMBER]) {
                assert.equal((await create(user)).status, 403, `POST ${user}`);
                assert.equal((await update(user, 1)).status, 403, `PUT ${user}`);
            }
            assert.equal(await quantity(), 10);
        });

        test('owners and admins (dev, staff, standard or role-less accounts) may mutate stock', async () => {
            let sku = 0;
            for (const user of [OWNER, DEV_ADMIN, STAFF_ADMIN, STANDARD_ADMIN]) {
                sku += 1;
                const created = await create(user, { sku: `ADM-${sku}` });
                assert.equal(created.status, 200, `POST ${user}: ${JSON.stringify(created.body)}`);
                assert.equal((await update(user, 1, { quantity: 10 + sku })).status, 200, `PUT ${user}`);
            }
            assert.equal(await quantity(), 14);
        });

        test('other tenants and non-members stay at 404, and a dev-role member of one tenant cannot mutate another tenant', async () => {
            assert.equal((await create(GLOBEX_OWNER)).status, 404);
            assert.equal((await update(GLOBEX_OWNER, 1)).status, 404);
            assert.equal((await create(DEV_OUTSIDER)).status, 404);
            assert.equal((await update(DEV_OUTSIDER, 1)).status, 404);
            assert.equal(await quantity(), 10);
        });

        test('with branching enabled a dev-role plain member still cannot write branch stock, while a dev-role admin can', async () => {
            await call('PUT', '/tenants/1/branching', OWNER, { enabled: true });
            const branch = (await call('POST', '/tenants/1/branches', OWNER, { name: 'Manila' })).body.data.id;
            const denied = await create(DEV_MEMBER, { sku: 'BRANCH-1', branchId: branch });
            assert.equal(denied.status, 403);
            assert.equal(code(denied), 'TENANT_ROLE_REQUIRED');
            assert.equal((await one(`SELECT count(*)::int AS n FROM inventory WHERE sku='BRANCH-1'`)).n, 0);
            assert.equal((await create(DEV_ADMIN, { sku: 'BRANCH-1', branchId: branch })).status, 200);
        });
    });

    describe('QA-002: the inventory list is always bounded', () => {
        const seed25 = () => pool.query(`
            INSERT INTO inventory (tenant_id, name, sku, quantity, created_at)
            SELECT 1, 'Filler ' || g, 'FILL-' || g, g, now() - (g || ' minutes')::interval FROM generate_series(1, 24) AS g`);

        test('no parameters returns the first 20 rows with a correct pagination block', async () => {
            await seed25();
            const response = await items(OWNER);
            assert.equal(response.status, 200);
            assert.equal(response.body.data.length, 20);
            assert.deepEqual(response.body.pagination, { limit: 20, offset: 0, total: 25, totalPages: 2, hasMore: true });
            const second = await items(OWNER, '?page=2');
            assert.equal(second.body.data.length, 5);
            assert.deepEqual(second.body.pagination, { page: 2, limit: 20, offset: 20, total: 25, totalPages: 2, hasMore: false });
            const ids = new Set([...response.body.data, ...second.body.data].map((row) => row.id));
            assert.equal(ids.size, 25, 'the two pages cover every row exactly once');
        });

        test('explicit valid parameters behave as before and invalid ones are rejected', async () => {
            await seed25();
            const small = await items(OWNER, '?limit=5');
            assert.equal(small.body.data.length, 5);
            assert.equal(small.body.pagination.hasMore, true);
            const offset = await items(OWNER, '?limit=5&offset=10');
            assert.equal(offset.body.data.length, 5);
            assert.equal(offset.body.pagination.offset, 10);
            assert.equal((await items(OWNER, '?limit=20')).body.data.length, 20);
            assert.equal((await items(OWNER, '?limit=1')).body.data.length, 1);
            assert.equal((await items(OWNER, '?offset=24')).body.data.length, 1);
            for (const bad of ['?limit=21', '?limit=0', '?limit=-1', '?limit=abc', '?page=0', '?page=2&offset=5', '?offset=-1']) {
                assert.equal((await items(OWNER, bad)).status, 400, bad);
            }
        });

        test('total and hasMore use the same tenant and branch filter as the page', async () => {
            await pool.query(`UPDATE tenants SET branching_enabled=true WHERE id=1`);
            const a = (await one(`INSERT INTO branches (tenant_id, name) VALUES (1, 'A') RETURNING id`)).id;
            const b = (await one(`INSERT INTO branches (tenant_id, name) VALUES (1, 'B') RETURNING id`)).id;
            await pool.query(`INSERT INTO inventory (tenant_id, branch_id, name, sku, quantity)
                SELECT 1, $1, 'In A ' || g, 'A-' || g, 1 FROM generate_series(1, 22) AS g`, [a]);
            await pool.query(`INSERT INTO inventory (tenant_id, branch_id, name, sku, quantity)
                SELECT 1, $1, 'In B ' || g, 'B-' || g, 1 FROM generate_series(1, 3) AS g`, [b]);
            await pool.query(`INSERT INTO inventory (tenant_id, name, sku) VALUES (2, 'Other tenant', 'OTHER-1')`);
            assert.equal((await call('PUT', `/tenants/1/members/${DEV_MEMBER}/branch-access`, OWNER, { scope: 'assigned', branchIds: [Number(b)] })).status, 200);
            const scoped = await items(DEV_MEMBER);
            assert.equal(scoped.body.data.length, 3);
            assert.deepEqual([scoped.body.pagination.total, scoped.body.pagination.hasMore], [3, false]);
            const all = await items(OWNER);
            assert.deepEqual([all.body.data.length, all.body.pagination.total, all.body.pagination.hasMore], [20, 26, true], 'unassigned fixture + 25 branch rows, tenant 2 excluded');
            const branchOnly = await call('GET', `/inventory/tenants/1/branches/${a}/items`, OWNER);
            assert.deepEqual([branchOnly.body.data.length, branchOnly.body.pagination.total, branchOnly.body.pagination.hasMore], [20, 22, true]);
            assert.equal((await call('GET', `/inventory/tenants/1/items?branchId=${a}`, DEV_MEMBER)).status, 404, 'a branch outside the reach stays hidden');
        });
    });
    describe('optimistic concurrency: a stale edit never overwrites a sale', () => {
        const row = () => one(`SELECT quantity, updated_at FROM inventory WHERE id=1`);
        const loaded = async () => (await items(OWNER)).body.data.find((item) => item.id === 1 || item.id === '1');
        const auditCount = async () => Number((await one(`SELECT COUNT(*) FROM audit_logs WHERE action='UPDATE INVENTORY'`)).count);

        test('REGRESSION: an edit loaded before a processed sale returns 409 and leaves the sale-adjusted stock alone', async () => {
            const before = await loaded();
            assert.equal(before.quantity, 10);
            assert.equal((await server.sendEvent(1, 'acme-store-key', SECRETS.acme, saleEvent())).status, 202);
            await processIntegrationEventBatch();
            assert.equal((await row()).quantity, 8, 'the sale deducted two units');

            const stale = await update(OWNER, 1, { name: 'Renamed bag', quantity: before.quantity, updatedAt: before.updatedAt });
            assert.equal(stale.status, 409);
            assert.equal(code(stale), 'INVENTORY_STALE');
            assert.equal((await row()).quantity, 8, 'the sale is not undone');
            assert.equal((await one(`SELECT name FROM inventory WHERE id=1`)).name, 'Bean bag', 'nothing from the stale edit was written');
            assert.equal(await auditCount(), 0, 'a refused edit writes no UPDATE INVENTORY audit entry');
        });

        test('an edit made with the current version succeeds, is audited with the old values, and consumes the token', async () => {
            const before = await loaded();
            const ok = await update(OWNER, 1, { name: 'Renamed bag', quantity: 12, updatedAt: before.updatedAt });
            assert.equal(ok.status, 200);
            assert.equal(ok.body.data.quantity, 12);
            assert.notEqual(ok.body.data.updatedAt, before.updatedAt, 'the response carries the new version');
            const audit = await one(`SELECT old_data, new_data FROM audit_logs WHERE action='UPDATE INVENTORY'`);
            assert.equal(audit.old_data.quantity, 10);
            assert.equal(audit.new_data.quantity, 12);
            assert.equal('version_matches' in audit.old_data, false, 'the version check column never leaks into the audit entry');

            assert.equal((await update(OWNER, 1, { quantity: 1, updatedAt: before.updatedAt })).status, 409, 'the old token is spent');
            assert.equal((await update(OWNER, 1, { quantity: 13, updatedAt: ok.body.data.updatedAt })).status, 200, 'the new token works');
        });

        test('updatedAt stays optional, and a malformed one is a 400', async () => {
            assert.equal((await update(OWNER, 1, { quantity: 11 })).status, 200, 'clients that do not send it keep working');
            for (const bad of ['yesterday', 12345, '', '2026-13-45T00:00:00Z', null, {}]) {
                const response = await update(OWNER, 1, { updatedAt: bad });
                assert.equal(response.status, 400, JSON.stringify(bad));
                assert.equal(code(response), 'INVALID_UPDATED_AT');
            }
            assert.equal((await row()).quantity, 11);
        });

        test('two simultaneous edits from the same version: exactly one wins', async () => {
            const before = await loaded();
            const results = await Promise.all([
                update(OWNER, 1, { name: 'Racer one', quantity: 21, updatedAt: before.updatedAt }),
                update(STAFF_ADMIN, 1, { name: 'Racer two', quantity: 22, updatedAt: before.updatedAt }),
            ]);
            assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
            const winner = results.find((r) => r.status === 200).body.data.quantity;
            assert.equal((await row()).quantity, winner);
            assert.equal(await auditCount(), 1);
        });

        test('a sale landing while the edit waits on the row lock makes the edit stale (check and write are atomic)', async () => {
            const before = await loaded();
            const holder = await pool.connect();
            try {
                await holder.query('BEGIN');
                await holder.query('SELECT 1 FROM inventory WHERE id=1 FOR UPDATE');
                const pending = update(OWNER, 1, { quantity: before.quantity, updatedAt: before.updatedAt });
                await new Promise((resolve) => setTimeout(resolve, 200));
                await holder.query('UPDATE inventory SET quantity = quantity - 3, updated_at = NOW() WHERE id=1');
                await holder.query('COMMIT');
                assert.equal((await pending).status, 409);
            } finally { holder.release(); }
            assert.equal((await row()).quantity, 7);
        });

        test('tenant isolation: another tenant and outsiders get 404, never a version conflict', async () => {
            const stale = (await loaded()).updatedAt;
            await pool.query(`UPDATE inventory SET quantity = 9, updated_at = NOW() WHERE id=1`);
            assert.equal((await update(GLOBEX_OWNER, 1, { updatedAt: stale })).status, 404, 'tenant 2 owner on tenant 1 path');
            const crossTenant = await call('PUT', '/inventory/tenants/2/items/1', GLOBEX_OWNER, { name: 'Bean bag', sku: 'BEAN-42', quantity: 1, unit: 'unit', updatedAt: stale });
            assert.equal(crossTenant.status, 404, 'tenant 1 item through tenant 2 path');
            assert.equal((await update(DEV_OUTSIDER, 1, { updatedAt: stale })).status, 404, 'a non-member');
            assert.equal((await row()).quantity, 9);
        });
    });
});
