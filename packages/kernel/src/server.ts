import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, STATUS_CODES } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonValue, OrgId, ProcessApi, RuntimeDriver, StoreApi } from "@ag-os/protocol";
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
  StoreInputError,
} from "@ag-os/protocol";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { WebSocketServer } from "ws";
import { Kernel, type KernelOptions } from "./kernel.ts";
import { Store, type StoreOptions } from "./store.ts";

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

class OwnerApi extends RpcTarget implements StoreApi, ProcessApi {
  #store: Store;
  #kernel: Kernel;
  #org: OrgId;

  constructor(store: Store, kernel: Kernel, org: OrgId) {
    super();
    this.#store = store;
    this.#kernel = kernel;
    this.#org = org;
  }

  createWorkspace(name: unknown) {
    return this.#store.createWorkspace(this.#org, name);
  }
  listWorkspaces() {
    return this.#store.listWorkspaces(this.#org);
  }
  uploadBundle(entry: unknown, files: unknown, workspaceId?: unknown) {
    return this.#store.uploadBundle(this.#org, entry, files, workspaceId);
  }
  createApp(name: unknown, workspaceId: unknown, bundleId: unknown, runtime: unknown) {
    return this.#store.createApp(this.#org, name, workspaceId, bundleId, runtime);
  }
  listApps() {
    return this.#store.listApps(this.#org);
  }
  createResource(workspaceId: unknown, type: unknown) {
    return this.#store.createResource(this.#org, workspaceId, type);
  }
  createGrant(appId: unknown, resourceId: unknown, binding: unknown, methods: unknown) {
    return this.#store.createGrant(this.#org, appId, resourceId, binding, methods);
  }
  revokeGrant(grantId: unknown) {
    return this.#store.revokeGrant(this.#org, grantId);
  }
  startApp(appId: unknown) {
    return this.#kernel.startApp(this.#org, appId);
  }
  invoke(processId: unknown, method: unknown, args: unknown): Promise<JsonValue> {
    return this.#kernel.invoke(this.#org, processId, method, args);
  }
  stopProcess(processId: unknown) {
    return this.#kernel.stopProcess(this.#org, processId);
  }
  listAudit() {
    return this.#store.listAudit(this.#org);
  }
}

export async function startLocalOwner(options: {
  devLocalOwner: boolean;
  dir: string;
  port: number;
  drivers?: { container?: () => RuntimeDriver };
  storeOptions?: StoreOptions;
  kernelOptions?: KernelOptions;
}) {
  if (!options.devLocalOwner) throw new Error("El modo local requiere --dev-local-owner.");
  mkdirSync(options.dir, { mode: 0o700, recursive: true });
  const directory = lstatSync(options.dir);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
    throw new Error("El directorio de estado debe ser privado y pertenecer al usuario del kernel.");
  }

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
  const server = createServer();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });
  const lock = lockState(options.dir);
  let store: Store | undefined;
  let kernel: Kernel | undefined;
  async function close() {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    try {
      await kernel?.shutdown();
      if (server.listening)
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
    } finally {
      process.off("exit", removeToken);
      try {
        removeToken();
      } finally {
        try {
          store?.close();
        } finally {
          lock.close();
        }
      }
    }
  }

  try {
    store = new Store(join(options.dir, "control.sqlite"), options.storeOptions);
    kernel = new Kernel(store, options.drivers ?? {}, options.kernelOptions);
    const api = new OwnerApi(store, kernel, store.localOrg());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, LOCAL_HOST, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    const allowedOrigin = `http://${LOCAL_HOST}:${address.port}`;
    const challenges = new Map<string, { serverNonce: string; expires: number }>();
    server.on("request", (request, response) => {
      if (request.method === "GET" && request.url === LOCAL_HEALTH_PATH) {
        return response
          .writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/json" })
          .end('{"ok":true}');
      }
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
      sockets.handleUpgrade(request, socket, head, (webSocket) => {
        newWebSocketRpcSession(webSocket as unknown as globalThis.WebSocket, api, {
          onSendError(error) {
            const safe = new Error(
              error instanceof StoreInputError ? error.message : "La solicitud no se pudo completar.",
            );
            delete safe.stack;
            return safe;
          },
        });
      });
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
