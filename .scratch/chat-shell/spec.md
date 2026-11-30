# Chat Shell and agentic apps

Sign in, ask a question, and watch the answer arrive. Bring in approved MCP sources, turn an answer or a blank brief into an app, and share eligible work with a named teammate. Open a protected app at its own address and choose which identity provider signs its owner in. Brand the same Shell for an organization or a personal installation without editing chat or app components.

## What to build, in landing order

| PR | Delivers | Waits for | Main files |
|---|---|---|---|
| [01](issues/01-stream-the-first-chat-reply.md) | Sign in and stream a reply | Kernel spine | `packages/shell`, `packages/agent`, kernel HTTP and OIDC |
| [01a](issues/01a-render-generative-ui.md) | See a generated summary and checklist in chat and in a read-only app preview | 01 | Agent catalog tool and Shell renderer |
| [02](issues/02-keep-private-chat-history.md) | Reopen a private chat | 01 | Shell chat routes, kernel chat store |
| [03](issues/03-brand-the-shell-with-a-theme.md) | Switch the default brand and personal theme | 01 | Shell theme, settings, static assets |
| [04](issues/04-answer-from-approved-mcp-sources.md) | Cite two approved MCP sources in one chat | 02 | Agent tools, connector client, kernel connector policy and provenance, Shell sources |
| [05](issues/05-create-an-app-from-a-brief.md) | Confirm and run a mini app from a blank brief | 02, 01a | Agent app drafts, kernel bundles and processes, Shell app panel |
| [06](issues/06-build-a-mini-app-from-sources.md) | Turn selected source rows into a private app | 04, 05 | Draft inputs, kernel provenance, Shell data preview |
| [07](issues/07-share-a-private-chat-snapshot.md) | Share and revoke a chat snapshot | 04 | Kernel share records, Shell chat share and recipient view |
| [08](issues/08-share-an-app-as-a-blueprint.md) | Share an app the recipient can install | 06, 07 | Kernel Blueprint export and import, Shell app share |
| [09](issues/09-open-an-app-behind-the-access-gateway.md) | Open a deployed app only after its owner signs in | Kernel spine and this plan update | App Gateway HTTP entry point, kernel authorization, deployment config |
| [10](issues/10-choose-an-oidc-provider-for-an-app.md) | Use your own approved OIDC provider for an app | 05, 09 | App Gateway OIDC config and identity links, Shell app settings |

Start 01 from `main` after the original plan lands. After 01, branch 01a, 02, and 03 independently. After 02, start 04. Start 05 after both 02 and 01a land. After 04, start 07 without waiting for 05 or 06. Start 06 only after 04 and 05 land. Start 08 only after 06 and 07 land. Start 09 after the App Gateway plan update lands, without waiting for the Shell. Start 10 after 05 and 09 land. Branch from updated `main` at each step. Tickets in the same wave own separate route or component files. Shared migration registration and route indexes may need a clean rebase.

Every PR changes a user flow. The operator reviews the screenshot or recording before it merges. Put unit results, the live proof, and the performance comparison in the PR. Check the dependency boxes against merged work, not open PRs.

## Proposed Shell

| Area | Desktop | Narrow screen |
|---|---|---|
| Navigation | Left rail with workspace, **Nuevo chat**, **Chats**, **Apps**, and **Configuración** | Drawer with the same labels and reachability |
| Chat | Center transcript with readable line length. Composer stays below the conversation. | One column. The composer stays reachable with the keyboard open. |
| Sources | **Fuentes** in the composer. The person chooses sources for the turn. Inline citations open a details panel. | Source picker and citations open as sheets. |
| App | **Crear app** in **Apps** starts blank. A chat can also propose an **App en borrador** beside the transcript. | The draft opens on its own screen. Back returns to the same chat. |
| Share | **Compartir** shows what is included before the owner chooses a recipient. An ineligible item says why. | The same review appears in a dialog with a visible cancel option. |

Default design: neutral light and dark surfaces, indigo accent, system font stack, visible focus rings. Use one column for a conversation until a person opens a citation or draft. Suggested prompts on an empty chat make the first action clear; hide them once the transcript has content. During a reply, show **Detener** without moving keyboard focus. Distinguish a decision to stop from a failure and make retry explicit. Announce completion or error without reading every streamed token to a screen reader. The base layout and two visibly different themes must pass keyboard, contrast, and narrow-width checks.

