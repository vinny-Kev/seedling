# Error handling and trade-offs

## Errors

- Services return `{ status, body }`. A status of 400 or more rolls the transaction back.
- Uniqueness and reference errors are decided by the database. `errorMiddleware.js` maps constraint names to
  responses, which avoids check-then-insert races.
- A value PostgreSQL cannot store (a NUL byte, an over-long string) is a `400`.
- Unknown errors return a generic `500` with a request ID. Messages, SQL and request bodies are not logged.

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| Application-level isolation | Simple, visible in every query | One forgotten filter leaks data |
| Pessimistic row lock | Simple and correct for contended stock | A very busy product serializes its movements |
| Stored balance plus ledger | Fast reads, full history | Two writes that must stay together |
| Server-side sessions in PostgreSQL | Immediate revocation, no extra service | A database read per request |
| No email features | No mail service needed to run | No verification or password recovery |
| In-memory rate limits | No extra infrastructure | Limits apply per instance |

## Not done

Row-Level Security, invitations, password reset, MFA, tenant deletion, multiple warehouses, reserved stock,
purchase or sales orders, CSV import, CI and a deployment image.
