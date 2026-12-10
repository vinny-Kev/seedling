import { compareToPattern, hasOnlyKeys, isPlainObject, text } from '../util/validations.js';

const maxInt = 2147483647;
const fields = ['sku', 'name', 'description', 'unit', 'categoryId', 'reorderThreshold'];

// Returns { values } holding only the fields that were sent (so an update leaves the rest alone), or { error }.
export const parseProduct = (body, { partial }) => {
    if (!isPlainObject(body) || !hasOnlyKeys(body, partial ? [...fields, 'archived', 'updatedAt'] : fields)) {
        return { error: `Send a JSON object using only: ${fields.join(', ')}${partial ? ', archived, updatedAt' : ''}.` };
    }
    const values = {};
    if (!partial || body.sku !== undefined) {
        const sku = text(body.sku, 64)?.toUpperCase();
        if (!sku || sku.length > 64 || !compareToPattern(sku, 'sku')) return { error: 'sku must be 1-64 letters and digits, optionally separated by single hyphens.' };
        values.sku = sku;
    }
    if (!partial || body.name !== undefined) {
        values.name = text(body.name, 200);
        if (!values.name) return { error: 'name must be 1-200 characters.' };
    }
    if (body.unit !== undefined) {
        values.unit = text(body.unit, 20);
        if (!values.unit) return { error: 'unit must be 1-20 characters.' };
    }
    if (body.description !== undefined) {
        values.description = body.description === null ? null : text(body.description, 2000, { min: 0 });
        if (values.description === undefined) return { error: 'description must be at most 2000 characters, or null.' };
    }
    for (const [key, column, min] of [['categoryId', 'category_id', 1], ['reorderThreshold', 'reorder_threshold', 0]]) {
        if (body[key] === undefined) continue;
        if (body[key] !== null && !(Number.isSafeInteger(body[key]) && body[key] >= min && body[key] <= maxInt)) {
            return { error: `${key} must be an integer of at least ${min}, or null.` };
        }
        values[column] = body[key];
    }
    if (body.archived !== undefined) {
        if (typeof body.archived !== 'boolean') return { error: 'archived must be true or false.' };
        values.archived = body.archived;
    }
    if (body.updatedAt !== undefined) {
        if (typeof body.updatedAt !== 'string' || !compareToPattern(body.updatedAt, 'timestamp') || Number.isNaN(Date.parse(body.updatedAt))) return { error: 'updatedAt must be a timestamp.' };
        values.updatedAt = new Date(body.updatedAt).toISOString();
    }
    return { values };
};
