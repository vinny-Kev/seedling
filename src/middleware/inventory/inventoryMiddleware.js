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

export const ITEM_TYPES = ['finished_good', 'raw_material', 'packaging', 'operating_supply', 'non_stock'];
export const CONSUMPTION_POLICIES = ['on_sale', 'on_production', 'per_transaction', 'manual', 'periodic', 'none'];
export const MOVEMENT_TYPES = ['receipt', 'issue', 'waste', 'count'];

// Optional classification fields. Returns { error } or the fields that were sent (absent ones stay undefined so
// an update keeps the stored value). reorderThreshold: null clears it.
const parseClassification = (body) => {
    const out = {};
    if (body.itemType !== undefined) {
        if (!ITEM_TYPES.includes(body.itemType)) return { error: `itemType must be one of: ${ITEM_TYPES.join(', ')}.` };
        out.itemType = body.itemType;
    }
    if (body.consumptionPolicy !== undefined) {
        if (!CONSUMPTION_POLICIES.includes(body.consumptionPolicy)) return { error: `consumptionPolicy must be one of: ${CONSUMPTION_POLICIES.join(', ')}.` };
        out.consumptionPolicy = body.consumptionPolicy;
    }
    // A non-stock item has no quantity to deduct, whatever policy was sent or omitted.
    if (out.itemType === 'non_stock') {
        if (out.consumptionPolicy !== undefined && out.consumptionPolicy !== 'none') return { error: 'A non_stock item must use consumptionPolicy none.' };
        out.consumptionPolicy = 'none';
    }
    if (body.reorderThreshold !== undefined) {
        const threshold = body.reorderThreshold === null ? null : parseQuantity(body.reorderThreshold);
        if (threshold !== null && !quantityIsValid(threshold)) return { error: 'reorderThreshold must be a non-negative 32-bit integer or null.' };
        out.reorderThreshold = threshold;
    }
    return out;
};

// POST .../items/:id/movements { type, quantity, note? }
export const stockMovementMiddleware = (req, res, next) => {
    const id = parsePositiveId(req.params.id);
    const body = req.body;
    if (!id) return res.status(400).json({ message: 'Invalid inventory item ID.' });
    if (!isPlainObject(body)) return res.status(400).json({ message: 'A JSON object is required.' });
    if (Object.keys(body).some((key) => !['type', 'quantity', 'note'].includes(key))) {
        return res.status(400).json({ message: 'Only type, quantity and note are accepted.' });
    }
    const quantity = parseQuantity(body.quantity);
    const note = body.note === undefined || body.note === null ? null : typeof body.note === 'string' ? body.note.trim() : undefined;
    if (!MOVEMENT_TYPES.includes(body.type)) return res.status(400).json({ message: `type must be one of: ${MOVEMENT_TYPES.join(', ')}.` });
    // A count may be zero (nothing on the shelf); every other movement moves at least one unit.
    if (!quantityIsValid(quantity) || (body.type !== 'count' && quantity === 0)) return res.status(400).json({ message: 'quantity must be a positive 32-bit integer (zero is allowed for a count).' });
    if (note === undefined || (note !== null && note.length > 300)) return res.status(400).json({ message: 'note must be text of at most 300 characters.' });
    req.params.id = id;
    req.body = { type: body.type, quantity, note: note || null };
    return next();
};

export const itemIdParam = (req, res, next) => {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ message: 'Invalid inventory item ID.' });
    req.params.id = id;
    return next();
};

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

    const classification = parseClassification(body);
    if (classification.error) return res.status(400).json({ message: classification.error });

    req.body = { name, sku, quantity, unit: unit.trim(), ...classification, ...(branchId !== undefined && { branchId }) };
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

    const classification = parseClassification(body);
    if (classification.error) return res.status(400).json({ message: classification.error });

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
    req.body = { name, sku, quantity, unit, ...classification, ...(branchId !== undefined && { branchId }), ...(updatedAt !== undefined && { updatedAt }) };
    return next();
};
