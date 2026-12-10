import { hasOnlyKeys, text } from '../../util/validations.js';
import { tenantRoleHasPermission } from '../../tenants/tenantPermissions.js';

export const MOVEMENT_TYPES = ['stock_in', 'stock_out', 'adjustment'];

// POST .../products/:product_id/movements { type, quantity, reason }
// For stock_in and stock_out, quantity is the amount moved. For an adjustment it is the quantity physically
// counted: the difference is what gets recorded, and zero is a valid count.
export const stockMovementMiddleware = (req, res, next) => {
    const bad = (message) => res.status(400).json({ error: { code: 'INVALID_MOVEMENT', message } });
    const body = req.body;
    if (!hasOnlyKeys(body, ['type', 'quantity', 'reason'])) return bad('Send a JSON object with type, quantity and reason.');
    if (!MOVEMENT_TYPES.includes(body.type)) return bad(`type must be one of: ${MOVEMENT_TYPES.join(', ')}.`);
    const minimum = body.type === 'adjustment' ? 0 : 1;
    if (!Number.isSafeInteger(body.quantity) || body.quantity < minimum || body.quantity > 2147483647) {
        return bad(`quantity must be an integer of at least ${minimum}.`);
    }
    const reason = text(body.reason, 200);
    if (!reason) return bad('reason is required (1-200 characters).');
    if (body.type === 'adjustment' && !tenantRoleHasPermission(req.tenant.membershipRole, 'STOCK_ADJUST')) {
        return res.status(403).json({ error: { code: 'PERMISSION_REQUIRED', message: 'Only admins can adjust stock.' } });
    }
    req.body = { type: body.type, quantity: body.quantity, reason };
    return next();
};
