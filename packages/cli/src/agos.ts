#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { get } from "node:http";
import { join } from "node:path";
import type { BundleFile, IdentityApi, JsonValue, ProcessApi, StoreApi } from "@ag-os/protocol";
import {
  API_TOKEN,
  bundlePath,
  LOCAL_AUTH_HEX,
  LOCAL_AUTH_NONCE,
  LOCAL_AUTH_PROOF,
  LOCAL_AUTH_SERVER_NONCE,
  LOCAL_CHALLENGE_PATH,
  LOCAL_HOST,
  LOCAL_RPC_PATH,
  localOwnerConfig,
  localOwnerProof,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  MAX_FILE_BYTES,
  matchesLocalOwnerProof,
  OWNER_TOKEN_FILE,
  parseJsonValue,
  RPC_PATH,
} from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";

const usage = `Uso:
  agos workspace create <nombre>
  agos workspace list
  agos bundle upload <entrada> [otros archivos...]
  agos app create <nombre> <workspace-id> <bundle-id> <container|isolate>
  agos app list
  agos app start <app-id>
  agos app invoke <process-id> <método> [argumentos JSON]
  agos app stop <process-id>
  agos resource create <workspace-id> <kv|sqlite>
  agos grant create <app-id> <resource-id> <binding> <método,método...> [auto|manual]
  agos grant revoke <grant-id>
  agos action list [workspace-id]
  agos action approve <action-id>
  agos action deny <action-id>
  agos action retry <action-id>
  agos action drop <action-id>
  agos token list
  agos token revoke <token-id>
  agos identity show
  agos audit list`;

function jsonArgs(text: string | undefined): JsonValue[] {
  if (text === undefined) return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Los argumentos deben ser un arreglo JSON.");
  }
  const parsed = parseJsonValue(value);
  if (!parsed.ok || !Array.isArray(parsed.value)) throw new Error("Los argumentos deben ser un arreglo JSON.");
  return parsed.value;
}

function bundleFiles(paths: string[]): BundleFile[] {
  if (paths.length > MAX_BUNDLE_FILES) throw new Error("El bundle tiene demasiados archivos.");
  let total = 0;
  return paths.map((rawPath) => {
    const path = bundlePath(rawPath);
    const file = statSync(path);
    if (file.size > MAX_FILE_BYTES || !file.isFile()) throw new Error(`Archivo no válido: ${path}`);
    total += file.size;
    if (total > MAX_BUNDLE_BYTES) throw new Error("Bundle demasiado grande.");
    return { path, bytes: new Uint8Array(readFileSync(path)) };
  });
}

type Api = StoreApi & ProcessApi & IdentityApi;
type Invoke = (api: ReturnType<typeof newWebSocketRpcSession<Api>>) => PromiseLike<unknown>;

function command([group, action, ...args]: string[]): Invoke {
  const [first, second, third, fourth, fifth] = args;
  switch (`${group} ${action}`) {
    case "workspace create":
      if (first !== undefined && args.length === 1) return (api) => api.createWorkspace(first);
      break;
    case "workspace list":
      if (args.length === 0) return (api) => api.listWorkspaces();
      break;
    case "bundle upload":
      if (first !== undefined) {
        const files = bundleFiles(args);
        return (api) => api.uploadBundle(first, files);
      }
      break;
    case "app create":
      if (
        first !== undefined &&
        second !== undefined &&
        third !== undefined &&
        fourth !== undefined &&
        args.length === 4
      ) {
        return (api) => api.createApp(first, second, third, fourth);
      }
      break;
    case "app list":
      if (args.length === 0) return (api) => api.listApps();
      break;
    case "app start":
      if (first !== undefined && args.length === 1) return (api) => api.startApp(first);
      break;
    case "app invoke":
      if (first !== undefined && second !== undefined && args.length <= 3) {
        const values = jsonArgs(third);
        return (api) => api.invoke(first, second, values);
      }
      break;
    case "app stop":
      if (first !== undefined && args.length === 1) return (api) => api.stopProcess(first);
      break;
    case "resource create":
      if (first !== undefined && second !== undefined && args.length === 2) {
        return (api) => api.createResource(first, second);
      }
      break;
    case "grant create":
      if (
        first !== undefined &&
        second !== undefined &&
        third !== undefined &&
        fourth !== undefined &&
        args.length <= 5 &&
        (fifth === undefined || fifth === "auto" || fifth === "manual")
      ) {
        const methods = fourth.split(",");
        return (api) => api.createGrant(first, second, third, methods, fifth ?? "auto");
      }
      break;
    case "grant revoke":
      if (first !== undefined && args.length === 1) return (api) => api.revokeGrant(first);
      break;
    case "action list":
      if (args.length === 0) return (api) => api.listActions();
      if (args.length === 1) return (api) => api.listActions(first);
      break;
    case "action approve":
    case "action deny":
    case "action retry":
    case "action drop":
      if (first !== undefined && args.length === 1) {
        if (action !== "approve" && action !== "deny" && action !== "retry" && action !== "drop") break;
        return (api) => {
          if (action === "retry")
            console.error("La primera ejecución puede haber surtido efecto. El reintento puede repetirlo.");
          return api.decideAction(first, action);
        };
      }
      break;
    case "audit list":
      if (args.length === 0) return (api) => api.listAudit();
      break;
    case "token list":
      if (args.length === 0) return (api) => api.listApiTokens();
      break;
    case "token revoke":
      if (first !== undefined && args.length === 1) return (api) => api.revokeApiToken(first);
      break;
    case "identity show":
      if (args.length === 0) return (api) => api.whoAmI();
      break;
  }
  throw new Error(usage);
}

