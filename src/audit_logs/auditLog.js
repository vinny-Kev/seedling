
// Defense in depth: values under secret-looking keys (passwords, tokens, codes, hashes, API keys) never reach
// audit_logs, whatever the caller passed. Same pattern as the request logger's PATTERNS.sensitive_key, minus the bare
// `code` key: branch codes and SKU-like `code` fields are legitimate audit data (OTP values are caught by `otp`).
const sensitiveKey = /pass(?:word|wd)|secret|token|authorization|cookie|credential|^otp|api[_-]?key|app[_-]?key|hash$/i;
export const redactAuditData = (value, depth = 0) => {
    if (value === null || typeof value !== 'object') return value;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return value; // Date and other non-plain values pass through
    if (depth > 8) return '[TRUNCATED]';
    if (Array.isArray(value)) return value.map((item) => redactAuditData(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sensitiveKey.test(key) ? '[REDACTED]' : redactAuditData(item, depth + 1)]));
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
    branchId = null,
    created_at = new Date().toISOString(),
}) =>({
    userId,
    tenantId,
    action,
    tableName,
    recordId,
    oldData: redactAuditData(oldData),
    newData: redactAuditData(newData),
    branchId,
    created_at
})
