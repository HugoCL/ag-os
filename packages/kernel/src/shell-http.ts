import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  type AgentProfile,
  boardStatusField,
  compositionBlocks,
  type createReply,
  defaultAgentProfileId,
  parseFormValues,
  replayReply,
  type SalesSnapshot,
  salesSnapshotSchema,
  type UiSurfaceV1,
} from "@ag-os/agent";
import {
  type AppId,
  type FlowRunView,
  type Identity,
  StoreInputError,
  sha256,
  type WorkspaceId,
} from "@ag-os/protocol";
import type { ChangeSet } from "./change-sets.ts";
import { type createChatSources, parseSourceIds, type SalesBinding } from "./chat-sources.ts";
import { normalizeTitle, type PinnedProfile } from "./chat-store.ts";
import { SOURCES_DENIED } from "./data-requirements.ts";
import { isTrigger } from "./flow-spec.ts";
import { INPUT_TOO_LARGE, MAX_OUTPUT_BYTES, PROPOSAL_UNAVAILABLE } from "./flows.ts";
import { AccessDeniedError, AppBusyError, RefusedError } from "./kernel.ts";
import { LIVE_VIEW_ID, type LiveBinding, type LiveRender, STREAM_ID, serveLiveStream } from "./live-hub.ts";
import type { createOidc } from "./oidc.ts";
import { sharedPagePath } from "./recipient-grants.ts";
import type { appRunner } from "./server.ts";
import { parseSourceSelection } from "./source-rows.ts";
import type { AccessDecision, Store } from "./store.ts";

const APP_UNAVAILABLE = "App no disponible.";
const SESSION_ENDED = "La sesión ya no es válida.";
const builtShell = new URL("../../shell/dist/", import.meta.url);
const media = { js: "text/javascript", css: "text/css", svg: "image/svg+xml", woff2: "font/woff2" };
const maxBytes = 16_384;
const maxPromptLength = 2_000;
const maxRequestIdLength = 128;
const maxActive = 16;
const maxDuration = 60_000;
const csp = "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'";
/** A FlowSpec of 50 nodes with its arguments fits; the chat routes keep the smaller limit. */
const maxFlowBytes = 262_144;
const FLOW_UNAVAILABLE = "Ese flujo no está disponible.";
/** A manual run's body: the engine's largest input inside `{"input":…}`. The other flow actions keep `maxBytes`. */
const maxRunBytes = MAX_OUTPUT_BYTES + '{"input":}'.length;
/** The methods of the checklist template, which every App made in the Shell runs. Other Apps name their own. */
const checklistMethods = [
  { name: "view", params: [] },
  { name: "add", params: ["texto"] },
  { name: "toggle", params: ["índice", "hecho"] },
];

async function readJsonObject(
  request: IncomingMessage,
  limit = maxBytes,
): Promise<Record<string, unknown> | 400 | 413 | 415> {
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return 415;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) {
      request.resume();
      return 413;
    }
    chunks.push(chunk);
  }
  try {
    const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    if (typeof input === "object" && input !== null && !Array.isArray(input)) {
      return input as Record<string, unknown>;
    }
  } catch {}
  return 400;
}

function sendJson(response: ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(payload));
}

function shareRequest(body: Record<string, unknown>) {
  const email = typeof body.email === "string" ? body.email.trim() : undefined;
  const { version } = body;
  if (
    Object.keys(body).length !== 2 ||
    !email ||
    email.length > 254 ||
    !email.isWellFormed() ||
    /\s|\p{Cc}/u.test(email) ||
    typeof version !== "string" ||
    !/^[0-9a-f]{64}$/u.test(version)
  ) {
    return;
  }
  return { email, version };
}

function authenticate(request: IncomingMessage, oidc: Awaited<ReturnType<typeof createOidc>>) {
  const session = oidc.browserSession(request);
  if (!session) return undefined;
  const user = oidc.authenticate({ kind: "session", value: session });
  return user ? { session, user } : undefined;
}

function parseMessageBody(input: Record<string, unknown>) {
  if (Object.keys(input).some((key) => key !== "prompt" && key !== "requestId" && key !== "sourceIds")) return;
  if (typeof input.prompt !== "string" || typeof input.requestId !== "string") return undefined;
  const prompt = input.prompt.trim();
  const requestId = input.requestId.trim();
  if (!prompt || prompt.length > maxPromptLength || !prompt.isWellFormed()) return undefined;
  if (!requestId || requestId.length > maxRequestIdLength || !requestId.isWellFormed() || /\p{Cc}/u.test(requestId)) {
    return undefined;
  }
  const sourceIds = parseSourceIds(input.sourceIds);
  if (!sourceIds) return;
  return { prompt, requestId, sourceIds };
}

function parseCreateChatBody(
  input: Record<string, unknown>,
): { workspaceId?: string; title?: string; agentProfileId?: string } | undefined {
  for (const key of Object.keys(input)) {
    if (key !== "workspaceId" && key !== "title" && key !== "agentProfileId") return undefined;
  }
  const result: { workspaceId?: string; title?: string; agentProfileId?: string } = {};
  if ("agentProfileId" in input && input.agentProfileId !== undefined) {
    if (typeof input.agentProfileId !== "string" || !/^[a-z0-9-]{1,64}$/.test(input.agentProfileId)) return undefined;
    result.agentProfileId = input.agentProfileId;
  }
  if ("workspaceId" in input && input.workspaceId !== undefined) {
    if (typeof input.workspaceId !== "string" || !input.workspaceId.trim()) return undefined;
    result.workspaceId = input.workspaceId.trim();
  }
  if ("title" in input && input.title !== undefined) {
    if (typeof input.title !== "string") return undefined;
    const normalized = normalizeTitle(input.title);
    if (!normalized) return undefined;
    result.title = normalized;
  }
  return result;
}

function parseRenameBody(input: Record<string, unknown>): string | undefined {
  const keys = Object.keys(input);
  if (keys.length !== 1 || typeof input.title !== "string") return undefined;
  return normalizeTitle(input.title);
}

export function agentListing(profiles: readonly AgentProfile[], held: readonly { id: string; label: string }[]) {
  const labels = new Map(held.map(({ id, label }) => [id, label]));
  return profiles.map(({ id, name, summary, sources }) => {
    const available = sources.flatMap((source) => {
      const label = labels.get(source);
      return label ? [{ label, available: true as const }] : [];
    });
    return {
      id,
      name,
      summary,
      isDefault: id === defaultAgentProfileId,
      sources: available,
      unavailableSources: sources.length - available.length,
    };
  });
}

