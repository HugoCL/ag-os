import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, STATUS_CODES } from "node:http";
import { type AddressInfo, isIPv4 } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createReply, type modelConfig } from "@ag-os/agent";
import type { AdminApi, Identity, IdentityApi, OrgId, ProcessApi, RuntimeDriver, StoreApi } from "@ag-os/protocol";
import {
  LOCAL_AUTH_HEX,
  LOCAL_AUTH_NONCE,
  LOCAL_AUTH_PROOF,
  LOCAL_AUTH_SERVER_NONCE,
  LOCAL_CHALLENGE_PATH,
  LOCAL_HEALTH_PATH,
  LOCAL_HOST,
  LOCAL_RPC_PATH,
  localOwnerProof,
  matchesLocalOwnerProof,
  OWNER_TOKEN_FILE,
  RPC_PATH,
  StoreInputError,
} from "@ag-os/protocol";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { type WebSocket, WebSocketServer } from "ws";
import { type AppGatewayConfig, createAppGateway } from "./app-gateway.ts";
import { createChatSources, type PolicySnapshot, policySnapshot, type sourcePolicy } from "./chat-sources.ts";
import { type Scope, scopeOf } from "./identity-store.ts";
import { Kernel, type KernelOptions } from "./kernel.ts";
import { type Credential, createOidc, type identityConfig } from "./oidc.ts";
import { createShell } from "./shell-http.ts";
import { type AccessDecision, Store, type StoreOptions } from "./store.ts";

const MAX_CHALLENGES = 256;
const CHALLENGE_TTL_MS = 10_000;
const SQLITE_BUSY = 5;

