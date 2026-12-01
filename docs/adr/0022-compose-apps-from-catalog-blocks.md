# 0022. Compose apps from catalog blocks

## Context

Display UI is a transient, read-only catalog (ADR 0015). Agent app proposals originally described only checklists (ADR 0019). A sales dashboard and a tracker should not require separate app kinds.

## Decision

Version 2 AppSpecs describe sections, columns and bounded catalog blocks. The Shell uses the same renderer for preview and execution. Layout and labels come from the model; code, resource capabilities, source identity and source values do not. Forms and checklists write to named collections in kernel-provisioned KV state. Existing version 1 apps and their shares continue to run.

The shell only offers sourced composition after a successful approved MCP read. The kernel binds a sales block to that read and stores its validated snapshot separately from app state. The guest can read but not replace that snapshot. Refresh checks the owner, session and current source grant and replaces the snapshot only after an authorized read. Revocation denies further snapshot delivery, including to an already-created app. This is distinct from static seed copies in version 1 apps.

A sales `filters` block names the snapshot fields `region`, `month`, or both. The Shell derives choices from the authorized snapshot and applies selections together to every sales block in the composition. Selections do not write app state or trigger an MCP read.

A state `detail` block shares a collection with a multi-field form and a state table. The table lists each record by its first field; selecting it shows all fields in the detail block. The Shell keeps the selection per collection without writing app state.

A state `board` block names the label of a select field on the multi-field form for its collection. The field's options define ordered stages. The guest assigns stable IDs to rows used by detail or board blocks. A board move calls `setStatus` with a collection, row ID and allowed stage. The kernel checks the composition and the guest updates only that row's status field in KV. Existing checklist and plain form collections keep their row formats.

## Consequences

This widens the catalog without granting a model arbitrary code, network access, or resource creation. Live sources are limited to the bounded sales format for now. Composition sharing, publishing and automatic refresh are outside this decision.
