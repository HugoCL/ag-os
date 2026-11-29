# Generative UI for chat and apps

Research snapshot: 2026-11-29. Recommendation: use AI SDK UI for the chat stream and an A2UI-inspired, ag-os-owned catalog for the payload. Share the React renderer between chat and app views. Do not claim A2UI wire compatibility.

## What exists

[PR #21](https://github.com/HugoCL/ag-os/pull/21) is open and mergeable from `feat/stream-first-chat-reply` into `main`. At the checked head, `d1afbba`, `packages/agent/src/reply.ts` calls `streamText` with one approved OpenAI-compatible model and no tools. `packages/kernel/src/shell-http.ts` serves the authenticated stream and accepts only `{prompt}`. `packages/shell/src/main.tsx` uses `useChat` and `DefaultChatTransport` but flattens every message to text. `packages/kernel/src/test-model.ts` sends only text deltas. The Shell and Agent packages do not exist on current `main` (`1fd9257` at the check).

The [Shell plan](spec.md) and [ADR 0013](../../docs/adr/0013-shell-transport-and-agent-authority.md) exclude generated JavaScript and arbitrary iframe HTML. Ticket [05](issues/05-create-an-app-from-a-brief.md) owns `AppDraft`, `AppSpec`, the trusted Bundle template, and a real running checklist app. It depends on [02](issues/02-keep-private-chat-history.md). There is no app view in #21. The kernel retains ownership of durable state, execution, and grants. Catalog data grants none of those powers.

## Why combine the two approaches

| Option | What it adds | Fit |
|---|---|---|
| [A2UI v1.0](https://a2ui.org/specification/v1.0-a2ui/) | Declarative JSON messages create surfaces, update component trees and data models, and delete surfaces. The transport frames messages as JSONL, SSE, or other delimited messages. [Catalog schemas](https://a2ui.org/concepts/catalogs/) map allowed component and function names to trusted implementations in [native renderers](https://a2ui.org/concepts/sdks/), including React, Lit, Angular, and Flutter. | Useful when remote agents and multiple client stacks need to share an interoperable UI protocol. Our first slice needs neither surface patches, reactive data models, nor action dispatch. Adopting the protocol now would add a second parser and surface lifecycle to the existing chat stream. |
| [AI SDK UI generative UI](https://ai-sdk.dev/docs/ai-sdk-ui/generative-user-interfaces) | `streamText` supplies tools with typed input and output. `useChat` handles streamed tool parts, and the app chooses trusted React components for completed outputs. AI Elements supplies UI components, not a wire protocol or validator. | Fits #21's Vite, React, and SSE stack. A tool per widget would tie app rendering to chat message types. One tool carrying a transport-independent catalog avoids that coupling. |

[AI SDK RSC `streamUI`](https://ai-sdk.dev/docs/reference/ai-sdk-rsc/stream-ui) is still documented and published. Upstream calls RSC **experimental** and [recommends AI SDK UI for production](https://ai-sdk.dev/docs/ai-sdk-rsc/migrating-to-ui). The package has no npm deprecation marker. Do not introduce RSC or Next.js for this client-rendered Shell.

The npm `latest` tags checked on 2026-11-29 were `ai@7.0.184`, `@ai-sdk/react@4.0.189`, `@ai-sdk/openai-compatible@3.0.96`, `@ai-sdk/rsc@3.0.184`, `ai-elements@1.9.1`, `@a2ui/react@0.16.1`, `@a2ui/web_core@0.16.1`, `@a2ui/lit@0.16.0`, and `@a2ui/agent@0.2.1`. Versions are observations, not install recommendations. Keep #21's pinned versions and Zod unless implementation proves an upgrade is required.

## First contract

```ts
type UiSurfaceV1 = {
	version: 1;
	blocks: Array<
		| { kind: "summary"; title: string; text: string }
		| { kind: "checklist"; title: string; items: string[] }
	>;
};
```

Use one shared, DOM-free schema in a small internal module consumable by Agent and Shell. Start with 1–4 blocks, titles of 1–80 characters, summary text of 1–480 characters, and 1–8 checklist labels of 1–120 characters. Reject unknown versions, kinds, and keys. The model can choose order and text, not tags, URLs, styles, identifiers, actions, or grants. Render plain text in checked-in React components using Shell semantic tokens. Keep the preview read-only. App state and mutation controls belong to the authorized app flow, not this payload.

The Agent's `displayUi` tool validates input against that schema and returns only the validated surface. Keep the existing one inference step and token limit. Render only a completed, validated `tool-displayUi` output in the Shell. The [AI SDK stream](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) can also carry partial arguments, invalid input, and tool errors. Those aren't renderable catalog data. Do not display or persist them as surfaces or echo the raw value in a fallback. Validate externally sourced app-view data before handing it to the same `UiSurface` component. Neither renderer accepts an AI SDK message as its input. Ticket 07 must not copy live app parts into a snapshot.

## Landing and proof

1. Add the generative UI contract to the Shell plan and a new ADR for the catalog and transport choice. Add one vertical-slice ticket after 01. Branch from updated `main` after #21 merges, as the plan requires. If work starts while #21 is still open, use its head for a local stack only, then rebase onto merged `main` before filing. Do not recreate Shell on current `main` or add a competing change to #21. Route ownership and authorization stay unchanged, so the identity-aware proxy work does not need to be in this slice.
2. In the first implementation PR, add the schema, Agent tool, Shell part adapter, and shared `UiSurface`. In chat, let the person open the same generated surface in a clearly labeled read-only **Vista previa de app**. This preview proves app-view reuse without suggesting an App has been installed or started. Keep the existing text flow, Spanish copy, and controls. Extend `packages/kernel/src/test-model.ts` with a deterministic tool-call fixture. Capture the authenticated chat card, the app preview showing the same content, and an unsupported surface that is refused without losing the ordinary chat flow. Use the real Shell against the local fixture.
3. Amend ticket 05 to use `UiSurface` for the draft and running App's view, with state and checked-in controls supplied only by its trusted template. This is where durable app support lands. Leave 06 and 08 on their existing dependencies and do not serialize the catalog output as a Blueprint in the first PR. Revisit full A2UI when an external agent or a second renderer needs interoperability.

Run `pnpm check`. Extend `packages/agent/src/reply.test.ts` for schema acceptance and refusal and `packages/kernel/src/organization.test.ts` for ordinary text and complete tool output over the authenticated SSE path. Exercise the invalid and partial tool states and the two views in the browser. For the Shell plan's performance proof, measure the same text-only first-delta fixture on the parent and the feature branch. Report time to the first validated card separately. No code, browser, real model, or performance checks ran for this research.