Keep the default design in a versioned `ThemePreset` contract with semantic colors, fonts, scale, radius, and a bundled logo. The installation chooses a default preset. The person chooses one of the installed presets and light, dark, or system mode. Map those tokens once to the CSS variables used by Shell, the trusted app renderer, and AI Elements. A rebrand should add a preset and a local asset without editing feature code. No arbitrary CSS, JavaScript, remote fonts, runtime theme editor, or per-org theme administration in this milestone.

## Architecture and ownership

| Owner | Records or inputs | Boundary |
|---|---|---|
| Kernel | `Chat`, `Turn`, `AppDraft`, source provenance, share records, existing App and Bundle state | Validates org, user, workspace, object, and operation. Only the kernel can mutate durable data or authorize app execution. |
| Agent | Validated input, model selection, limits, and typed turns and tools | Accepts a narrow kernel port. Does not hold DB, OIDC, guest-process, or general network access APIs. It proposes work but cannot create an App or share anything. |
| Connector | Configured source, one purpose-built read schema, and credential | Trusted server code only. Scope is checked by the kernel before the call. Selected sources are operation allowances, not new guest bindings. |
| Shell | AI SDK UI message parts, draft preview, valid theme preset, recipient views | React on the same origin. Display state and transport only. Web requests and model output confer no permissions. |

After ticket 02, use an owner-scoped `Chat{id, orgId, workspaceId, ownerId}` and ordered `Turn{id, chatId, requestId, state, messages}`. The server owns IDs, history, and transitions. One in-flight turn per chat. Cancel or failure leaves an explicit terminal state and no implicit re-run. Map validated message parts to the AI SDK UI protocol at the transport boundary. Do not let the client post an authoritative transcript after 01.

