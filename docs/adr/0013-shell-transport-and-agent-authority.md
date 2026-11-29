# 0013. Keep the Shell on the kernel origin

Status. Proposed in the [Chat Shell milestone](../../.scratch/chat-shell/spec.md).

## Decision

- Serve the React Shell and authenticated chat stream on the kernel's HTTP origin. Reuse OIDC sessions. Leave Cap'n Web and the guest protocol in place.
- Make a browser-only exception to [ADR 0007](0007-small-toolchain.md). Vite builds static Shell assets with its own JSX and DOM settings. Kernel and Agent TypeScript still run directly on Node. Do not relax the workspace's pnpm policies.
- Use AI SDK at the model and transport boundaries. Keep the agent behind a narrow kernel port. The model can propose an app or request an approved read. It cannot make grants, publish shares, or run code.
- Use validated app specifications and a trusted template for the first apps. The kernel owns the Bundle, the App, its runtime, and state. The browser renders only trusted components.
- Allow named same-org recipients to open source-free snapshots and install source-free Blueprints. Treat source-derived work as private until a recipient check can prove access to the underlying data.

## Consequences

A separate application server would add a session handoff and deployment before the first chat works. The shared process instead needs strict input and concurrency bounds, abort handling, and kernel health checks. Module boundaries preserve the option to move inference out of process later.

This design limits the kinds of apps a model can produce, but does not extend the browser's authority to generated code. A share does not change workspace ownership or grant access to an App process, state, or connector.
