import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paginationMiddleware, paginationResult } from './paginationMiddleware.js';

const run = (query) => {
    const req = { query };
    let status = null;
    const res = { status(code) { status = code; return this; }, json() { return this; } };
    paginationMiddleware(req, res, () => {});
    return { pagination: req.pagination, status };
};

test('paginationMiddleware parses page or offset and defaults the limit to 20', () => {
    assert.deepEqual(run({}), { pagination: null, status: null });
    assert.deepEqual(run({ page: '2', limit: '5' }).pagination, { page: 2, limit: 5, offset: 5 });
    assert.deepEqual(run({ offset: '7' }).pagination, { page: undefined, limit: 20, offset: 7 });
    for (const query of [{ page: '0' }, { limit: '21' }, { limit: 'x' }, { page: '1', offset: '0' }, { offset: '-1' }]) {
        assert.equal(run(query).status, 400, JSON.stringify(query));
    }
});

test('paginationResult is the shared pagination block', () => {
    assert.deepEqual(paginationResult({ page: 2, limit: 5, offset: 5 }, 12, 5),
        { page: 2, limit: 5, offset: 5, total: 12, totalPages: 3, hasMore: true });
    assert.deepEqual(paginationResult({ page: 3, limit: 5, offset: 10 }, 12, 2),
        { page: 3, limit: 5, offset: 10, total: 12, totalPages: 3, hasMore: false });
    assert.deepEqual(paginationResult({ page: undefined, limit: 20, offset: 0 }, 0, 0),
        { limit: 20, offset: 0, total: 0, totalPages: 0, hasMore: false }, 'offset-based requests omit page');
});
