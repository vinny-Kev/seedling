# Multi-tenancy and authorization

## Roles

| Permission | operator | admin |
|---|---|---|
| Read catalog and stock history | yes | yes |
| Stock in and stock out | yes | yes |
| Adjust stock, manage catalog, members, settings, read audit log | | yes |

The table lives in `src/tenants/tenantPermissions.js`. Roles are per membership: being an admin of one tenant grants
nothing in another, and there are no account-wide roles.

## Membership changes

Two admins could demote each other at the same instant, each having passed the permission check. Membership
changes therefore lock the tenant row (`FOR UPDATE`) and re-read the caller's role under the lock, so the second
request sees that its caller is no longer an admin. `test/tenancy.test.js` holds the lock open while both requests
are in flight to force that interleaving.

A tenant always keeps one admin: you cannot change your own role, and the last admin cannot leave.

## Isolation considerations

- Non-members get `404`, not `403`, so tenant IDs cannot be probed. Another tenant's product or category looks
  exactly like a missing one.
- The tenant ID is never taken from a request body.
- The membership check on non-membership routes reads a snapshot. A member removed while their stock movement is
  being processed can have that one request complete.
- Sign-up, sign-in and sign-out entries have no tenant, so no tenant's audit view shows them.
- An admin can add any registered email to their organization without that person's consent, and learns from the
  answer whether the account exists and its username. Attempts are limited to 30 an hour per admin. The admin
  gains no access to anything of that person's. Invitations with acceptance would close this.