Use AI SDK Core for inference and the bounded tool loop. Use AI SDK UI `useChat` from `@ai-sdk/react` with `DefaultChatTransport` for the client. Copy selected [AI Elements from shadcn/ui](https://ui.shadcn.com/docs/ai-elements), not the Next.js template. Build React assets with Vite and browser-only JSX and DOM settings. The Node HTTP server serves the build and an authenticated AI SDK [UI message stream](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol). Keep OIDC and Cap'n Web paths as they are. Reuse the kernel's cookie and identity resolver for Shell requests. Check exact Origin on writes, including chat POST. Bound and cancel work on disconnect. Resolve identity before tool, commit, or share operations. End an open response on logout or expiry. Do not put tokens in client code or introduce a second session implementation.

Configure one allowed server-side model and one operator-approved endpoint, including a local OpenAI-compatible endpoint. Opt in before an external endpoint may receive workspace data. Use a deterministic streaming endpoint and the existing test issuer for live tests. An isolated probe on Node 26 installed AI SDK `7.0.183` with the repo's pnpm policies and emitted two text deltas and `[DONE]` from `node:http`. A separate probe built one copied AI Elements Message component with Vite and TypeScript, without relaxing pnpm settings. Neither probe verifies the full UI, real inference, disconnect handling, or reverse proxy behavior. Resume of interrupted streams is out of scope.

**Alternative:** a standalone SSR application and separate agent API could scale independently, but would add an identity handoff and another deployment before a single chat works. Keep module boundaries in one Node process in this milestone. Deploy no SaaS by default. Move inference out of process if measured kernel health calls for it.

### MCP and apps

Use a versioned, bounded UI catalog for read-only summaries and checklists. The Agent returns validated catalog data as an AI SDK tool result. Chat and app previews use the same trusted renderer. A catalog payload is not an `AppSpec` and cannot create an App or change its state. See [ADR 0015](../../docs/adr/0015-generative-ui-catalog.md).

Use an [MCP client](https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools) in trusted server code. An operator configures the exact HTTPS endpoints, credential references, read methods, and workspace scope. The browser supplies source IDs only. Retain the kernel's deny-by-default policy. No redirects, arbitrary URLs, tool writes, token passthrough, remote tool registration, or inherited guest access. Restrict egress to approved origins and bound steps, arguments, results, and time. MCP text is untrusted input. Authorize each call using the intersection of user, workspace, selected source, and server allowlist. MVP server credentials are only for datasets approved for all entitled users, not a substitute for user-delegated ACLs.

Record use of an external source on the chat before its response can reach the model or user. Keep the restriction across retry, restart, and derivative drafts or apps. Clearing a selection or deleting the source cannot make the chat shareable again. Retain only the bounded structured fields and excerpts needed for owner citations and row selection. Cite only server-issued references. Do not expose raw connector payloads or credentials in browser tool parts, public errors, or audit entries. Existing kernel Observations describe guest reads and are not proof that a recipient can see a connector result.

An `AppDraft` has a versioned, bounded `AppSpec` and origin metadata. Start with a single useful app family, a list that supports adding, listing, and checking off items. Use typed fields and fixed controls. Preview separately from creating the App. Confirm through the kernel to compile the spec with a trusted template into an immutable Bundle and start it in the container driver. Store app state using the existing granted resource API. No generated JavaScript, arbitrary iframe HTML, or model-selected grants. Never put source rows in the Bundle. A sourced app gets an owner-confirmed, private seed in app state and no live connector binding.

### Protected app access

The [App Gateway](../../docs/adr/0014-protect-app-web-access.md) borrows the access check in front of each app from [Google Identity-Aware Proxy](https://docs.cloud.google.com/iap/docs/concepts-overview). It does not require Google Cloud. An operator publishes an eligible App at a dedicated HTTPS origin. The kernel checks an app-scoped session and current ownership before the trusted renderer serves the running app. Draft previews and Shell management stay on the Shell origin. The first release supports owner access to a source-free App, not traffic forwarding to arbitrary servers.

The default sign-in uses the deployment's OIDC provider. The operator can register another OIDC provider for the org using their own client and a server-side secret reference. In **Acceso a la app**, the owner links their account at the selected provider before activating it. The new provider affects only that App. The Shell login still uses the main provider and lets the owner change or disable an app's sign-in if the app provider fails.

### Sharing

Use explicit grants to named users in the same org. The link is a locator, not a credential. Recheck recipient, org, and revocation on every read or install. Grant no workspace, raw Bundle, guest RPC, or process access. Owners see and revoke grants. Recipients see either an immutable read-only chat snapshot or a Blueprint they can install into their own workspace. The Blueprint contains a versioned source-free spec and no state, prompts, connector data, or grants. Install creates separately owned state and never starts the original App.

Keep MCP-sourced chats and derived apps private in this milestone. Check the restriction on the server even if the UI hides the button. Preview the exact content that will be shared. No public links, anonymous viewers, signed URLs that grant access by themselves, collaborative or live app state, copied private datasets, or cross-org sharing. A Blueprint never carries an App Gateway route, provider, identity link, or session. Revocation stops future reads or installs, not screenshots or already-installed copies.

**Superseded in part.** [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) supersedes the sentence "Keep MCP-sourced chats and derived apps private in this milestone" and the phrase "recipient source ACL verification" in the out-of-scope list. [ADR 0018](../../docs/adr/0018-let-a-teammate-use-a-live-app.md) supersedes the phrase "collaborative or live app state" in the sharing exclusions. Together they answer the last sentence of **Verification and handoff**, which asks for recipient permission checks against actual data. Both ADRs are accepted. The [read-through sharing feature](../read-through-sharing/spec.md) plans the work. The text above stays as written for this milestone.

## Verification and handoff

Use `pnpm check` in every PR. For kernel or driver changes, include a unit or conformance test that fails without the change and a working control for refusals. A live proof uses the real browser, server, and runtime that the feature changes. Use fixtures for the issuer, model endpoint, and MCP sources. Screenshots or video should show success and a meaningful denial, not fixture credentials or user data.

Measure the parent before the change on the same machine. Use the same fixture data, warm-up, and 30 measured requests for p95 comparisons. When a route is new, record the named control from the ticket and report the new route separately. Budgets in these tickets are targets, not measured results. Keep the [kernel spine budgets](../kernel-spine/spec.md#perf-budgets) for existing paths.

This milestone does not include general-purpose code generation, MCP OAuth or writes, an app marketplace, workflow automation, dynamic model provider choice, recipient source ACL verification, or building an editor for brand presets. Live shared apps and chat sharing with external sources need recipient permission checks against actual data and a different review.

The sequence follows three decisions: keep the first chat whole before adding features, give durable records one owner, and keep permission checks at the boundary. See the [Cloudflare OS comparison](../../docs/cloudflare-os.md) for inspiration, not a parity list.
