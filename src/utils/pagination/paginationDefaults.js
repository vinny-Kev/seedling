// Default page for fetch services. Always bounded: a request without paging parameters gets the first 20 rows
// (QA-002), never an unbounded result set.
export const DEFAULT_PAGINATION = Object.freeze({ limit: 20, offset: 0 });

export const resolvePagination = (pagination) => pagination ?? DEFAULT_PAGINATION;