function lockState(dir: string): DatabaseSync {
  const lock = new DatabaseSync(join(dir, "owner-lock.sqlite"), { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if (error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY) {
      throw new Error("Otro kernel ya está usando el directorio de estado.");
    }
    throw error;
  }
}

class AdminTarget extends RpcTarget implements AdminApi {
  #store: Store;
  #scope: () => Scope;

  constructor(store: Store, scope: () => Scope) {
    super();
    this.#store = store;
    this.#scope = scope;
  }

  listAudit(filter?: unknown) {
    return this.#store.listAudit(scopeOf(this.#scope()).org, filter);
  }
  setResourceType(type: unknown, enabled: unknown) {
    return this.#store.setResourceType(this.#scope(), type, enabled);
  }
  setAgentProfile(id: unknown, enabled: unknown) {
    return this.#store.setAgentProfile(this.#scope(), id, enabled);
  }
  setLimit(name: unknown, value: unknown) {
    return this.#store.setLimit(this.#scope(), name, value);
  }
  setRetention(days: unknown) {
    return this.#store.setRetention(this.#scope(), days);
  }
  listUsers() {
    return this.#store.identity.listUsers(scopeOf(this.#scope()).org);
  }
  setRole(id: unknown, role: unknown) {
    const scope = this.#scope();
    if (typeof scope === "string") throw new StoreInputError("El modo local no usa una identidad OIDC.");
    return this.#store.identity.setRole(scope, id, role);
  }
  pruneAudit() {
    return this.#store.pruneAudit(this.#scope());
  }
}

class ControlApi extends RpcTarget implements StoreApi, ProcessApi, IdentityApi {
  #store: Store;
  #kernel: Kernel;
  #scope: () => Scope;
  #kind: Credential["kind"] | undefined;
  #snapshot: (() => PolicySnapshot) | undefined;

  constructor(
    store: Store,
    kernel: Kernel,
    scope: () => Scope,
    kind?: Credential["kind"],
    snapshot?: () => PolicySnapshot,
  ) {
    super();
    this.#store = store;
    this.#kernel = kernel;
    this.#scope = scope;
    this.#kind = kind;
    this.#snapshot = snapshot;
  }

  createWorkspace(name: unknown) {
    return this.#store.createWorkspace(this.#scope(), name);
  }
  listWorkspaces() {
    return this.#store.listWorkspaces(this.#scope());
  }
  uploadBundle(entry: unknown, files: unknown, workspaceId?: unknown) {
    return this.#store.uploadBundle(this.#scope(), entry, files, workspaceId);
  }
  createApp(name: unknown, workspaceId: unknown, bundleId: unknown, runtime: unknown) {
    return this.#store.createApp(this.#scope(), name, workspaceId, bundleId, runtime);
  }
  listApps() {
    return this.#store.listApps(this.#scope());
  }
  createResource(workspaceId: unknown, type: unknown) {
    return this.#store.createResource(this.#scope(), workspaceId, type);
  }
  createGrant(appId: unknown, resourceId: unknown, binding: unknown, methods: unknown, approval?: unknown) {
    return this.#store.createGrant(this.#scope(), appId, resourceId, binding, methods, approval);
  }
  revokeGrant(grantId: unknown) {
    return this.#store.revokeGrant(this.#scope(), grantId);
  }
  listActions(workspaceId?: unknown) {
    return this.#store.listActions(this.#scope(), workspaceId, this.#snapshot);
  }
  decideAction(id: unknown, decision: unknown) {
    return this.#store.decideAction(this.#scope(), id, decision, this.#snapshot);
  }
  startApp(appId: unknown) {
    return this.#kernel.startApp(this.#scope(), appId);
  }
  invoke(processId: unknown, method: unknown, args: unknown) {
    // The credential may end while the invoke waits for the App. The kernel asks again before it starts and before each
    // write of the App, and the denial is the message of the credential check.
    const access = (): AccessDecision => {
      try {
        this.#scope();
        return { status: "allowed", level: "owner" };
      } catch (error) {
        const message = error instanceof StoreInputError ? error.message : "La sesión o el token ya no es válido.";
        return { status: "denied", code: "session", message };
      }
    };
    return this.#kernel.invoke(this.#scope(), processId, method, args, { access });
  }
  stopProcess(processId: unknown) {
    return this.#kernel.stopProcess(this.#scope(), processId);
  }
  #adminScope(): Scope {
    const scope = this.#scope();
    if (typeof scope !== "string" && scope.role !== "admin") {
      throw new StoreInputError("La auditoría no está disponible.");
    }
    return scope;
  }
  listAudit(filter?: unknown) {
    return this.#store.listAudit(scopeOf(this.#adminScope()).org, filter);
  }
  auditCheckpoint() {
    return this.#store.auditCheckpoint(scopeOf(this.#adminScope()).org);
  }
  verifyAudit(checkpoint?: unknown) {
    return this.#store.verifyAudit(scopeOf(this.#adminScope()).org, checkpoint);
  }
  listObservations(page?: unknown) {
    return this.#store.listObservations(scopeOf(this.#adminScope()).org, page);
  }
  #identity(): Identity {
    const scope = this.#scope();
    if (typeof scope === "string") throw new StoreInputError("El modo local no usa una identidad OIDC.");
    return scope;
  }
  whoAmI() {
    return this.#identity();
  }
  admin() {
    const scope = this.#scope();
    return typeof scope === "string" || scope.role === "admin"
      ? new AdminTarget(this.#store, () => this.#adminScope())
      : null;
  }
  createApiToken(name: unknown, lifetimeSeconds: unknown) {
    if (this.#kind !== "session") throw new StoreInputError("Se requiere una sesión del navegador.");
    return this.#store.identity.createToken(this.#identity(), name, lifetimeSeconds);
  }
  listApiTokens() {
    return this.#store.identity.listTokens(this.#identity());
  }
  revokeApiToken(id: unknown) {
    return this.#store.identity.revokeToken(this.#identity(), id);
  }
  flowCreate(workspaceId: unknown, name: unknown, spec: unknown) {
    return this.#store.flows.create(this.#scope(), workspaceId, name, spec);
  }
  flowUpdate(flowId: unknown, spec: unknown) {
    return this.#store.flows.update(this.#scope(), flowId, spec);
  }
  flowEnable(flowId: unknown, version?: unknown) {
    return this.#store.flows.enable(this.#scope(), flowId, version);
  }
  flowDisable(flowId: unknown) {
    return this.#store.flows.disable(this.#scope(), flowId);
  }
  flowRun(flowId: unknown, input?: unknown) {
    return this.#store.flows.run(this.#scope(), flowId, input ?? null);
  }
  flowRuns(flowId: unknown) {
    return this.#store.flows.runs(this.#scope(), flowId);
  }
  flowShow(runId: unknown) {
    return this.#store.flows.show(this.#scope(), runId);
  }
  flowRetry(runId: unknown) {
    return this.#store.flows.retry(this.#scope(), runId);
  }
  flowDrop(runId: unknown) {
    return this.#store.flows.drop(this.#scope(), runId);
  }
  flowApprove(runId: unknown, stepId: unknown) {
    return this.#store.flows.approve(this.#scope(), runId, stepId);
  }
  flowDeny(runId: unknown, stepId: unknown) {
    return this.#store.flows.deny(this.#scope(), runId, stepId);
  }
}

type ServerOptions = {
  dir: string;
  port: number;
  drivers?: { container?: () => RuntimeDriver };
  storeOptions?: StoreOptions;
  kernelOptions?: KernelOptions;
};

function createControl(options: ServerOptions) {
  mkdirSync(options.dir, { mode: 0o700, recursive: true });
  const directory = lstatSync(options.dir);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
    throw new Error("El directorio de estado debe ser privado y pertenecer al usuario del kernel.");
  }

  const lock = lockState(options.dir);
  let store: Store;
  try {
    store = new Store(join(options.dir, "control.sqlite"), options.storeOptions);
  } catch (error) {
    lock.close();
    throw error;
  }
  const kernel = new Kernel(store, options.drivers ?? {}, options.kernelOptions);
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  const server = createServer();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });
  let retention: NodeJS.Timeout | undefined;
  function maintain(org: OrgId) {
    const prune = () => {
      try {
        store.pruneAudit(org);
        store.flows.prune();
      } catch (error) {
        const detail = error instanceof StoreInputError ? ` ${error.message}` : "";
        console.error(`No se pudo aplicar la retención de auditoría.${detail}`);
      }
    };
    prune();
    retention = setInterval(prune, 86_400_000).unref();
  }
  async function close() {
    clearInterval(retention);
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    try {
      if (server.listening)
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
    } finally {
      try {
        // Stop admitting steps. One already in flight is recovered on the next start, from its effect marker.
        store.flows.close();
        kernel.close();
        await kernel.shutdown();
      } finally {
        try {
          await store.close();
        } finally {
          lock.close();
        }
      }
    }
  }
  async function listen() {
    await store.recoverActions();
    store.flows.recover();
    store.flows.pumpInBackground();
    store.chats.recover();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, LOCAL_HOST, () => {
        server.off("error", reject);
        resolve();
      });
    });
    return server.address() as AddressInfo;
  }
  return { store, kernel, server, sockets, close, listen, maintain };
}

