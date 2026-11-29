# 0015. Render model-proposed UI from a fixed catalog

Status. Proposed in the [Chat Shell milestone](../../.scratch/chat-shell/spec.md).

## Decision

- Define a versioned catalog payload independent of the chat transport. Start with a summary and a read-only checklist. Bound the number of blocks and the length of their text. Reject unknown versions, components, and fields.
- Use an AI SDK tool to validate the model's proposal and return the catalog payload. Mount only completed, validated outputs. Treat partial inputs and failures as non-renderable data.
- Share a trusted React renderer between the transcript and app views. It renders plain text and uses Shell theme tokens. The catalog cannot define markup, styles, URLs, or actions.
- Keep the preview separate from `AppSpec`, App creation, and App state. The kernel still owns execution, grants, and durable state as described in [ADR 0013](0013-shell-transport-and-agent-authority.md).

## Consequences

The Shell keeps one stream and one renderer. Set `AGOS_MODEL_TOOLS=display-ui` only when the configured model supports tool calling. Without that setting, requests omit tools and chat streams text. This is not an A2UI protocol implementation. Revisit A2UI if external agents or multiple client frameworks need interoperable surfaces, patches, or data binding. See the [research notes](../../.scratch/chat-shell/generative-ui-research.md) for the alternatives.
