// Regex registry: the single source of truth for validation patterns. Look patterns up through
// compareToPattern (anchored yes/no checks) or PATTERNS directly when capture groups are needed.
// Every pattern is linear-time on bounded input (no nested quantifiers over overlapping classes).
export const PATTERNS = Object.freeze({
    alphanumeric: /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    // Unanchored, global: finds addresses inside free text (log metadata) so they can be masked. Inputs are length-capped.
    email_in_text: /[^\s@<>"']{1,64}@[^\s@<>"']{1,255}\.[^\s@<>"']{1,63}/g,
    password: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d\s])\S{8,}$/,
    // Letters (any script), single spaces, apostrophes, hyphens and periods.
    full_name: /^\p{L}[\p{L}\p{M}\p{N}.'’-]*(?: \p{L}[\p{L}\p{M}\p{N}.'’-]*)*$/u,
    sku: /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/,
    item_id: /^[1-9]\d*$/,
    digits: /^\d+$/,
    slug: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    // Platform dashboard: batch label in seeded usernames, and an existing account role name.
    seed_label: /^[a-z0-9]{2,8}$/,
    role_name: /^[a-z][a-z0-9_]{1,49}$/,
    uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    otp_code: /^\d{6}$/,
    idempotency_key: /^[A-Za-z0-9_.:-]{8,100}$/,
    iso_date: /^\d{4}-\d{2}-\d{2}$/,
    // Branch operations: a 24-hour local time (reporting deadline). Assets: the organization's own asset identifier.
    clock_time: /^([01]\d|2[0-3]):[0-5]\d$/,
    iso_datetime: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/,
    asset_tag: /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/,
    // Ticketing: bigint IDs and story points (at most 9999.99).
    bigint_id: /^[1-9]\d{0,18}$/,
    story_points: /^\d{1,4}(?:\.\d{1,2})?$/,
    // Integration event envelope and payload fields.
    event_id: /^[A-Za-z0-9._:-]{1,255}$/,
    event_type: /^[a-z][a-z0-9_.-]{1,99}$/,
    product_id: /^[A-Za-z0-9-]{1,100}$/,
    // Multi-branch: tenant-unique branch code, and the identifier an integration uses for its own location.
    branch_code: /^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/,
    external_branch_id: /^[A-Za-z0-9._:-]{1,100}$/,
    money_amount: /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/,
    // A money_amount that is exactly zero ("0", "0.0", "0.00"), so zero can be refused without converting money to a float.
    zero_amount: /^0(\.0{1,2})?$/,
    currency_code: /^[A-Z]{3}$/,
    // Capture groups: year, month, day, hour, minute, second, zone, sign, offset hour, offset minute.
    iso_timestamp: /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|([+-])(\d{2}):(\d{2}))$/,
    // Capture group 1 is the integration secret.
    bearer_authorization: /^Bearer ([A-Za-z0-9._~-]{32,256})$/,
    integration_events_path: /^\/integrations\/[1-9]\d*\/events\/?$/,
    // Bean Connect context read by the Forge app: server-to-server POST authenticated by the integration credential.
    integration_connect_context_path: /^\/integrations\/[1-9]\d*\/connect\/context\/?$/,
    // Automation engine key, and the provider-to-Bean callback path (raw body, signature-authenticated like integration events).
    automation_provider: /^[a-z][a-z0-9_-]{1,49}$/,
    automation_callback_path: /^\/automation-callbacks\/runs\/[1-9]\d*\/?$/,
    // Field names whose values are never logged or inspected for markup (credentials, one-time codes).
    sensitive_key: /pass(?:word|wd)|secret|token|authorization|cookie|credential|^code$|^otp|api[_-]?key|app[_-]?key|hash$/i,
    // HTML injection detection (see findUnsafeInput). Each is a separate, simple, bounded pattern.
    // Elements that execute or load active content on their own; other tags only fail with a handler or scheme.
    html_dangerous_tag: /<\s*\/?\s*(?:script|iframe|frame|frameset|object|embed|applet|meta|link|style|base|form|svg|math|template|noscript|xml)\b/i,
    html_dangerous_attribute: /<[a-z!/?][^<>]*[\s/"'](?:on[a-z]+|srcdoc|formaction|xlink:href)\s*=/i,
    html_comment: /<!--|<!\[CDATA\[/i,
    dangerous_url_scheme: /\b(?:javascript|vbscript|livescript)\s*:|\bdata\s*:\s*(?:text\/html|image\/svg\+xml|application\/(?:x-)?javascript)/i,
    html_entity: /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(lt|gt|quot|apos|amp|colon|tab|newline|lpar|rpar|sol));?/gi,
    url_control_characters: /[\u0000-\u001f\u007f]/g,
});

export const compareToPattern = (value, pattern) => Object.hasOwn(PATTERNS, pattern) && PATTERNS[pattern].test(value);

export const inRangeOfLength = (value, min, max) => {
    return value.length >= min && value.length <= max;
};

