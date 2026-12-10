import { randomUUID } from 'node:crypto';
import { logger, startRequestLifecycle } from '../util/breadcrumb.js';

// First middleware: one request ID (header, logs, error bodies) and request_start/request_finish logs.
export const requestContext = (req, res, next) => {
    req.requestId = randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    return startRequestLifecycle(req, res, next);
};

export const notFoundHandler = (req, res) => res.status(404).json({
    error: { code: 'NOT_FOUND', message: 'The requested resource was not found.', requestId: req.requestId },
});

// Database constraints are the last word on uniqueness and references; this turns their names into responses.
const constraints = {
    tenants_slug_key: [409, 'TENANT_SLUG_TAKEN', 'That tenant slug is already in use.'],
    uq_categories_tenant_name: [409, 'CATEGORY_NAME_TAKEN', 'A category with this name already exists.'],
    uq_products_tenant_sku: [409, 'SKU_TAKEN', 'A product with this SKU already exists.'],
    fk_products_category: [422, 'CATEGORY_NOT_FOUND', 'Category not found.'],
};

export const errorHandler = (error, req, res, _next) => {
    const [status, code, message] = constraints[error.constraint]
        // SQLSTATE class 22 (data exception): a NUL byte, an impossible date, a value too long for its column.
        ?? (error.code?.startsWith('22') ? [400, 'INVALID_INPUT', 'The request contains a value that cannot be stored.']
            : error.type === 'entity.too.large' ? [413, 'PAYLOAD_TOO_LARGE', 'Request payload is too large.']
                // The body parser tags its own errors with `type` and a 4xx status.
                : error.type && error.status < 500 ? [error.status, 'BAD_REQUEST', 'Request could not be parsed.']
                    : [500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred.']);

    // Do not log the error message, request body, SQL, headers, or environment values.
    if (status >= 500) {
        logger.error('request_error', {
            status, code, errorName: error.name,
            ...(error.code && { databaseCode: error.code }),
            ...(error.constraint && { databaseConstraint: error.constraint }),
        });
    }
    if (res.headersSent) return res.end();
    return res.status(status).json({ error: { code, message, requestId: req.requestId } });
};