export function chatAgent(profile: PinnedProfile, held: readonly { id: string }[], enabled: boolean) {
  const ids = new Set(held.map(({ id }) => id));
  const available = profile.sources.filter((id) => ids.has(id));
  return {
    name: profile.name,
    starters: profile.starters,
    sources: available.slice(0, 2),
    unavailableSources: profile.sources.length - available.length,
    enabled,
  };
}

export function createShell(
  origin: string,
  store: Pick<
    Store,
    | "chats"
    | "appDrafts"
    | "compositions"
    | "appAccess"
    | "chatShares"
    | "blueprints"
    | "agentProfiles"
    | "isAgentProfileOff"
    | "flows"
    | "listApps"
    | "live"
    | "identity"
  >,
  run: ReturnType<typeof appRunner>,
  reply: ReturnType<typeof createReply> | undefined,
  sources: ReturnType<typeof createChatSources>,
  canSendSourceHistory: boolean,
  appDraftEnabled = false,
  assets = builtShell,
) {
  const { chats, appDrafts, compositions, appAccess, chatShares, blueprints, live } = store;
  const active = new Map<string, { session: string; controller: AbortController }>();
  const bindingOf = (session: string): LiveBinding => ({ session: sha256(session), surface: "shell", origin });

  /** The decision for one person and one App: the session, the owner, and an App that no origin serves. */
  const appDecision =
    (oidc: Awaited<ReturnType<typeof createOidc>>, user: Identity, session: string, appId: AppId) =>
    (): AccessDecision => {
      if (!oidc.sessionActive(session)) return { status: "denied", code: "session", message: SESSION_ENDED };
      if (!appDrafts.app(user, appId)) return { status: "denied", code: "unavailable", message: APP_UNAVAILABLE };
      if (appAccess.published(user.orgId, appId)) {
        return { status: "denied", code: "published", message: "La app está publicada." };
      }
      return { status: "allowed", level: "owner" };
    };

  async function serveStatic(response: ServerResponse, fileName: string, contentType: string) {
    const file = await readFile(new URL(fileName, assets)).catch(() => undefined);
    if (!file) return response.writeHead(503).end("La interfaz no está disponible.");
    response.setHeader("Content-Security-Policy", csp);
    const charset = contentType.startsWith("font/") ? "" : "; charset=utf-8";
    response.writeHead(200, { "Content-Type": `${contentType}${charset}` }).end(file);
  }

  /** The Apps of one workspace that a flow can call, with the methods the Shell knows for its own checklist Apps. */
  function flowApps(user: Identity, workspaceId: string) {
    const shellApps = new Set(appDrafts.apps(user).map(({ id }) => id as string));
    return store
      .listApps(user)
      .filter((app) => app.workspaceId === workspaceId)
      .map(({ id, name }) => ({ id, name, ...(shellApps.has(id) ? { methods: checklistMethods } : {}) }));
  }

  /** A flow route answers a refusal of the kernel with its Spanish message. Every call names the person, so the kernel checks the owner. */
  async function flowRoute(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    url: URL,
    user: Identity,
    sessionActive: () => boolean,
  ) {
    const { flows } = store;
    /** `tooLarge` is the refusal of a body over `limit`, for a route whose limit a person can reach. */
    const write = async (limit = maxBytes, tooLarge?: string) => {
      const body = await readJsonObject(request, limit);
      const refusal = body === 413 && tooLarge;
      if (typeof body === "number" && !refusal) {
        response.writeHead(body).end();
        return undefined;
      }
      if (!sessionActive()) {
        response.writeHead(401).end();
        return undefined;
      }
      if (typeof body === "number") {
        sendJson(response, 413, { error: tooLarge });
        return undefined;
      }
      return body;
    };
    const runView = (run: FlowRunView) => ({ run, spec: flows.read(user, run.flowId, run.version).spec });
    try {
      const proposalMatch = path.match(/^\/shell\/api\/flow-proposals\/([0-9a-f-]{36})(?:\/(confirm|cancel))?$/u);
      if (proposalMatch?.[1]) {
        const [, proposalId, action] = proposalMatch;
        if (!action) {
          if (request.method !== "GET") return response.writeHead(405).end();
          return sendJson(response, 200, flows.proposal(user, proposalId));
        }
        if (request.method !== "POST") return response.writeHead(405).end();
        const body = await write(maxFlowBytes);
        if (!body) return;
        if (action === "cancel") {
          if (Object.keys(body).length !== 0) return response.writeHead(400).end();
          return sendJson(response, 200, flows.cancelProposal(user, proposalId));
        }
        if (Object.keys(body).length !== 2 || !("name" in body) || !("spec" in body)) {
          return response.writeHead(400).end();
        }
        const flow = flows.confirmProposal(user, proposalId, body.name, body.spec);
        return sendJson(response, 201, flows.read(user, flow.id));
      }
      if (path === "/shell/api/flows") {
        const workspaceId = url.searchParams.get("workspaceId") ?? chats.listWorkspaces(user)[0]?.id;
        if (request.method === "GET") {
          if (!workspaceId) return sendJson(response, 200, { flows: [], apps: [] });
          return sendJson(response, 200, { flows: flows.list(user, workspaceId), apps: flowApps(user, workspaceId) });
        }
        if (request.method === "POST") {
          const body = await write(maxFlowBytes);
          if (!body) return;
          const keys = Object.keys(body).length - ("workspaceId" in body ? 1 : 0);
          if (keys !== 2 || !("name" in body) || !("spec" in body)) return response.writeHead(400).end();
          // A first flow, like a first chat, provisions the owner's personal workspace.
          const target = "workspaceId" in body ? body.workspaceId : chats.ensureWorkspace(user).id;
          const flow = flows.create(user, target, body.name, body.spec);
          return sendJson(response, 201, flows.read(user, flow.id));
        }
        return response.writeHead(405).end();
      }
      const flowMatch = path.match(/^\/shell\/api\/flows\/([0-9a-f-]{36})(?:\/(enable|disable|run|runs))?$/u);
      if (flowMatch?.[1]) {
        const [, flowId, action] = flowMatch;
        if (!action && request.method === "GET") {
          const version = url.searchParams.get("version");
          const selected =
            version === null ? undefined : /^[1-9][0-9]{0,8}$/u.test(version) ? Number(version) : version;
          return sendJson(response, 200, flows.read(user, flowId, selected));
        }
        if (!action && request.method === "PATCH") {
          const body = await write(maxFlowBytes);
          if (!body) return;
          if (Object.keys(body).length !== 1 || !("spec" in body)) return response.writeHead(400).end();
          flows.update(user, flowId, body.spec);
          return sendJson(response, 200, flows.read(user, flowId));
        }
        if (action === "runs" && request.method === "GET") {
          const triggers = new Map<number, string | undefined>();
          const trigger = (version: number) => {
            if (!triggers.has(version)) {
              triggers.set(version, flows.read(user, flowId, version).spec.nodes.find(isTrigger)?.kind);
            }
            return triggers.get(version);
          };
          const runs = flows.runs(user, flowId).map((run) => ({ ...run, trigger: trigger(run.version) }));
          return sendJson(response, 200, { runs });
        }
        if (action && action !== "runs" && request.method === "POST") {
          const body = action === "run" ? await write(maxRunBytes, INPUT_TOO_LARGE) : await write();
          if (!body) return;
          if (action === "run") {
            if (Object.keys(body).some((key) => key !== "input")) return response.writeHead(400).end();
            const ran = await flows.run(user, flowId, body.input ?? null);
            if (!sessionActive()) return response.writeHead(401).end();
            return sendJson(response, 200, runView(ran));
          }
          if (Object.keys(body).length !== 0) return response.writeHead(400).end();
          if (action === "enable") await flows.enable(user, flowId);
          else flows.disable(user, flowId);
          if (!sessionActive()) return response.writeHead(401).end();
          return sendJson(response, 200, flows.read(user, flowId));
        }
        return response.writeHead(405).end();
      }
      const runMatch = path.match(
        /^\/shell\/api\/flow-runs\/([0-9a-f-]{36})(?:\/(retry|drop)|\/steps\/([0-9a-f-]{36})\/(approve|deny))?$/u,
      );
      if (runMatch?.[1]) {
        const [, runId, runAction, stepId, decision] = runMatch;
        if (!runAction && !decision) {
          if (request.method !== "GET") return response.writeHead(405).end();
          return sendJson(response, 200, runView(flows.show(user, runId)));
        }
        if (request.method !== "POST") return response.writeHead(405).end();
        const body = await write();
        if (!body) return;
        if (Object.keys(body).length !== 0) return response.writeHead(400).end();
        const run =
          runAction === "retry"
            ? await flows.retry(user, runId)
            : runAction === "drop"
              ? flows.drop(user, runId)
              : decision === "approve"
                ? await flows.approve(user, runId, stepId)
                : await flows.deny(user, runId, stepId);
        if (!sessionActive()) return response.writeHead(401).end();
        return sendJson(response, 200, runView(run));
      }
      return response.writeHead(404).end();
    } catch (error) {
      // An action can end after the session did. Ask again before any other answer, as the Shell App route does.
      if (!sessionActive()) return response.writeHead(401).end();
      if (!(error instanceof StoreInputError)) throw error;
      if (error.message === FLOW_UNAVAILABLE || error.message === PROPOSAL_UNAVAILABLE) {
        return sendJson(response, 404, { error: error.message });
      }
      return sendJson(response, 409, { error: error.message });
    }
  }

  return {
    signOut(session: string) {
      for (const entry of active.values()) {
        if (entry.session === session) entry.controller.abort("cancelled");
      }
      live.end({ session: sha256(session) }, "signed_out");
    },
    close() {
      for (const entry of active.values()) entry.controller.abort("interrupted");
      live.close();
    },
    async handle(request: IncomingMessage, response: ServerResponse, oidc: Awaited<ReturnType<typeof createOidc>>) {
      const rawUrl = request.url;
      if (rawUrl !== "/shell" && !rawUrl?.startsWith("/shell/")) return oidc.handle(request, response);
      const url = new URL(rawUrl, origin);
      const path = url.pathname;

      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Vary", "Cookie");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("X-Content-Type-Options", "nosniff");

      if (request.method === "GET") {
        if (path === "/shell/session") return response.writeHead(authenticate(request, oidc) ? 204 : 401).end();
        if (
          path === "/shell" ||
          path === "/shell/apps" ||
          path === "/shell/agents" ||
          path === "/shell/flows" ||
          /^\/shell\/(chats|apps|flows)\/[A-Za-z0-9-]+$/.test(path) ||
          sharedPagePath.test(path)
        ) {
          return serveStatic(response, "index.html", "text/html");
        }
        const asset = path.match(/^\/shell\/(assets\/[\w-]+\.(js|css|svg|woff2))$/);
        if (asset?.[1]) return serveStatic(response, asset[1], media[asset[2] as keyof typeof media]);
      }

      if (!path.startsWith("/shell/api/")) return response.writeHead(404).end();

      const isWrite = request.method === "POST" || request.method === "PATCH" || request.method === "DELETE";
      if (isWrite && (request.headers.origin !== origin || !oidc.originAllowed(request))) {
        return response.writeHead(403).end();
      }

      if (path === "/shell/api/live") {
        if (request.method !== "GET") return response.writeHead(405).end();
        // A browser sends no `Origin` on a same-origin GET, so a present one must be allowed. `Sec-Fetch-Site` too.
        const site = request.headers["sec-fetch-site"];
        if (
          (request.headers.origin !== undefined && !oidc.originAllowed(request)) ||
          (site !== undefined && site !== "same-origin")
        ) {
          return response.writeHead(403).end();
        }
      }

      const auth = authenticate(request, oidc);
      if (!auth) return response.writeHead(401).end();
      const { session, user } = auth;

      if (path === "/shell/api/live") {
        const refused = serveLiveStream(live, request, response, user, bindingOf(session), {
          sessionActive: () => oidc.sessionActive(session),
          sessionExpires: store.identity.sessionExpires(user.orgId, session),
        });
        if (refused === "closed") return response.writeHead(503).end();
        if (refused === "limit") {
          return sendJson(response, 429, { code: "live_limit", error: "Hay demasiadas conexiones abiertas." });
        }
        return;
      }

      const shareMatch = path.match(/^\/shell\/api\/chats\/([A-Za-z0-9-]+)\/share$/);
      if (shareMatch?.[1]) {
        const chatId = shareMatch[1];
        const unavailable = {
          not_found: [404, "Chat no disponible."],
          empty: [409, "Aún no hay mensajes para compartir."],
          streaming: [409, "Espera a que termine la respuesta para compartir."],
          changed: [409, "El chat cambió. Revisa la vista previa antes de compartir."],
          recipient_unavailable: [404, "Destinatario no disponible."],
          recipient_cannot_read: [403, "Esta persona no puede leer todas las fuentes de este chat"],
        } as const;
        if (request.method === "GET") {
          const result = chatShares.preview(user, chatId);
          if (result.status === "ready") {
            const { snapshot, sources, version } = result;
            return sendJson(response, 200, { snapshot, sources, version });
          }
          const [status, error] = unavailable[result.status];
          return sendJson(response, status, { error });
        }
        if (request.method === "POST") {
          const body = await readJsonObject(request);
          if (typeof body === "number") return response.writeHead(body).end();
          if (!oidc.sessionActive(session)) return response.writeHead(401).end();
          const input = shareRequest(body);
          if (!input) return response.writeHead(400).end();
          const result = chatShares.issue(user, chatId, input.email, input.version);
          if (result.status === "issued") return sendJson(response, 201, { id: result.id });
          const [status, error] = unavailable[result.status];
          return sendJson(response, status, { error });
        }
        return response.writeHead(405).end();
      }

      if (request.method === "GET" && path === "/shell/api/share-grants") {
        return sendJson(response, 200, { grants: chatShares.grants.list(user) });
      }

      const sharedId = path.match(/^\/shell\/api\/shared-chats\/([0-9a-f-]{36})$/u)?.[1];
      if (sharedId) {
        if (request.method === "GET") {
          const read = chatShares.grants.read(user, sharedId);
          if (read.status === "ready") return sendJson(response, 200, read.payload);
          if (read.status === "denied") {
            return sendJson(response, 403, { error: "No tienes acceso a las fuentes de este contenido" });
          }
        }
        if (request.method === "DELETE" && chatShares.grants.revoke(user, sharedId))
          return response.writeHead(204).end();
        return response.writeHead(404).end();
      }

      const blueprintApp = path.match(/^\/shell\/api\/apps\/([A-Za-z0-9-]+)\/blueprint$/u)?.[1];
      if (blueprintApp) {
        const unavailable = {
          not_found: [404, "App no disponible."],
          private: [409, "Las apps con datos de fuentes no se pueden compartir."],
          recipient_cannot_read: [409, "Las apps con datos de fuentes no se pueden compartir."],
          changed: [409, "La app cambió. Revisa la vista previa antes de compartir."],
          recipient_unavailable: [404, "Destinatario no disponible."],
        } as const;
        if (request.method === "GET") {
          const result = blueprints.preview(user, blueprintApp);
          if (result.status === "ready") return sendJson(response, 200, { spec: result.spec, version: result.version });
          const [status, error] = unavailable[result.status];
          return sendJson(response, status, { error });
        }
        if (request.method === "POST") {
          const body = await readJsonObject(request);
          if (typeof body === "number") return response.writeHead(body).end();
          if (!oidc.sessionActive(session)) return response.writeHead(401).end();
          const input = shareRequest(body);
          if (!input) return response.writeHead(400).end();
          const result = blueprints.issue(user, blueprintApp, input.email, input.version);
          if (result.status === "issued") return sendJson(response, 201, { id: result.id });
          const [status, error] = unavailable[result.status];
          return sendJson(response, status, { error });
        }
        return response.writeHead(405).end();
      }

      if (request.method === "GET" && path === "/shell/api/blueprint-grants") {
        return sendJson(response, 200, { grants: blueprints.grants.list(user) });
      }

      const blueprint = path.match(/^\/shell\/api\/shared-blueprints\/([0-9a-f-]{36})(\/install)?$/u);
      if (blueprint?.[1]) {
        const [, id, install] = blueprint;
        if (!install && request.method === "GET") {
          const read = blueprints.grants.read(user, id);
          if (read.status === "ready") return sendJson(response, 200, { spec: read.payload });
        } else if (!install && request.method === "DELETE" && blueprints.grants.revoke(user, id)) {
          return response.writeHead(204).end();
        } else if (install && request.method === "POST") {
          const body = await readJsonObject(request);
          if (typeof body === "number") return response.writeHead(body).end();
          if (!oidc.sessionActive(session)) return response.writeHead(401).end();
          const { requestId, workspaceId } = body;
          if (
            Object.keys(body).length !== 2 ||
            typeof requestId !== "string" ||
            !/^[A-Za-z0-9-]{1,128}$/u.test(requestId) ||
            (workspaceId !== null && (typeof workspaceId !== "string" || !/^[0-9a-f-]{36}$/u.test(workspaceId)))
          ) {
            return response.writeHead(400).end();
          }
          try {
            const result = blueprints.install(user, id, workspaceId as WorkspaceId | null, requestId);
            if (typeof result === "object") return sendJson(response, 200, result);
            if (result === "request_conflict") {
              return sendJson(response, 409, { error: "La solicitud ya se usó para otra instalación." });
            }
          } catch (error) {
            if (!(error instanceof StoreInputError)) throw error;
            return sendJson(response, 409, { error: "No se pudo instalar la app." });
          }
        }
        return response.writeHead(404).end();
      }

      if (request.method === "GET" && path === "/shell/api/workspaces") {
        return sendJson(response, 200, { workspaces: chats.listWorkspaces(user), appDraftEnabled });
      }

      if (request.method === "GET" && path === "/shell/api/apps") {
        return sendJson(response, 200, { apps: [...compositions.apps(user), ...appDrafts.apps(user)] });
      }

      const compositionMatch = path.match(
        /^\/shell\/api\/compositions\/([A-Za-z0-9-]+)(?:\/(refresh|add|toggle|setStatus))?$/,
      );
      if (compositionMatch?.[1]) {
        const [, appId, action] = compositionMatch;
        if (request.method !== (action ? "POST" : "GET")) return response.writeHead(405).end();
        const opened = compositions.open(user, appId);
        if (!opened) return sendJson(response, 404, { error: APP_UNAVAILABLE });
        const denied = () => sendJson(response, 403, { error: SOURCES_DENIED });
        if (opened === "source_unavailable") return denied();
        const authorized = () => oidc.sessionActive(session) && opened.authorized();
        const access = (): AccessDecision =>
          authorized()
            ? { status: "allowed", level: "owner" }
            : { status: "denied", code: "source_unavailable", message: SOURCES_DENIED };
        if (!authorized()) return denied();
        try {
          if (action) {
            const body = await readJsonObject(request);
            if (typeof body === "number") return response.writeHead(body).end();
            if (!authorized()) return denied();
            if (action === "refresh") {
              if (!opened.binding || Object.keys(body).length) return response.writeHead(400).end();
              if (opened.query === null) {
                return sendJson(response, 409, { error: "Crea un borrador nuevo para actualizar esta fuente." });
              }
              const next = await sources.refreshSales(
                user,
                opened.workspaceId,
                opened.binding,
                opened.query,
                authorized,
                AbortSignal.timeout(5_000),
              );
              if (!authorized()) return denied();
              if (!next || !compositions.replace(user, opened.id, next)) {
                return sendJson(response, 502, { error: "No se pudo actualizar la fuente." });
              }
            } else if (action === "setStatus") {
              const { collection, id, status } = body;
              if (
                Object.keys(body).length !== 3 ||
                typeof collection !== "string" ||
                typeof id !== "string" ||
                !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
                typeof status !== "string"
              )
                return response.writeHead(400).end();
              const blocks = compositionBlocks(opened.spec);
              const board = blocks.find((block) => block.kind === "board" && block.collection === collection);
              const form = blocks.find((block) => block.kind === "form" && block.collection === collection);
              if (
                board?.kind !== "board" ||
                form?.kind !== "form" ||
                !("fields" in form) ||
                !boardStatusField(form.fields, board.statusField)?.options.includes(status)
              )
                return response.writeHead(400).end();
              await run(user, opened.id, action, [collection, id, status], { expireWhenIdle: true, access });
            } else {
              const { collection, text, index, done } = body;
              const enabled = compositionBlocks(opened.spec).find(
                (block) =>
                  block.kind === (action === "add" ? "form" : "checklist") &&
                  "collection" in block &&
                  block.collection === collection,
              );
              if (typeof collection !== "string" || !enabled) return response.writeHead(400).end();
              if (action === "add" && enabled.kind === "form" && "fields" in enabled) {
                const values = parseFormValues(enabled.fields, body.values);
                if (Object.keys(body).length !== 2 || !values) return response.writeHead(400).end();
                await run(user, opened.id, action, [collection, values], { expireWhenIdle: true, access });
              } else if (
                action === "add" &&
                Object.keys(body).length === 2 &&
                typeof text === "string" &&
                text.trim().length > 0 &&
                text.trim().length <= 120 &&
                text.isWellFormed() &&
                !text.includes("\0")
              ) {
                await run(user, opened.id, action, [collection, text.trim()], { expireWhenIdle: true, access });
              } else if (
                action === "toggle" &&
                Object.keys(body).length === 3 &&
                typeof index === "number" &&
                Number.isInteger(index) &&
                index >= 0 &&
                index < 20 &&
                typeof done === "boolean"
              ) {
                await run(user, opened.id, action, [collection, index, done], { expireWhenIdle: true, access });
              } else return response.writeHead(400).end();
            }
          }
          const data = await run(user, opened.id, "view", [], {
            expireWhenIdle: true,
            readOnly: true,
            access,
          });
          if (!authorized()) return denied();
          if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
          const snapshot = opened.binding ? salesSnapshotSchema.parse(data.snapshot) : null;
          return sendJson(response, 200, { spec: opened.spec, state: data.state, snapshot });
        } catch {
          if (!authorized()) return denied();
          return sendJson(response, 502, { error: "No se pudo cargar la app." });
        }
      }

      const accessMatch = path.match(
        /^\/shell\/api\/apps\/([A-Za-z0-9-]+)\/access(?:\/(link|complete|activate|restore|unlink))?$/,
      );
      if (accessMatch?.[1]) {
        const id = accessMatch[1] as AppId;
        const action = accessMatch[2];
        if (request.method !== (action ? "POST" : "GET")) return response.writeHead(405).end();
        const settings = appAccess.settings(user, id);
        if (!settings) {
          return appDrafts.app(user, id) && !action ? response.writeHead(204).end() : response.writeHead(404).end();
        }
        if (!action) return sendJson(response, 200, settings);
        const body = await readJsonObject(request);
        if (typeof body === "number") return response.writeHead(body).end();
        if (!oidc.sessionActive(session)) return response.writeHead(401).end();
        const { provider, code, binding } = body;
        const fields = Object.keys(body).length;
        const bound = typeof binding === "string" && /^[0-9a-f-]{36}$/.test(binding) && sha256(session + binding);
        if (action === "link" && fields === 2 && typeof provider === "string" && bound) {
          const location = appAccess.startLink(user, id, provider, bound);
          return location ? sendJson(response, 200, { location }) : response.writeHead(409).end();
        }
        let changed: boolean;
        if (action === "complete" && fields === 2 && typeof code === "string" && bound) {
          changed = appAccess.completeLink(user, id, code, bound);
        } else if (action === "activate" && fields === 1 && typeof provider === "string") {
          changed = appAccess.changePolicy(user, id, provider);
        } else if (action === "unlink" && fields === 1 && typeof provider === "string") {
          changed = appAccess.unlink(user, id, provider);
        } else if (action === "restore" && fields === 0) {
          changed = appAccess.changePolicy(user, id, null);
        } else {
          return response.writeHead(400).end();
        }
        return changed ? response.writeHead(204).end() : response.writeHead(409).end();
      }

      const draftMatch = path.match(/^\/shell\/api\/drafts\/([A-Za-z0-9-]+)\/(cancel|confirm)$/);
      if (request.method === "POST" && draftMatch?.[1]) {
        const body = await readJsonObject(request);
        if (typeof body === "number") return response.writeHead(body).end();
        if (!oidc.sessionActive(session)) return response.writeHead(401).end();
        if (Object.keys(body).length !== 0) return response.writeHead(400).end();
        try {
          const result =
            compositions.decide(user, draftMatch[1], draftMatch[2] === "confirm") ??
            (draftMatch[2] === "cancel"
              ? appDrafts.cancel(user, draftMatch[1])
              : appDrafts.confirm(user, draftMatch[1], sources.resolveSelection));
          if (result === "not_found") return sendJson(response, 404, { error: "Borrador no disponible." });
          if (result === "source_restricted") {
            return sendJson(response, 409, {
              code: "source_restricted",
              error: "Este chat usó fuentes externas; no se puede crear la app.",
            });
          }
          if (result === "source_unavailable") {
            return sendJson(response, 409, { code: result, error: "La selección de la fuente ya no está disponible." });
          }
          if (typeof result === "object") return sendJson(response, 200, result);
          if (draftMatch[2] === "cancel" && result === "cancelled") return response.writeHead(204).end();
          return sendJson(response, 409, { error: "El borrador ya no se puede cambiar." });
        } catch (error) {
          if (!(error instanceof StoreInputError)) throw error;
          return sendJson(response, 409, { error: "No se pudo crear la app." });
        }
      }

      // Opens a live view of an App on a stream: POST with { "stream": "<stream id>" } answers 200 { "live": "<id>" }.
      // 404 for a stream that this session did not open, 429 over a limit, and the codes of the view route otherwise.
      // DELETE of /live/<id> closes it, as the browser does when it leaves the App: 204, or 404 for one it did not open.
      const liveMatch = path.match(/^\/shell\/api\/apps\/([A-Za-z0-9-]+)\/live(?:\/([0-9a-f-]{36}))?$/);
      if (liveMatch?.[1]) {
        const [, id, closing] = liveMatch;
        if (request.method !== (closing ? "DELETE" : "POST")) return response.writeHead(405).end();
        if (closing) {
          return live.closeView(closing, bindingOf(session))
            ? response.writeHead(204).end()
            : response.writeHead(404).end();
        }
        const body = await readJsonObject(request);
        if (typeof body === "number") return response.writeHead(body).end();
        if (!oidc.sessionActive(session)) return response.writeHead(401).end();
        if (Object.keys(body).length !== 1 || typeof body.stream !== "string" || !STREAM_ID.test(body.stream)) {
          return response.writeHead(400).end();
        }
        const app = appDrafts.app(user, id);
        const decide = appDecision(oidc, user, session, (app?.id ?? id) as AppId);
        const decision = decide();
        if (decision.status === "denied") {
          if (decision.code === "session") return response.writeHead(401).end();
          if (decision.code === "published") return response.writeHead(403).end();
          return sendJson(response, 404, { error: APP_UNAVAILABLE });
        }
        const opened = live.openView(body.stream, user, bindingOf(session), id as AppId, decide);
        if (opened === "not_found") return sendJson(response, 404, { error: "Conexión no disponible." });
        if (opened === "limit") {
          return sendJson(response, 429, { code: "live_limit", error: "Hay demasiadas vistas abiertas." });
        }
        return sendJson(response, 200, { live: opened.id });
      }

      const appMatch = path.match(/^\/shell\/api\/apps\/([A-Za-z0-9-]+)(?:\/(toggle|add))?$/);
      if (appMatch?.[1]) {
        const method = appMatch[2] ?? "view";
        if (request.method !== (method === "view" ? "GET" : "POST")) return response.writeHead(405).end();
        const app = appDrafts.app(user, appMatch[1]);
        if (!app) return sendJson(response, 404, { error: APP_UNAVAILABLE });
        if (appAccess.published(user.orgId, app.id)) return response.writeHead(403).end();
        let args: (string | number | boolean)[] = [];
        if (method !== "view") {
          const body = await readJsonObject(request);
          if (typeof body === "number") return response.writeHead(body).end();
          if (!oidc.sessionActive(session)) return response.writeHead(401).end();
          if (!appDrafts.app(user, app.id)) return sendJson(response, 404, { error: APP_UNAVAILABLE });
          if (
            method === "toggle" &&
            Object.keys(body).length === 2 &&
            typeof body.index === "number" &&
            Number.isInteger(body.index) &&
            body.index >= 0 &&
            body.index < app.capacity &&
            typeof body.done === "boolean"
          ) {
            args = [body.index, body.done];
          } else if (
            method === "add" &&
            Object.keys(body).length === 1 &&
            typeof body.text === "string" &&
            body.text.trim() &&
            body.text.trim().length <= 120
          ) {
            args = [body.text.trim()];
          } else {
            return response.writeHead(400).end();
          }
        }
        const authorize = appDecision(oidc, user, session, app.id);
        // `?live=<live view id>` names the live view that this load renders for. The hub takes the id only from the
        // session and for the App that opened it, and the view then loads without refresh.
        const liveId = method === "view" ? url.searchParams.get("live") : null;
        const seen: { render?: LiveRender | undefined; reads?: ChangeSet | undefined } = {};
        try {
          // Rendering is read-only for every actor, the owner included. Writes go only through the POST routes.
          const result = await run(user, app.id, method, args, {
            expireWhenIdle: true,
            readOnly: method === "view",
            access: authorize,
            ...(liveId !== null && LIVE_VIEW_ID.test(liveId)
              ? {
                  onStart: () => {
                    seen.render = live.beginRender(liveId, bindingOf(session), user.orgId, app.id);
                  },
                  onReadSet: (reads: ChangeSet) => {
                    seen.reads = reads;
                  },
                }
              : {}),
          });
          const final = authorize();
          if (final.status === "denied") throw new AccessDeniedError(final.code, final.message);
          // The read set of a render that the route answers replaces the one of its live view. Nothing else does.
          if (seen.render && seen.reads) seen.render.finish(seen.reads);
          // A list's view is an object; an App answers anything else as it is.
          const view =
            typeof result === "object" && result !== null && !Array.isArray(result)
              ? { ...result, ...(app.private ? { private: true } : {}), capacity: app.capacity }
              : result;
          return sendJson(response, 200, view);
        } catch (caught) {
          // Ask the route again before any other answer, so the status never shows how a lapsed invocation ended.
          const lapsed = caught instanceof AccessDeniedError ? undefined : authorize();
          const error = lapsed?.status === "denied" ? new AccessDeniedError(lapsed.code, lapsed.message) : caught;
          if (error instanceof AccessDeniedError) {
            if (error.code === "session") return response.writeHead(401).end();
            if (error.code === "published") return response.writeHead(403).end();
            return sendJson(response, 404, { error: APP_UNAVAILABLE });
          }
          if (error instanceof AppBusyError) {
            return sendJson(response, 503, { code: "busy", error: error.message });
          }
          if (error instanceof RefusedError) return sendJson(response, 403, { code: error.code, error: error.message });
          return sendJson(response, 502, { error: "La app no pudo responder." });
        } finally {
          // A render that did not finish keeps the read set of its live view.
          seen.render?.fail();
        }
      }

      if (
        path === "/shell/api/flows" ||
        path.startsWith("/shell/api/flows/") ||
        path.startsWith("/shell/api/flow-runs/") ||
        path.startsWith("/shell/api/flow-proposals/")
      ) {
        return flowRoute(request, response, path, url, user, () => oidc.sessionActive(session));
      }

      if (request.method === "GET" && path === "/shell/api/sources") {
        const chatId = url.searchParams.get("chatId");
        const chat = chatId === null ? undefined : chats.getChatSummary(user, chatId);
        if (chatId !== null && !chat) return response.writeHead(404).end();
        const workspaceId =
          chat?.workspaceId ?? url.searchParams.get("workspaceId") ?? chats.listWorkspaces(user)[0]?.id;
        return sendJson(response, 200, { sources: workspaceId ? sources.list(user, workspaceId) : [] });
      }

      if (request.method === "GET" && path === "/shell/api/agents") {
        const workspaceId = url.searchParams.get("workspaceId") ?? chats.listWorkspaces(user)[0]?.id;
        const held = workspaceId ? sources.list(user, workspaceId) : [];
        return sendJson(response, 200, { agents: agentListing(store.agentProfiles(user.orgId), held) });
      }

      const sourceMatch = path.match(/^\/shell\/api\/source-results\/([0-9a-f-]{36})$/);
      if (request.method === "GET" && sourceMatch?.[1]) {
        const record = chats.sourceExcerpt(user, sourceMatch[1]);
        if (!record || !sources.authorizeReferences(user, record.workspaceId)(record)) {
          return sendJson(response, 404, { error: "Fuente no disponible." });
        }
        return sendJson(response, 200, {
          label: record.label,
          excerpt: record.excerpt,
          rows: appDraftEnabled ? record.rows?.map((text, id) => ({ id, text })) : undefined,
        });
      }

      const sourcedDraftMatch = path.match(/^\/shell\/api\/chats\/([A-Za-z0-9-]+)\/source-drafts$/);
      if (request.method === "POST" && sourcedDraftMatch?.[1]) {
        if (!appDraftEnabled) return response.writeHead(404).end();
        const body = await readJsonObject(request);
        if (typeof body === "number") return response.writeHead(body).end();
        if (!oidc.sessionActive(session)) return response.writeHead(401).end();
        const selection = parseSourceSelection(body);
        if (!selection) return response.writeHead(400).end();
        const draft = appDrafts.createFromSource(user, sourcedDraftMatch[1], selection, sources.resolveSelection);
        if (!draft) return sendJson(response, 404, { error: "Fuente no disponible." });
        return sendJson(response, 201, { draft });
      }

      if (request.method === "GET" && path === "/shell/api/chats") {
        const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
        const list = chats.listChats(user, workspaceId);
        if (!list) return sendJson(response, 404, { error: "Workspace no disponible." });
        return sendJson(response, 200, { chats: list });
      }

      if (request.method === "POST" && path === "/shell/api/chats") {
        const body = await readJsonObject(request);
        if (typeof body === "number") return response.writeHead(body).end();
        if (!oidc.sessionActive(session)) return response.writeHead(401).end();
        const parsed = parseCreateChatBody(body);
        if (!parsed) return response.writeHead(400).end();
        const { agentProfileId, ...input } = parsed;
        const agentProfile = agentProfileId
          ? store.agentProfiles(user.orgId).find(({ id }) => id === agentProfileId)
          : undefined;
        if (agentProfileId && !agentProfile) return sendJson(response, 404, { error: "Agente no disponible." });
        const chat = chats.createChat(user, { ...input, agentProfile });
        if (!chat) return sendJson(response, 404, { error: "Workspace no disponible." });
        return sendJson(response, 201, { chat });
      }

      const chatMatch = path.match(/^\/shell\/api\/chats\/([A-Za-z0-9-]+)$/);
      if (chatMatch?.[1]) {
        const chatId = chatMatch[1];
        if (request.method === "GET") {
          const detail = chats.getChat(user, chatId);
          if (!detail) return sendJson(response, 404, { error: "Chat no disponible." });
          const drafts = [
            ...appDrafts.list(user, chatId, sources.resolveSelection),
            ...compositions.list(user, chatId),
          ];
          const profile = chats.pinnedProfile(user, chatId);
          const agent =
            profile === "invalid"
              ? { name: "Asistente", starters: [], sources: [], unavailableSources: 0, enabled: false }
              : profile
                ? chatAgent(
                    profile,
                    sources.list(user, detail.chat.workspaceId),
                    !store.isAgentProfileOff(user.orgId, profile.id),
                  )
                : null;
          const flowProposals = store.flows.proposals(user, chatId);
          if (!detail.chat.externallySourced) {
            return sendJson(response, 200, { ...detail, drafts, flowProposals, agent });
          }
          const authorized = sources.authorizeReferences(user, detail.chat.workspaceId);
          const references = Map.groupBy(
            chats.sourceReferences(user, chatId).filter(authorized),
            (record) => record.turnId,
          );
          return sendJson(response, 200, {
            chat: detail.chat,
            drafts,
            flowProposals,
            agent,
            turns: detail.turns.map((turn) => ({
              ...turn,
              references: references.get(turn.id)?.map(({ id, label }) => ({ id, label })) ?? [],
            })),
          });
        }
        if (request.method === "PATCH") {
          const body = await readJsonObject(request);
          if (typeof body === "number") return response.writeHead(body).end();
          if (!oidc.sessionActive(session)) return response.writeHead(401).end();
          const title = parseRenameBody(body);
          if (!title) return response.writeHead(400).end();
          const chat = chats.renameChat(user, chatId, title);
          if (!chat) return sendJson(response, 404, { error: "Chat no disponible." });
          return sendJson(response, 200, { chat });
        }
        if (request.method === "DELETE") {
          const result = chats.deleteChat(user, chatId);
          if (result === "not_found") return sendJson(response, 404, { error: "Chat no disponible." });
          if (result === "in_flight") return sendJson(response, 409, { error: "Hay una respuesta en curso." });
          return response.writeHead(204).end();
        }
        return response.writeHead(405).end();
      }

      const messageMatch = path.match(/^\/shell\/api\/chats\/([A-Za-z0-9-]+)\/messages$/);
      if (request.method !== "POST" || !messageMatch?.[1]) return response.writeHead(404).end();
      const chatId = messageMatch[1];

      if (!reply) return response.writeHead(503).end();
      if (active.size >= maxActive) return response.writeHead(429).end();

      const body = await readJsonObject(request);
      if (typeof body === "number") return response.writeHead(body).end();
      const parsed = parseMessageBody(body);
      if (!parsed) return response.writeHead(400).end();

      if (!oidc.sessionActive(session)) return response.writeHead(401).end();
      if (active.size >= maxActive) return response.writeHead(429).end();

      const started = chats.beginTurn(
        user,
        chatId,
        parsed.requestId,
        parsed.prompt,
        parsed.sourceIds,
        canSendSourceHistory,
        (id) => store.isAgentProfileOff(user.orgId, id),
      );
      if (started.status === "not_found") return sendJson(response, 404, { error: "Chat no disponible." });
      if (started.status === "agent_disabled")
        return sendJson(response, 403, { error: "Este agente fue desactivado." });
      if (started.status === "source_history_denied") {
        return sendJson(response, 403, { error: "El modelo no está autorizado para usar el historial de fuentes." });
      }
      if (started.status === "in_flight") return sendJson(response, 409, { error: "Ya hay una respuesta en curso." });
      if (started.status === "duplicate") {
        if (
          started.turn.state === "completed" &&
          started.turn.userMessage === parsed.prompt &&
          JSON.stringify(started.turn.sourceIds) === JSON.stringify(parsed.sourceIds)
        ) {
          const records = parsed.sourceIds.length ? chats.sourceReferences(user, chatId) : [];
          const authorize = records.length ? sources.authorizeReferences(user, started.chat.workspaceId) : () => false;
          const references = records
            .filter((record) => record.turnId === started.turn.id && authorize(record))
            .map(({ id, label }) => ({ id, label }));
          const replayed = replayReply(started.turn.assistantMessage ?? "", references, started.turn.displaySurfaces);
          for (const [name, value] of replayed.headers) {
            if (name.toLowerCase() !== "cache-control") response.setHeader(name, value);
          }
          if (!replayed.body) return response.writeHead(502).end();
          response.flushHeaders();
          await pipeline(Readable.fromWeb(replayed.body), response);
          return;
        }
        return sendJson(response, 409, { error: "La solicitud ya fue procesada.", turn: started.turn });
      }

      const turnId = started.turn.id;
      const controller = new AbortController();
      const abort = (reason = "cancelled") => controller.abort(reason);
      const disconnect = () => {
        if (!response.writableFinished) abort("cancelled");
      };
      const destroy = () => response.destroy();
      const expiry = setInterval(() => {
        if (!oidc.sessionActive(session)) abort("cancelled");
      }, 250).unref();
      const timeout = setTimeout(() => abort("cancelled"), maxDuration).unref();

      let committed = false;
      const commit = (
        outcome: "completed" | "cancelled" | "failed" | "interrupted",
        text: string,
        displaySurfaces?: UiSurfaceV1[],
      ) => {
        if (committed) return;
        const state =
          controller.signal.reason === "interrupted"
            ? "interrupted"
            : outcome === "completed" && !oidc.sessionActive(session)
              ? "cancelled"
              : outcome;
        chats.finishTurn(
          user.orgId,
          chatId,
          turnId,
          state,
          text.length > 0 ? text : null,
          state === "completed" ? displaySurfaces : undefined,
        );
        committed = true;
      };

      active.set(turnId, { session, controller });
      response.once("close", disconnect);
      controller.signal.addEventListener("abort", destroy, { once: true });

      let partialText = () => "";
      try {
        controller.signal.throwIfAborted();
        if (!oidc.sessionActive(session)) {
          commit("cancelled", "");
          return response.writeHead(401).end();
        }
        let sales: { binding: SalesBinding; snapshot: SalesSnapshot } | undefined;
        const sourcedApp = sources.offersSales(user, started.chat.workspaceId, parsed.sourceIds)
          ? {
              available: () =>
                !!sales &&
                oidc.sessionActive(session) &&
                sources.canReadSales(user, started.chat.workspaceId, sales.binding),
              propose: (spec: Parameters<typeof compositions.create>[3]) => {
                const draft =
                  sales &&
                  oidc.sessionActive(session) &&
                  compositions.create(user, chatId, started.chat.workspaceId, spec, { ...sales, query: parsed.prompt });
                if (!draft) throw new Error("Fuente no disponible.");
                return draft;
              },
            }
          : undefined;
        const stream = reply(
          started.history,
          controller.signal,
          ({ outcome, text, displaySurfaces }) => commit(outcome, text, displaySurfaces),
          parsed.sourceIds.length
            ? () =>
                sources.readTurn(
                  user,
                  started.chat,
                  turnId,
                  parsed.sourceIds,
                  parsed.prompt,
                  controller.signal,
                  () => oidc.sessionActive(session),
                  (binding, snapshot) => {
                    sales = { binding, snapshot };
                  },
                )
            : undefined,
          started.chat.externallySourced
            ? undefined
            : (spec) => {
                if (!oidc.sessionActive(session)) {
                  abort();
                  throw new Error("La sesión ya no es válida.");
                }
                const draft =
                  spec.version === 2
                    ? compositions.create(user, chatId, started.chat.workspaceId, spec)
                    : appDrafts.create(user, chatId, spec);
                if (!draft) throw new Error("Chat no disponible.");
                return draft;
              },
          started.profile,
          {
            apps: flowApps(user, started.chat.workspaceId),
            propose: (spec) => {
              if (!oidc.sessionActive(session)) {
                abort();
                throw new Error("La sesión ya no es válida.");
              }
              return { proposalId: store.flows.propose(user, chatId, spec).id };
            },
          },
          sourcedApp,
        );
        partialText = stream.partialText;
        for (const [name, value] of stream.response.headers) {
          if (name.toLowerCase() !== "cache-control") response.setHeader(name, value);
        }
        if (!stream.response.body) {
          commit("failed", "");
          return response.writeHead(502).end();
        }
        response.flushHeaders();
        await pipeline(Readable.fromWeb(stream.response.body), response, { signal: controller.signal });
      } finally {
        clearInterval(expiry);
        clearTimeout(timeout);
        active.delete(turnId);
        response.off("close", disconnect);
        controller.signal.removeEventListener("abort", destroy);
        if (!committed) {
          commit(controller.signal.reason === "interrupted" ? "interrupted" : "cancelled", partialText());
        }
      }
    },
  };
}
