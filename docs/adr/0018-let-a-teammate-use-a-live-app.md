# 0018. Let a named teammate use a live App

Status. Proposed in the [read-through sharing feature](../../.scratch/read-through-sharing/spec.md).

## Context

A recipient can read a chat snapshot and install a Blueprint. Neither lets a teammate open the owner's running App. `AppAccess.#grant` allows only the owner, and the App Gateway checks it on every request. The Shell refuses to serve a published App. No path exists for a non-owner.

This is a product call, not only a security one. A live App lets another person write to the owner's App state. This record is ordered after [ADR 0017](0017-share-sourced-work-with-readers-of-its-sources.md) and after the snapshot work, so those stand alone if the call goes the other way.

## Decision

1. An **App share** is a revocable recipient grant, a new kind `app_share` in `recipient_grant`. It lets one named user of the same org open the owner's running App and invoke the same approved operations as the owner. It grants no workspace, resource, grant, Bundle, process, publication, or access-policy management. The recipient cannot reshare.
2. There is one level, **usar**. The recipient can view and operate. A write by the recipient goes through `dispatch` with the existing grant rules, so a write that waits for approval still waits for the owner. The audit log attributes each call to the recipient.
3. One decision function, `AppAccess.decide(user, appId) -> owner | recipient(shareId) | denied`, serves the App Gateway and the Shell app routes. It replaces the owner-only `#grant` in the App Gateway. A recipient passes when the share is live, the App exists, and `verifyRequirements(recipient, the App's ledger now)` passes. The kernel checks on every request.
4. The places where an App opens follow [ADR 0014](0014-protect-app-web-access.md).
	- An unpublished App opens for a recipient in the Shell at `/shell/shared-apps/<shareId>` with the trusted renderer.
	- A published App opens only through the App Gateway, which admits a recipient with the deployment's default provider. Identity links and alternate providers stay owner-only.
	- The Shell keeps refusing to serve a published App.
5. The next request of a recipient is denied when the App's ledger grows or when the share is revoked. App Gateway sessions of recipients are bound to the share and to a requirement version. They end when either changes.
6. Blueprints stay source-free. Sharing a sourced App as a Blueprint stays refused.

## Supersedes

- In the Consequences of [ADR 0014](0014-protect-app-web-access.md), the phrase "live access by a recipient" in the list of what the first implementation does not include.
- In the [Chat Shell spec](../../.scratch/chat-shell/spec.md), the phrase "collaborative or live app state" in the list of sharing exclusions.

## Alternatives rejected

- **A read-only live level, "ver".** It would let a teammate watch an App without writing to it. It is considered and deferred, not refused.

## Consequences

- A recipient can change the owner's App state. Revoking the share stops new requests. It does not undo the writes that the recipient already made.
- Approval stays with the owner. A recipient's write that needs approval waits in the owner's queue, and the audit log names the recipient.
- A sourced App opens only for a recipient who passes `verifyRequirements`. The next request after a policy edit or a ledger change is denied, and the recipient sees "No tienes acceso a las fuentes de este contenido".
- The App Gateway changes its decision from "is the owner" to `AppAccess.decide`. The owner path must not slow down. The tickets set a budget for both paths.
- If the product call goes the other way, tickets 03 and 04 of the feature stay blocked and tickets 01 and 02 still ship.
