import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, STATUS_CODES } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { OrgId, StoreApi } from "@ag-os/protocol";
import {
  LOCAL_AUTH_HEX,
  LOCAL_AUTH_NONCE,
  LOCAL_AUTH_PROOF,
  LOCAL_HOST,
  LOCAL_RPC_PATH,
  localOwnerProof,
  matchesLocalOwnerProof,
  OWNER_TOKEN_FILE,
  StoreInputError,
} from "@ag-os/protocol";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { WebSocketServer } from "ws";
import { Store } from "./store.ts";

class OwnerApi extends RpcTarget implements StoreApi {
  #store: Store;
  #org: OrgId;

  constructor(store: Store, org: OrgId) {
    super();
    this.#store = store;
    this.#org = org;
  }

  createWorkspace(name: unknown) {
    return this.#store.createWorkspace(this.#org, name);
  }
  listWorkspaces() {
    return this.#store.listWorkspaces(this.#org);
  }
  uploadBundle(entry: unknown, files: unknown) {
    return this.#store.uploadBundle(this.#org, entry, files);
  }
  createApp(name: unknown, workspaceId: unknown, bundleId: unknown, runtime: unknown) {
    return this.#store.createApp(this.#org, name, workspaceId, bundleId, runtime);
  }
  listApps() {
    return this.#store.listApps(this.#org);
  }
  listAudit() {
    return this.#store.listAudit(this.#org);
  }
}

export async function startLocalOwner(options: { devLocalOwner: boolean; dir: string; port: number }) {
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
  const store = new Store(join(options.dir, "control.sqlite"));
  const server = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });
  async function close() {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    try {
      if (server.listening)
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
    } finally {
      process.off("exit", removeToken);
      try {
        removeToken();
      } finally {
        store.close();
      }
    }
  }

  try {
    const api = new OwnerApi(store, store.localOrg());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, LOCAL_HOST, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    const allowedOrigin = `http://${LOCAL_HOST}:${address.port}`;
    sockets.on("headers", (headers, request) => {
      const nonce = request.headers[LOCAL_AUTH_NONCE];
      if (typeof nonce === "string") headers.push(`${LOCAL_AUTH_PROOF}: ${localOwnerProof(token, nonce, "server")}`);
    });
    server.on("upgrade", (request, socket, head) => {
      const nonce = request.headers[LOCAL_AUTH_NONCE];
      const proof = request.headers[LOCAL_AUTH_PROOF];
      const status =
        request.url !== LOCAL_RPC_PATH
          ? 404
          : typeof nonce !== "string" ||
              !LOCAL_AUTH_HEX.test(nonce) ||
              !matchesLocalOwnerProof(proof, localOwnerProof(token, nonce, "client"))
            ? 401
            : request.headers.origin !== allowedOrigin
              ? 403
              : 0;
      if (status) {
        socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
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