export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Route and query IDs arrive as strings; returns a safe positive integer or null.
export const parsePositiveId = (value) => typeof value === 'string' && compareToPattern(value, 'item_id')
    && Number.isSafeInteger(Number(value)) ? Number(value) : null;

// Parses optional `from`/`to` query timestamps. With defaultDays, a missing bound
// defaults to [to - defaultDays, now]; maxDays caps the window size.
export const parseTimestampRange = (query, { defaultDays = null, maxDays = null, now = new Date() } = {}) => {
    const parsed = {};
    for (const key of ['from', 'to']) {
        if (query?.[key] === undefined) continue;
        const timestamp = typeof query[key] === 'string' ? Date.parse(query[key]) : Number.NaN;
        if (!Number.isFinite(timestamp)) return { error: `${key} must be a valid timestamp.` };
        parsed[key] = new Date(timestamp);
    }
    let { from = null, to = null } = parsed;
    if (defaultDays !== null) {
        to ??= now;
        from ??= new Date(to.getTime() - defaultDays * 86_400_000);
    }
    if (from && to && from > to) return { error: 'from must not be later than to.' };
    if (maxDays !== null && from && to && to - from > maxDays * 86_400_000) return { error: `The time window may not exceed ${maxDays} days.` };
    return { from, to, error: null };
};

// ---- HTML injection detection -------------------------------------------------------------------
// Detection, not sanitization: input is never rewritten. A match means the request is rejected.
// Bean returns JSON and clients must encode on output; this is defense in depth (bean-docs/docs/ENDPOINT_CONVENTION.md).

const namedEntities = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', colon: ':', tab: '\t', newline: '\n', lpar: '(', rpar: ')', sol: '/' };
const decodeEntities = (text) => text.replace(PATTERNS.html_entity, (match, decimal, hex, name) => {
    const codePoint = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : null;
    if (codePoint === null) return namedEntities[name.toLowerCase()];
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
});
const decodePercent = (text) => {
    if (!text.includes('%')) return text;
    try { return decodeURIComponent(text); } catch { return text; }
};

// The views a browser could interpret: raw, entity/percent decoded (twice, for double encoding),
// and with the control characters browsers ignore inside URL schemes removed.
const interpretations = (text) => {
    const once = decodeEntities(decodePercent(text));
    const twice = decodeEntities(decodePercent(once));
    return [...new Set([text, once, twice])].flatMap((view) => [view, view.replace(PATTERNS.url_control_characters, '')]);
};

const unsafeChecks = [
    ['html_dangerous_tag', 'dangerous_tag'],
    ['html_dangerous_attribute', 'event_handler_attribute'],
    ['html_comment', 'html_comment'],
    ['dangerous_url_scheme', 'dangerous_url_scheme'],
];

// Returns the reason a string is unsafe, or null. Plain prose such as "a < b" or "use the <div> tag" passes.
export const findUnsafeMarkup = (text) => {
    if (typeof text !== 'string' || !/[<:&%]/.test(text)) return null;
    for (const view of interpretations(text)) {
        for (const [pattern, reason] of unsafeChecks) {
            if (PATTERNS[pattern].test(view)) return reason;
        }
    }
    return null;
};

export const unsafeInputLimits = Object.freeze({ maxDepth: 32, maxNodes: 10_000 });

// Walks a parsed request value (JSON body or query). Strings and object keys are checked; numbers,
// booleans and null are safe; anything else (functions, bigint, symbols) cannot come from a parser
// and is rejected. Keys matching PATTERNS.sensitive_key (passwords, tokens, codes) are skipped
// because they are never rendered and may legitimately contain markup characters.
// Returns null or { path, reason }.
export const findUnsafeInput = (value, { limits = unsafeInputLimits, skipKey = (key) => PATTERNS.sensitive_key.test(key) } = {}) => {
    let nodes = 0;
    const visit = (current, path, depth) => {
        nodes += 1;
        if (nodes > limits.maxNodes || depth > limits.maxDepth) return { path, reason: 'too_complex' };
        if (current === null || current === undefined || typeof current === 'number' || typeof current === 'boolean') return null;
        if (typeof current === 'string') {
            const reason = findUnsafeMarkup(current);
            return reason ? { path, reason } : null;
        }
        if (Array.isArray(current)) {
            for (let index = 0; index < current.length; index += 1) {
                const issue = visit(current[index], `${path}[${index}]`, depth + 1);
                if (issue) return issue;
            }
            return null;
        }
        if (typeof current === 'object') {
            for (const [key, child] of Object.entries(current)) {
                const childPath = path ? `${path}.${key}` : key;
                const keyReason = findUnsafeMarkup(key);
                if (keyReason) return { path: childPath, reason: keyReason };
                if (skipKey(key)) continue;
                const issue = visit(child, childPath, depth + 1);
                if (issue) return issue;
            }
            return null;
        }
        return { path, reason: 'unsupported_type' };
    };
    return visit(value, '', 0);
};
