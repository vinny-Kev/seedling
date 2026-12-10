// Regex registry: the single source of truth for validation patterns. Look patterns up through
// compareToPattern (anchored yes/no checks) or PATTERNS directly when capture groups are needed.
// Every pattern is linear-time on bounded input (no nested quantifiers over overlapping classes).
export const PATTERNS = Object.freeze({
    username: /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    password: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d\s])\S{8,}$/,
    // Letters (any script), single spaces, apostrophes, hyphens and periods.
    full_name: /^\p{L}[\p{L}\p{M}\p{N}.'’-]*(?: \p{L}[\p{L}\p{M}\p{N}.'’-]*)*$/u,
    sku: /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/,
    item_id: /^[1-9]\d*$/,
    digits: /^\d+$/,
    slug: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    timestamp: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/,
    idempotency_key: /^[A-Za-z0-9_.:-]{8,100}$/,
    // Field names whose values are never written to logs or audit rows.
    sensitive_key: /pass(?:word|wd)|secret|token|authorization|cookie|credential|api[_-]?key|hash$/i,
});

export const compareToPattern = (value, pattern) => Object.hasOwn(PATTERNS, pattern) && PATTERNS[pattern].test(value);

export const inRangeOfLength = (value, min, max) => {
    return value.length >= min && value.length <= max;
};

export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Route and query IDs arrive as strings; returns a safe positive integer or null.
export const parsePositiveId = (value) => typeof value === 'string' && compareToPattern(value, 'item_id')
    && Number.isSafeInteger(Number(value)) ? Number(value) : null;

// Optional or required trimmed text. Returns undefined when invalid.
export const text = (value, max, { min = 1 } = {}) => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return inRangeOfLength(trimmed, min, max) ? trimmed : undefined;
};

export const hasOnlyKeys = (body, keys) => isPlainObject(body) && Object.keys(body).every((key) => keys.includes(key));
