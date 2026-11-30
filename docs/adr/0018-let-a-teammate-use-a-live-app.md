# 0018. Let a named teammate use a live App

Status. Proposed in the [read-through sharing feature](../../.scratch/read-through-sharing/spec.md).

## Context

A recipient can read a chat snapshot and install a Blueprint. Neither lets a teammate open the owner's running App. `AppAccess.#grant` allows only the owner, and the App Gateway checks it on every request. The Shell refuses to serve a published App. No path exists for a non-owner.

This is a product call, not only a security one. A live App lets another person write to the owner's App state. This record is ordered after [ADR 0017](0017-share-sourced-work-with-readers-of-its-sources.md) and after the snapshot work, so those stand alone if the call goes the other way.

## Decision

1. An **App share** is a revocable recipient grant, a new kind `app_share` in `recipient_grant`. It lets one named user of the same org open the owner's running App and invoke the same approved operations as the owner. It grants no workspace, resource, grant, Bundle, process, publication, or access-policy management. The recipient cannot reshare.
2. There is one level, **usar**. The recipient can view and operate. A write by the recipient goes through `dispatch` with the existing grant rules, so a write that waits for approval still waits for the owner. The audit log attributes each call to the recipient.
3. A recipient never gets a process of their own. The Shell runs an App with the caller's identity, `Kernel.#find` accepts only the process actor, and the store requires workspace ownership. A process of their own would need workspace ownership and would split the App's state.
	- The kernel invokes the owner's App process through one internal path. The path is bound to the App, the share, and the operations that the trusted renderer allows.
	- The process keeps the owner's scope. The audit event of each call records the recipient as the person acting, in `on_behalf_of` or a caller field. Owner authority and recipient attribution stay distinct.
	- The owner checks on RPC start and invoke stay unchanged.
4. One decision function, `AppAccess.decide(user, appId) -> owner | recipient(shareId) | denied`, serves the App Gateway and the Shell app routes. It replaces the owner-only `#grant` in the App Gateway. A recipient passes when the share is live, the App exists, and `verifyRequirements(recipient, the App's effective requirements now)` passes. The effective requirements are defined in [ADR 0017](0017-share-sourced-work-with-readers-of-its-sources.md). The kernel checks on every request.
5. The places where an App opens follow [ADR 0014](0014-protect-app-web-access.md).
	- An unpublished App opens for a recipient in the Shell at `/shell/shared-apps/<shareId>` with the trusted renderer.
	- A published App opens only through the App Gateway, which admits a recipient with the deployment's default provider. Identity links and alternate providers stay owner-only. An App whose access policy names an alternate OIDC provider is ineligible for recipient access in this plan. A recipient sees the generic denial "No tienes acceso a esta app." A separate recipient sign-in path for alternate providers is a follow-up.
	- The Shell keeps refusing to serve a published App.
	- A sourced App can be published. The refusal in `AppAccess.publish` moves onto the ledger, and a sourced publication is a sourced live control.
6. Revocation and growth.
	- A revoked share denies the next request.
	- When the App's effective requirements grow, the recipient's sessions end. The next request is allowed only if the recipient passes the new set. Growth does not deny a recipient who is entitled to every new requirement.
	- App Gateway sessions of recipients are bound to the share and to a requirement version. They end when either changes.
7. In-flight requests are rechecked. The Shell route and the App Gateway both recheck the share, its requirement version, and the current policy after the App answers and before the result is serialized. A request whose authorization lapsed while it ran returns the denial, not the data.
8. Blueprints stay source-free. Sharing a sourced App as a Blueprint stays refused.

## Supersedes

- In the Consequences of [ADR 0014](0014-protect-app-web-access.md), the phrase "live access by a recipient" in the list of what the first implementation does not include.
- In the [Chat Shell spec](../../.scratch/chat-shell/spec.md), the phrase "collaborative or live app state" in the list of sharing exclusions.

## Alternatives rejected

- **A read-only live level, "ver".** It would let a teammate watch an App without writing to it. It is considered and deferred, not refused.
- **Give the recipient a process of their own.** The store requires workspace ownership to start one, so the recipient would need to own a workspace for the App. It would also split the App's state between two processes. Rejected.

## Consequences

- A recipient can change the owner's App state. Revoking the share stops new requests. It does not undo the writes that the recipient already made.
- Approval stays with the owner. A recipient's write that needs approval waits in the owner's queue, and the audit log names the recipient.
- A sourced App opens only for a recipient who passes `verifyRequirements`. The next request after a policy edit is denied, and so is the next request after the effective requirements grow, unless the recipient passes the new set. The recipient sees "No tienes acceso a las fuentes de este contenido". A request that was in flight when the policy changed is denied as well.
- The kernel gains one internal invoke path for recipients. It touches `server.ts`, `kernel.ts`, `store.ts`, the `dispatch` audit, and the Shell routes. The tickets name the files.
- The App Gateway changes its decision from "is the owner" to `AppAccess.decide`. The owner path must not slow down. The tickets set a budget for both paths.
- If the product call goes the other way, tickets 04 and 05 of the feature stay blocked and tickets 01 to 03 still ship.
