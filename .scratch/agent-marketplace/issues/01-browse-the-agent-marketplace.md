# 01: Browse the Agent marketplace

**What to build:** A person opens **Agentes** in the rail and sees one card for each Agent profile their org can use. The operator ships profiles in the repo and in a directory. An org admin can turn a profile off.

**Blocked by:** None. [ADR 0019](../../../docs/adr/0019-agent-marketplace.md) is accepted.

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/50

- [x] Confirm prerequisites are on `main`.
- [ ] Limit edits to a profile schema in `packages/agent`, `packages/agent/profiles/*.json`, the profile loader, the org policy in `packages/kernel/src/policy.ts`, the route in `shell-http.ts`, and the **Agentes** view in the Shell. Do not change replies or chat creation.
- [x] The schema has the fields and limits of [ADR 0019](../../../docs/adr/0019-agent-marketplace.md). It is strict and rejects unknown fields and over-limit values.
- [x] Built-in profiles ship in `packages/agent/profiles/*.json`. One of them, `asistente`, reproduces today's behavior and is the default.
- [x] `AGOS_AGENT_PROFILES_DIR` names a directory of operator profiles. The loader applies the same bounds and fail-closed parsing as `AGOS_MCP_POLICY_FILE`.
- [x] An org admin can turn a profile off through org policy. The kernel audits the change. A profile that is off is not listed.
- [x] `GET /shell/api/agents` returns the profiles the caller's org can use, as a projection for the caller. For `sources` it returns, per hint, only a label and `available: true` for a source the caller holds, plus a count of unavailable hints with no ids and no labels. The Shell shows the profiles in **Agentes** in the rail, one card for each, with its name and summary.
- [ ] Unit. Cover the behavior above and run `pnpm check`. The schema rejects unknown fields and over-limit values. A malformed operator file fails closed. A profile that is turned off is not listed. A caller without a grant for a source hint gets no id and no label for it, only the count. Add a control in which a valid operator file lists its profiles.
- [x] Live. Open **Agentes** and see the built-in profiles and one operator profile. Turn one off and see it disappear. Record a screenshot or video for operator review. Done in the browser by the orchestrator: built-ins and the operator profile listed, workspace switch keeps the view and updates source hints, `admin agent listas off` hides it, turning the default off is refused, narrow width stacks the cards.
- [x] Perf. Measure p95 of `GET /shell/api/agents` with 50 profiles. Fail above 20 ms.

Progress on 2026-11-29:

- Limit edits stays open. The admin path also touched `AdminApi` and `AuditKind` in `packages/protocol`, `AdminTarget` in `server.ts`, `Store` in `store.ts`, `main.ts`, the `agos admin agent <perfil-id> <on|off>` CLI line, and one README row. Turning a profile off needs an audited admin call, and these are the only path to one.
- Unit is open. The new tests pass on macOS. `pnpm check` needs a Linux host because this Mac has under 10% free disk, and the same 13 disk-guard tests fail on the parent commit.
- Live is open. The HTTP proof passed. The Agentes screenshot is still owed to operator review.
- Perf: p95 of `GET /shell/api/agents` with 50 profiles was 0.94 to 1.65 ms across runs, against a 20 ms budget.