function readOwnerToken(dir: string): string {
  const unsafeState = "El directorio de estado y el token local deben ser privados y pertenecer al usuario actual.";
  const uid = process.getuid?.();
  const isPrivate = (entry: Stats) => entry.uid === uid && (entry.mode & 0o077) === 0;
  const directory = lstatSync(dir);
  if (!directory.isDirectory() || !isPrivate(directory)) throw new Error(unsafeState);

  const path = join(dir, OWNER_TOKEN_FILE);
  const token = lstatSync(path);
  if (!token.isFile() || !isPrivate(token)) throw new Error(unsafeState);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || !isPrivate(file)) throw new Error(unsafeState);
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

async function localSocket() {
  const { dir, port } = localOwnerConfig();
  const token = readOwnerToken(dir);
  if (!LOCAL_AUTH_HEX.test(token)) throw new Error("El token local no es válido.");
  const clientNonce = randomBytes(32).toString("hex");
  const host = `${LOCAL_HOST}:${port}`;
  const origin = `http://${host}`;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      `${origin}${LOCAL_CHALLENGE_PATH}`,
      {
        agent: false,
        headers: { origin, [LOCAL_AUTH_NONCE]: clientNonce },
        signal: AbortSignal.timeout(5000),
      },
      (incoming) => {
        incoming.resume();
        resolve(incoming);
      },
    ).once("error", reject);
  }).catch(() => {
    throw new Error("No se pudo autenticar el kernel.");
  });
  const serverNonce = response.headers[LOCAL_AUTH_SERVER_NONCE];
  if (response.statusCode !== 204 || typeof serverNonce !== "string" || !LOCAL_AUTH_HEX.test(serverNonce)) {
    throw new Error("No se pudo autenticar el kernel.");
  }
  const challenge = { origin, clientNonce, serverNonce };
  if (!matchesLocalOwnerProof(response.headers[LOCAL_AUTH_PROOF], localOwnerProof(token, challenge, "server"))) {
    throw new Error("No se pudo autenticar el kernel.");
  }
  const socket = new WebSocket(`ws://${host}${LOCAL_RPC_PATH}`, {
    origin,
    headers: {
      [LOCAL_AUTH_NONCE]: clientNonce,
      [LOCAL_AUTH_SERVER_NONCE]: serverNonce,
      [LOCAL_AUTH_PROOF]: localOwnerProof(token, challenge, "client"),
    },
    handshakeTimeout: 5000,
  });
  socket.once("upgrade", (response) => {
    if (!matchesLocalOwnerProof(response.headers[LOCAL_AUTH_PROOF], localOwnerProof(token, challenge, "upgrade"))) {
      socket.terminate();
    }
  });
  return socket;
}

function organizationSocket(value: string | undefined, token: string | undefined) {
  if (!value || !token || !API_TOKEN.test(token)) throw new Error("Configura AGOS_URL y un AGOS_API_TOKEN válido.");
  const base = new URL(value);
  const testHttp = process.env.AGOS_DEV_OIDC_HTTP === "1" && base.protocol === "http:" && base.hostname === LOCAL_HOST;
  if (
    (!testHttp && base.protocol !== "https:") ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  ) {
    throw new Error("AGOS_URL debe ser un origen HTTPS.");
  }
  const url = new URL(RPC_PATH, base);
  url.protocol = testHttp ? "ws:" : "wss:";
  return new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 5000 });
}

async function run(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const invoke = command(args);
  const { AGOS_URL: url, AGOS_API_TOKEN: token } = process.env;
  const socket = url === undefined && token === undefined ? await localSocket() : organizationSocket(url, token);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error("No se pudo autenticar el kernel.")));
    });
    const api = newWebSocketRpcSession<Api>(socket as unknown as globalThis.WebSocket);
    const payload = await invoke(api);
    const rpcPayload = (typeof payload === "object" && payload !== null ? payload : {}) as Partial<Disposable>;
    const dispose = rpcPayload[Symbol.dispose];
    delete rpcPayload[Symbol.dispose];
    try {
      const result = parseJsonValue(payload);
      if (!result.ok) throw new Error("La respuesta del kernel no es válida.");
      console.log(
        JSON.stringify(result.value).replace(
          /[\u007f-\u009f]/g,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ),
      );
    } finally {
      dispose?.();
    }
  } finally {
    socket.close();
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  console.error(
    code ? "No se pudo leer un archivo local." : error instanceof Error ? error.message : "La solicitud falló.",
  );
  process.exitCode = 1;
}
