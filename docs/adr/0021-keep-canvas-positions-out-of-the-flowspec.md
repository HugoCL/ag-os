# 0021. Keep canvas positions out of the FlowSpec

Status. Accepted on 2026-12-01 by the orchestrator, for the maintainer's review in the pull request of [live-apps ticket 10](../../.scratch/live-apps/issues/10-build-a-flow-on-a-canvas-in-the-shell.md).

## Context

The owner builds a Flow on a canvas in **Flujos**, places its nodes, and moves them with the mouse or the keyboard. The canvas needs a position for each node.

A FlowSpec is the validated data of one Flow version ([ADR 0020](0020-live-apps-and-flows-in-the-kernel.md)). Its schema is strict and refuses unknown keys. Every save makes a new immutable version, and enabling a version can grow requirements through flow links. A position is not a rule of the Flow: it changes nothing the kernel runs.

## Decision

1. A FlowSpec holds no layout. The kernel's flow rules and the FlowSpec schema do not change for the canvas.
2. The Shell computes a layout from the graph. Each node goes in a layer by its longest path from the trigger, so every edge points down. Each layer is centred on the widest one.
3. A position the owner sets by moving a node is kept in the browser's `localStorage`, per Flow and node id. A saved position wins over the computed one for a node that still exists. A position for a node that no longer exists is ignored.
4. The `localStorage` is read and written inside `try`. Without storage, the canvas still works with the computed layout.

## Consequences

- Moving a node never creates a Flow version, never touches requirements, and never needs the kernel.
- Positions do not follow the owner to another browser or device. The computed layout is the shared default.
- If a later need asks for shared positions, they go into a separate, non-validated layout record beside the Flow, not into the FlowSpec.

## Rejected

- **Positions in the FlowSpec.** Every drag would make a new version, and the strict schema would need a field the kernel ignores.
- **A layout table in the kernel now.** Nothing needs shared positions yet, and it would add a write route that has no rule behind it.
