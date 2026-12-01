# 0022. Compose apps from catalog blocks

## Context

Display UI is a transient, read-only catalog (ADR 0015). Agent app proposals originally described only checklists (ADR 0019). A sales dashboard and a tracker should not require separate app kinds.

## Decision

Version 2 AppSpecs describe sections, columns and bounded catalog blocks. The Shell uses the same renderer for preview and execution. Layout and labels come from the model; code, resource capabilities, source identity and source values do not. Forms and checklists write to named collections in kernel-provisioned KV state. Existing version 1 apps and their shares continue to run.

The shell only offers sourced composition after a successful approved MCP read. The kernel binds a sales block to that read and stores its validated snapshot separately from app state. The guest can read but not replace that snapshot. Refresh checks the owner, session and current source grant and replaces the snapshot only after an authorized read. Revocation denies further snapshot delivery, including to an already-created app. This is distinct from static seed copies in version 1 apps.

A sales `filters` block names the snapshot fields `region`, `month`, or both. The Shell derives choices from the authorized snapshot and applies selections together to every sales block in the composition. Selections do not write app state or trigger an MCP read.

## Consequences

This widens the catalog without granting a model arbitrary code, network access, or resource creation. Live sources are limited to the bounded sales format for now. Composition sharing, publishing and automatic refresh are outside this decision.
