# 0012. Apply organization policy inside environment bounds

Status. Proposed in ticket 10.

## Decision

- Keep ADR 0011's environment role behavior for accounts an admin has not changed. An explicit role change takes precedence over `AGOS_FIRST_ADMINS` and persists across sign-ins and restarts. Read the effective role on every RPC call.
- Apply process limits at the next process start. Count live processes and the bytes of unique bundle blobs linked to each workspace. Link a bundle on upload with `--workspace` or when creating an app that uses it. Lowering a limit does not stop processes or remove data.
- Check whether a resource type is enabled when granting access and when admitting each call. Do not revoke existing grants or cancel calls that already started.
- Prune the expired prefix at startup, daily, or on request. Verify before pruning. Store the last removed sequence and hash and record the removal in the same transaction. Keep observations independently for future sharing checks. Do not accept a checkpoint for an event that retention removed, even when its hash is the retained chain's starting point.

## Consequences

Admins can delegate or remove roles without changing sign-in configuration. An operator must refresh a checkpoint before its event ages out. Verification without a checkpoint detects edits to retained events, not a suffix cut or a consistent rewrite.
