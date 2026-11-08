import { compareToPattern, inRangeOfLength, isPlainObject, parsePositiveId } from '../../util/validations.js';

const quantityIsValid = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
const parseQuantity = (value) => {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && compareToPattern(value, 'digits')) return Number(value);
    return Number.NaN;
};

// Optional owning branch (required by the service when the tenant uses branches). Returns undefined when absent,
// null when present but malformed.
const parseBranchId = (value) => (value === undefined ? undefined : parsePositiveId(String(value)));

export const inventoryMiddleware = (req, res, next) => {
    const body = req.body;
    if (!isPlainObject(body)) {
        return res.status(400).json({ message: 'A JSON object is required.' });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const sku = typeof body.sku === 'string' ? body.sku.trim().toUpperCase() : '';
    const unit = body.unit === undefined ? 'unit' : body.unit;
    const quantity = body.quantity === undefined ? 0 : parseQuantity(body.quantity);

    if (!compareToPattern(name, 'alphanumeric') || !inRangeOfLength(name, 3, 50)) {
        return res.status(400).json({ message: 'Inventory name must be 3 to 50 alphanumeric characters.' });
    }
    if (!compareToPattern(sku, 'sku') || !inRangeOfLength(sku, 3, 20)) {
        return res.status(400).json({ message: 'SKU must be 3 to 20 characters using letters, numbers, and hyphens.' });
    }
    if (!quantityIsValid(quantity)) {
        return res.status(400).json({ message: 'Quantity must be a non-negative 32-bit integer.' });
    }
    if (typeof unit !== 'string' || !inRangeOfLength(unit.trim(), 1, 50)) {
        return res.status(400).json({ message: 'Unit must be 1 to 50 characters.' });
    }

    const branchId = parseBranchId(body.branchId);
    if (branchId === null) {
        return res.status(400).json({ error: { code: 'INVALID_BRANCH_ID', message: 'branchId must be a positive integer.' } });
    }

    req.body = { name, sku, quantity, unit: unit.trim(), ...(branchId !== undefined && { branchId }) };
    return next();
};

export const updateInventoryMiddleware = (req, res, next) => {
    const id = parsePositiveId(req.params.id);
    const body = req.body;
    if (!id) {
        return res.status(400).json({ message: 'Invalid inventory item ID.' });
    }
    if (!isPlainObject(body)) {
        return res.status(400).json({ message: 'A JSON object is required.' });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const sku = typeof body.sku === 'string' ? body.sku.trim().toUpperCase() : '';
    const unit = typeof body.unit === 'string' ? body.unit.trim() : '';
    const quantity = parseQuantity(body.quantity);

    if (!compareToPattern(name, 'alphanumeric') || !inRangeOfLength(name, 3, 50)) {
        return res.status(400).json({ message: 'Inventory name must be 3 to 50 alphanumeric characters.' });
    }
    if (!compareToPattern(sku, 'sku') || !inRangeOfLength(sku, 3, 20)) {
        return res.status(400).json({ message: 'SKU must be 3 to 20 characters using letters, numbers, and hyphens.' });
    }
    if (!quantityIsValid(quantity)) {
        return res.status(400).json({ message: 'Quantity must be a non-negative 32-bit integer.' });
    }
    if (!inRangeOfLength(unit, 1, 50)) {
        return res.status(400).json({ message: 'Unit must be 1 to 50 characters.' });
    }

    // Existence is checked by the service inside the tenant-scoped transaction, so another
    // tenant's item IDs are indistinguishable from missing ones.
    const branchId = parseBranchId(body.branchId);
    if (branchId === null) {
        return res.status(400).json({ error: { code: 'INVALID_BRANCH_ID', message: 'branchId must be a positive integer.' } });
    }

    // Optional optimistic-concurrency token: the item's `updatedAt` as the client last read it. When present, the
    // update is refused (409) if the item has changed since.
    let updatedAt;
    if (body.updatedAt !== undefined) {
        if (typeof body.updatedAt !== 'string' || !compareToPattern(body.updatedAt, 'iso_timestamp') || !Number.isFinite(Date.parse(body.updatedAt))) {
            return res.status(400).json({ error: { code: 'INVALID_UPDATED_AT', message: 'updatedAt must be the ISO 8601 timestamp the item was last read with.' } });
        }
        updatedAt = new Date(body.updatedAt).toISOString();
    }

    req.params.id = id;
    req.body = { name, sku, quantity, unit, ...(branchId !== undefined && { branchId }), ...(updatedAt !== undefined && { updatedAt }) };
    return next();
};
