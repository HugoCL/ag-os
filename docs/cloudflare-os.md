# Cloudflare OS reference

ag-os takes its security model and its app model from Cloudflare OS. This page records what Cloudflare OS does and where to read it, so that nobody has to rediscover it. Facts come from the public repository `cloudflare/cloudflare-os` at commit `c09a7f9` (2026-11-28), its README, and the announcement at `https://blog.cloudflare.com/cloudflare-os/`. The license is Apache-2.0, so its design can be studied and parts can be ported.

## The three parts

1. An agent workspace in the browser, loaded with the context and skills of the organization.
2. Personal apps that the agent writes, called gadgets. Each one runs in its own sandbox and is shared like a document.
3. Gatekeepers, the security layer. Every agent and every app starts with access to nothing and receives permission for specific resources.

## Names

| Operating system | Cloudflare OS | ag-os |
|---|---|---|
| kernel | `packages/workshop-backend` | `packages/kernel` |
| drivers | `packages/gatekeeper-*` | connectors |
| shell | `packages/workshop-frontend` | shell |
| processes | gadgets | apps |
| executables | blueprints | blueprints |
| no equivalent | agents | agents |

## Features and where to read them

Paths are relative to the Cloudflare OS repository.

| Area | What Cloudflare OS does | Read |
|---|---|---|
| Agent | A Code Mode agent that does tasks by writing and running code. It has 15 tools, among them `executeCode`, `createGadget`, and `requestConnection`. It uses pi-agent-core to reach any model provider. | `packages/workshop-backend/src/agent.ts` |
| Apps | The client runs in a sandboxed iframe with a Content Security Policy. The server runs in a Dynamic Worker with its own SQLite database. Client and server talk over Cap'n Web RPC, and the agent can call the same API as the interface. | `packages/workshop-backend/src/overseer.ts` near `loadGadgetWorker` |
| Blueprints | A versioned copy of an app's code, without its data, history, or credentials. Three ship with it, for docs, sheets, and slides. | `docs/blueprints.md`, `packages/bundled-blueprints` |
| Gatekeepers | One service per external system. It holds the credential, runs OAuth, narrows access to one resource, and records every action. The repository has 21 of them, among them GitHub, Google, Slack, MCP, and MCP Portal. | `packages/workshop-shared/src/gatekeeper.ts`, `packages/gatekeeper-kit`, `.agents/skills/write-gatekeeper/SKILL.md` |
| Approvals | When an action with side effects needs approval, the gatekeeper simulates the result and the agent keeps working. The person approves or denies later, in bulk. | `packages/gatekeeper-kit/src/simulation.ts`, `packages/gatekeeper-kit/src/action-journal.ts` |
| Observers | The kernel records which resources each agent and app read. To open a shared app, the other person must be able to read the same things directly. Restricted data tightens network egress and forces manual approval. | `docs/observers.md`, `plans/kernel-observer-tracking.md` |
| Network | No network by default. Every `fetch` goes through one entry point that allows only GET and HEAD over https to the public web. | `docs/unified-fetch.md` |
| Sharing | Three levels (build, use, and view), share links, static snapshots, and presence. | `docs/sharing.md` |
| Code | Workspace code lives in git, with a worktree per chat and connected GitHub repositories. | `plans/worktrees.md`, `plans/git-storage.md` |
| Step transactions | The effects of an agent step become durable together with the transcript record of that step. | `plans/step-transactionality.md` |
| Workflows | Scheduled tasks, and hooks that react to events in a connected system. | `packages/gatekeeper-scheduler` |
| Context | A Context Library with collections backed by git and shared by the organization. | `packages/gatekeeper-context` |
| Models and cost | All inference goes through AI Gateway, with allowed models, budgets, limits, and attribution per person. | `docs/ai-gateway-billing.md`, `packages/workshop-backend/src/ai-models.ts` |
| Admin | An admin panel, an audit log with a minimum retention, and connectors that can be turned off. Sign-in settings stay in environment variables so that an admin session cannot change them. | `docs/admin-access.md`, `packages/workshop-backend/AGENTS.md` |
| Sign-in | Passwords, OAuth through gatekeepers, or Cloudflare Access. | `docs/public-server.md`, `docs/oauth-signin.md` |

## Size and coupling

Measured at that commit with `.audit/measure-cloudflare-os.sh`, tests excluded.

| What | Lines |
|---|---|
| Kernel, `workshop-backend` | 50,724 |
| One kernel file, `overseer.ts` | 16,179 |
| Frontend | 118,080 |
| Shared API | 11,857 |
| Gatekeeper kit | 11,293 |

The kernel names `DurableObject` 180 times and `ctx.storage` 67 times. Every workspace is a Durable Object and every gadget is a Facet. The README says that deployment on your own server with workerd is "coming soon".

## What ag-os changes

- The kernel is an ordinary Node process with SQLite. workerd is one of two runtimes, not the base.
- App state is a kernel capability, not a workerd Facet, so that both runtimes store state the same way.
- An app can run in a container, in any language, as well as in an isolate.
- Models can be local. Nothing has to leave the network.
