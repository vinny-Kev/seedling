// Tests for the guardrail checks themselves: each rule must catch its pattern and leave the safe form alone.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkSource, isApplicationCode } from './check-diff.mjs';
import { checkMigrationChanges, destructiveLines } from './check-migrations.mjs';

const rules = (source, path = 'src/demo/services/demoService.js', added) => checkSource(path, source, added).map((v) => `${v.rule}:${v.line}`);

describe('code guardrails', () => {
    test('scope: application code only, never tests', () => {
        assert.equal(isApplicationCode('src/inventory/services/inventoryService.js'), true);
        assert.equal(isApplicationCode('src/inventory/inventory.test.js'), false);
        assert.equal(isApplicationCode('src/inventory/inventory.db.test.js'), false);
        assert.equal(isApplicationCode('src/integrations/tests/support/testServer.js'), false);
        assert.equal(isApplicationCode('scripts/migrate.mjs'), false);
    });

    test('only added lines are judged', () => {
        const source = "await pool.query('SELECT * FROM a');\nawait pool.query('SELECT * FROM b');";
        assert.deepEqual(rules(source, undefined, new Set([2])), ['G1:2']);
        assert.deepEqual(rules(source, undefined, new Set()), []);
    });

    test('G1: SELECT * and RETURNING *', () => {
        assert.deepEqual(rules("pool.query('SELECT * FROM users WHERE id = $1', [id]);"), ['G1:1']);
        assert.deepEqual(rules('pool.query(`INSERT INTO t (a) VALUES ($1) RETURNING *`, [a]);'), ['G1:1']);
        assert.deepEqual(rules("pool.query('SELECT u.* FROM users u');"), ['G1:1']);
        assert.deepEqual(rules("pool.query('SELECT id, name FROM users WHERE id = $1', [id]);"), []);
        assert.deepEqual(rules("pool.query('SELECT COUNT(*)::int AS total FROM users');"), []);
        assert.deepEqual(rules('// never SELECT * here'), []);
    });

    test('G2: request values interpolated into SQL', () => {
        assert.deepEqual(rules('pool.query(`SELECT id FROM users WHERE id = ${req.params.id}`);'), ['G2:1']);
        assert.deepEqual(rules('pool.query(`SELECT id FROM t\n  ORDER BY ${body.sort}`);'), ['G2:2']);
        assert.deepEqual(rules('pool.query(`UPDATE t SET name = $1 WHERE id = ${query?.id}`);'), ['G2:1']);
        // Placeholder numbering and constant column lists are safe.
        assert.deepEqual(rules('pool.query(`SELECT id FROM t WHERE a = $${params.length}`, params);'), []);
        assert.deepEqual(rules('pool.query(`SELECT ${memberColumns} FROM tenant_members WHERE tenant_id = $1`, [id]);'), []);
        // A template that is not SQL is not judged.
        assert.deepEqual(rules('logger.info(`hello ${req.requestId} from the select menu`);'), []);
    });

    test('the scanner is not confused by regex literals and strings that contain backticks', () => {
        const source = [
            "const quote = '`';",
            'const re = /`[^`]*`/g;',
            'const ok = `SELECT id FROM t WHERE a = $1`;',
            'pool.query(`SELECT id FROM t WHERE b = ${req.query.b}`);',
        ].join('\n');
        assert.deepEqual(rules(source), ['G2:4']);
    });

    test('G3: exception details in a response', () => {
        assert.deepEqual(rules('res.status(500).json({ error: error.message });'), ['G3:1']);
        assert.deepEqual(rules('return res.status(500).json({\n    message: "Failed",\n    detail: err.stack,\n});'), ['G3:3']);
        assert.deepEqual(rules("logger.error('failed', { reason: error.message });"), []);
    });

    test('G4: raw rows in a response', () => {
        assert.deepEqual(rules('res.json(result.rows);'), ['G4:1']);
        assert.deepEqual(rules('res.status(200).json({ data: result.rows[0] });'), ['G4:1']);
        assert.deepEqual(rules('res.status(200).json({ data: result.rows[0] ?? null });'), ['G4:1']);
        assert.deepEqual(rules('res.json(result);'), ['G4:1']);
        assert.deepEqual(rules('res.json({ data: { ...row, extra: 1 } });'), ['G4:1']);
        assert.deepEqual(rules('res.json({ data: result.rows.map((row) => ({ ...row })) });'), ['G4:1']);
        // Mapped responses are fine.
        assert.deepEqual(rules('res.json({ data: result.rows.map(itemView), total: result.rows.length });'), []);
        assert.deepEqual(rules('res.json({ data: itemView(result.rows[0]) });'), []);
        assert.deepEqual(rules('res.json({ data: { id: result.rows[0].id, name: result.rows[0].name } });'), []);
    });

    test('G5: console in application code', () => {
        assert.deepEqual(rules("console.log('debug', user);"), ['G5:1']);
        assert.deepEqual(rules("logger.info('user_loaded', { userId });"), []);
    });

    test('G6: route files never touch the database', () => {
        const route = 'src/demo/routes/demo.routes.js';
        assert.deepEqual(rules("import { pool } from '../../db/pool.js';", route), ['G6:1']);
        assert.deepEqual(rules("router.get('/', async (req, res) => { await pool.query('SELECT 1'); });", route), ['G6:1']);
        assert.deepEqual(rules("import { pool } from '../../db/pool.js';"), []);
    });

    test('annotations: rule ID plus reason suppresses, a bare annotation is itself a violation', () => {
        assert.deepEqual(rules("// guardrail-allow G1: one-off maintenance query\npool.query('SELECT * FROM t');"), []);
        assert.deepEqual(rules("pool.query('SELECT * FROM t'); // guardrail-allow G1, G4: maintenance"), []);
        assert.deepEqual(rules("// guardrail-allow G5: wrong rule\npool.query('SELECT * FROM t');"), ['G1:2']);
        assert.deepEqual(rules("// guardrail-allow G1\npool.query('SELECT * FROM t');"), ['G0:1', 'G1:2']);
    });
});

