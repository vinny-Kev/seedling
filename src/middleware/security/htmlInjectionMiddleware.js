import { logger } from '../../util/breadcrumb.js';
import { findUnsafeInput } from '../../util/validations.js';
import { flagRequest } from './requestAnomaly.js';

// Rejects request bodies and query strings that carry executable markup (script-capable tags,
// event-handler attributes, dangerous URL schemes), including entity/percent-encoded and nested forms.
// Detection only: accepted input is never rewritten. Credentials and one-time codes are not inspected
// (PATTERNS.sensitive_key). Clients must still encode output; see bean-docs/docs/ENDPOINT_CONVENTION.md.
export const unsafeInputMessage = 'The request contains content that is not allowed.';

export const inspectRequestInput = (req) => {
    for (const [source, value] of [['body', req.body], ['query', req.query]]) {
        const issue = findUnsafeInput(value);
        if (issue) return { source, field: issue.path || null, reason: issue.reason };
    }
    return null;
};

export const rejectUnsafeInput = (req, res, next) => {
    const issue = inspectRequestInput(req);
    if (!issue) return next();
    flagRequest(req, 'suspicious', `unsafe_input:${issue.reason}`);
    logger.warn('unsafe_input_rejected', issue);
    // `message` keeps the older modules' contract; `error` is the common envelope.
    return res.status(400).json({
        message: unsafeInputMessage,
        error: { code: 'UNSAFE_INPUT', message: unsafeInputMessage, field: issue.field, requestId: req.requestId },
    });
};
