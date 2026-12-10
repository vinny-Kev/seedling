import { PATTERNS } from '../util/validations.js';

// Defense in depth: values under secret-looking keys never reach audit_logs, whatever the caller passed.
export const redactAuditData = (value, depth = 0) => {
    if (value === null || typeof value !== 'object') return value;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return value; // Date and other non-plain values pass through
    if (depth > 8) return '[TRUNCATED]';
    if (Array.isArray(value)) return value.map((item) => redactAuditData(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, PATTERNS.sensitive_key.test(key) ? '[REDACTED]' : redactAuditData(item, depth + 1)]));
};

// tenantId is the tenant the entry belongs to; leave it null only for account-level
// events (such as logins) that no tenant should see in its audit history.
export const auditLog = ({
    userId = null,
    tenantId = null,
    action,
    tableName = null,
    recordId = null,
    oldData = null,
    newData = null,
}) => ({
    userId,
    tenantId,
    action,
    tableName,
    recordId,
    oldData: redactAuditData(oldData),
    newData: redactAuditData(newData),
});