describe('migration guardrails', () => {
    const baseNames = ['001_first.sql', '002_second.sql'];
    const files = {
        'db/migrations/003_add_notes.sql': 'ALTER TABLE t ADD COLUMN notes text;',
        'db/rollback/003_add_notes.down.sql': 'ALTER TABLE t DROP COLUMN notes;',
    };
    const run = (changes, extra = {}) => checkMigrationChanges({
        baseNames, changes, read: (p) => ({ ...files, ...extra })[p] ?? '', exists: (p) => p in { ...files, ...extra },
    }).map((v) => v.rule);

    test('a correctly numbered additive migration with a rollback passes', () => {
        assert.deepEqual(run([{ status: 'A', path: 'db/migrations/003_add_notes.sql' }]), []);
    });

    test('M1: existing migrations are immutable', () => {
        assert.deepEqual(run([{ status: 'M', path: 'db/migrations/001_first.sql' }]), ['M1']);
        assert.deepEqual(run([{ status: 'D', path: 'db/migrations/002_second.sql' }]), ['M1']);
        assert.deepEqual(run([{ status: 'R', from: 'db/migrations/002_second.sql', path: 'db/migrations/002_renamed.sql' }]), ['M1', 'M2', 'M4']);
    });

    test('M2: names must be NNN_snake_case and numbers unique', () => {
        const extra = { 'db/migrations/005_gap.sql': 'SELECT 1;', 'db/rollback/005_gap.down.sql': '', 'db/migrations/3_bad.sql': '' };
        assert.deepEqual(run([{ status: 'A', path: 'db/migrations/3_bad.sql' }], extra), ['M2']);
        const two = { 'db/migrations/004_more.sql': 'SELECT 1;', 'db/rollback/004_more.down.sql': '' };
        assert.deepEqual(run([{ status: 'A', path: 'db/migrations/004_more.sql' }, { status: 'A', path: 'db/migrations/003_add_notes.sql' }], two), []);
        // Taken on the target branch, or twice in the same change.
        const duplicate = { 'db/migrations/002_again.sql': 'SELECT 1;', 'db/rollback/002_again.down.sql': '' };
        assert.deepEqual(run([{ status: 'A', path: 'db/migrations/002_again.sql' }], duplicate), ['M2']);
        const twice = { 'db/migrations/003_other.sql': 'SELECT 1;', 'db/rollback/003_other.down.sql': '' };
        assert.deepEqual(run([{ status: 'A', path: 'db/migrations/003_add_notes.sql' }, { status: 'A', path: 'db/migrations/003_other.sql' }], twice), ['M2']);
    });

    test('M2: merging a branch may bring a lower or non-consecutive number, as long as it is free', () => {
        const gap = { 'db/migrations/005_gap.sql': 'SELECT 1;', 'db/rollback/005_gap.down.sql': '' };
        assert.deepEqual(run([{ status: 'A', path: 'db/migrations/005_gap.sql' }], gap), []);
        const older = checkMigrationChanges({
            baseNames: ['001_first.sql', '002_second.sql', '009_cache.sql'],
            changes: [{ status: 'A', path: 'db/migrations/003_add_notes.sql' }],
            read: (p) => files[p] ?? '', exists: (p) => p in files,
        });
        assert.deepEqual(older, []);
    });

    test('M3: destructive statements need an annotated reason; comments and constraint swaps are fine', () => {
        assert.deepEqual(destructiveLines('ALTER TABLE t DROP COLUMN notes;'), [1]);
        assert.deepEqual(destructiveLines('ALTER TABLE t ALTER COLUMN a SET NOT NULL;'), [1]);
        assert.deepEqual(destructiveLines('ALTER TABLE t RENAME COLUMN a TO b;'), [1]);
        assert.deepEqual(destructiveLines('DELETE FROM sessions WHERE expire < now();'), [1]);
        assert.deepEqual(destructiveLines('-- Rollback: DROP TABLE t;\nCREATE TABLE t (id int);'), []);
        assert.deepEqual(destructiveLines('ALTER TABLE t DROP CONSTRAINT IF EXISTS t_a_check;'), []);
        assert.deepEqual(destructiveLines('-- guardrail-allow destructive: column unused since 019\nALTER TABLE t DROP COLUMN legacy;'), []);
        assert.deepEqual(destructiveLines('-- guardrail-allow destructive:\nALTER TABLE t DROP COLUMN legacy;'), [2]);
    });

    test('M4: every new migration ships a rollback', () => {
        const extra = { 'db/migrations/003_no_rollback.sql': 'SELECT 1;' };
        assert.deepEqual(run([{ status: 'A', path: 'db/migrations/003_no_rollback.sql' }], extra), ['M4']);
    });
});