function connect(socket: WebSocket, api: ControlApi) {
  newWebSocketRpcSession(socket as unknown as globalThis.WebSocket, api, {
    onSendError(error) {
      const safe = new Error(error instanceof StoreInputError ? error.message : "La solicitud no se pudo completar.");
      delete safe.stack;
      return safe;
    },
  });
}

/** The runner that the Shell and the App Gateway use. The process registry is the kernel's, so flows share it. */
export function appRunner(kernel: Kernel) {
  return kernel.runApp.bind(kernel);
}

export async function startOrganization(
  options: ServerOptions & {
    identity: ReturnType<typeof identityConfig>;
    apps?: AppGatewayConfig | undefined;
    model?: ReturnType<typeof modelConfig>;
    sources?: ReturnType<typeof sourcePolicy>;
    allowExternalSourceModel?: boolean;
    shellAssets?: URL | undefined;
  },
) {
  const hostname = options.model ? new URL(options.model.endpoint).hostname : "";
  const canSendSourceHistory =
    !options.model ||
    options.allowExternalSourceModel === true ||
    hostname === "localhost" ||
    hostname === "[::1]" ||
    (isIPv4(hostname) && hostname.startsWith("127."));
  if (options.sources && !canSendSourceHistory) {
    throw new Error("Configura AGOS_MCP_ALLOW_EXTERNAL_MODEL=1 para enviar datos de fuentes a un modelo externo.");
  }
  const control = createControl({ ...options, storeOptions: { ...options.storeOptions, sources: options.sources } });
  const { store, kernel, server, sockets, close: closeControl, listen, maintain } = control;
  const run = appRunner(kernel);
  const shell = createShell(
    options.identity.redirect.origin,
    store,
    run,
    options.model && createReply(options.model),
    createChatSources(store.chats, options.sources),
    canSendSourceHistory,
    options.model?.appDraft,
    options.shellAssets,
  );
  const appServer = createServer();
  async function close() {
    // First the streams of the Shell and the App Gateway, which hold their connections open until they end.
    shell.close();
    if (appServer.listening) await new Promise((resolve) => appServer.close(resolve));
    await closeControl();
  }
  try {
    const org = store.localOrg();
    maintain(org);
    const controlOrigin = options.identity.redirect.origin;
    const controlHost = new URL(controlOrigin).hostname;
    if ([...(options.apps?.routes.keys() ?? [])].some((origin) => new URL(origin).hostname === controlHost)) {
      throw new Error("Una app no puede usar el host de control.");
    }
    store.appAccess.publish(org, options.apps?.routes ?? new Map());
    store.appAccess.configureProviders(org, options.apps?.providers ?? new Map());
    const gateway =
      options.apps &&
      createAppGateway({
        access: store.appAccess,
        config: options.apps,
        controlOrigin,
        run: ({ identity, publication }, method, args, options) =>
          run(identity, publication.appId, method, args, options),
        live: store.live,
      });
    const oidc = await createOidc(options.identity, store.identity, org, shell.signOut, gateway?.handoff);
    store.appAccess.trustIssuer(org, oidc.issuer);
    server.on("request", (request, response) => {
      void shell.handle(request, response, oidc).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    server.on("upgrade", (request, socket, head) => {
      const credential = request.url === RPC_PATH ? oidc.upgrade(request) : 404;
      const identify = typeof credential === "object" ? () => oidc.authenticate(credential) : undefined;
      if (typeof credential !== "object" || !identify?.()) {
        const status = typeof credential === "number" ? credential : 401;
        return socket.end(
          `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
      }
      const api = new ControlApi(
        store,
        kernel,
        () => {
          const user = identify();
          if (!user) throw new StoreInputError("La sesión o el token ya no es válido.");
          return user;
        },
        credential.kind,
        () => policySnapshot(options.sources),
      );
      sockets.handleUpgrade(request, socket, head, (webSocket) => connect(webSocket, api));
    });
    let appAddress: AddressInfo | undefined;
    if (gateway && options.apps) {
      const { port } = options.apps;
      appServer.on("request", (request, response) => {
        void gateway.handle(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(503);
          response.end();
        });
      });
      appServer.on("upgrade", (_request, socket) => socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"));
      appAddress = await new Promise<AddressInfo>((resolve, reject) => {
        appServer.once("error", reject);
        appServer.listen(port, LOCAL_HOST, () => resolve(appServer.address() as AddressInfo));
      });
    }
    return { address: await listen(), appAddress, close, store };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function startLocalOwner(options: ServerOptions & { devLocalOwner: boolean }) {
  if (!options.devLocalOwner) throw new Error("El modo local requiere --dev-local-owner.");
  const token = randomBytes(32).toString("hex");
  const tokenFile = join(options.dir, OWNER_TOKEN_FILE);
  const tokenContents = `${token}\n`;
  let published = false;
  function removeToken() {
    if (!published) return;
    try {
      if (readFileSync(tokenFile, "utf8") === tokenContents) rmSync(tokenFile, { force: true });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
  }
  const { store, kernel, server, sockets, close: closeControl, listen, maintain } = createControl(options);
  async function close() {
    try {
      process.off("exit", removeToken);
      removeToken();
    } finally {
      await closeControl();
    }
  }
  try {
    const org = store.localOrg();
    maintain(org);
    const api = new ControlApi(store, kernel, () => org);
    const address = await listen();
    const allowedOrigin = `http://${LOCAL_HOST}:${address.port}`;
    const challenges = new Map<string, { serverNonce: string; expires: number }>();
    server.on("request", (request, response) => {
      if (request.method === "GET" && request.url === LOCAL_HEALTH_PATH) return response.writeHead(204).end();
      if (request.method !== "GET" || request.url !== LOCAL_CHALLENGE_PATH) return response.writeHead(404).end();
      if (request.headers.origin !== allowedOrigin) return response.writeHead(403).end();
      const clientNonce = request.headers[LOCAL_AUTH_NONCE];
      if (typeof clientNonce !== "string" || !LOCAL_AUTH_HEX.test(clientNonce)) return response.writeHead(400).end();
      const serverNonce = randomBytes(32).toString("hex");
      const oldest = challenges.keys().next().value;
      if (challenges.size >= MAX_CHALLENGES && oldest !== undefined) challenges.delete(oldest);
      challenges.set(clientNonce, { serverNonce, expires: Date.now() + CHALLENGE_TTL_MS });
      response
        .writeHead(204, {
          "Cache-Control": "no-store",
          [LOCAL_AUTH_SERVER_NONCE]: serverNonce,
          [LOCAL_AUTH_PROOF]: localOwnerProof(token, { origin: allowedOrigin, clientNonce, serverNonce }, "server"),
        })
        .end();
    });
    sockets.on("headers", (headers, request) => {
      const clientNonce = request.headers[LOCAL_AUTH_NONCE];
      const serverNonce = request.headers[LOCAL_AUTH_SERVER_NONCE];
      if (typeof clientNonce === "string" && typeof serverNonce === "string") {
        const proof = localOwnerProof(token, { origin: allowedOrigin, clientNonce, serverNonce }, "upgrade");
        headers.push(`${LOCAL_AUTH_PROOF}: ${proof}`);
      }
    });
    server.on("upgrade", (request, socket, head) => {
      const clientNonce = request.headers[LOCAL_AUTH_NONCE];
      const serverNonce = request.headers[LOCAL_AUTH_SERVER_NONCE];
      const pending = typeof clientNonce === "string" ? challenges.get(clientNonce) : undefined;
      const status =
        request.url !== LOCAL_RPC_PATH
          ? 404
          : request.headers.origin !== allowedOrigin
            ? 403
            : typeof clientNonce !== "string" ||
                typeof serverNonce !== "string" ||
                pending?.serverNonce !== serverNonce ||
                pending.expires < Date.now() ||
                !matchesLocalOwnerProof(
                  request.headers[LOCAL_AUTH_PROOF],
                  localOwnerProof(token, { origin: allowedOrigin, clientNonce, serverNonce }, "client"),
                )
              ? 401
              : 0;
      if (status) {
        socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      if (typeof clientNonce === "string") challenges.delete(clientNonce);
      sockets.handleUpgrade(request, socket, head, (webSocket) => connect(webSocket, api));
    });
    const temporary = join(options.dir, `.${OWNER_TOKEN_FILE}-${randomBytes(16).toString("hex")}`);
    try {
      writeFileSync(temporary, tokenContents, { flag: "wx", mode: 0o600 });
      renameSync(temporary, tokenFile);
      published = true;
      process.once("exit", removeToken);
    } finally {
      rmSync(temporary, { force: true });
    }
    return { address, close };
  } catch (error) {
    await close();
    throw error;
  }
}
