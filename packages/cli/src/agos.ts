#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { get } from "node:http";
import { join } from "node:path";
import type {
  AdminApi,
  AuditCheckpoint,
  AuditFilter,
  BundleFile,
  FlowApi,
  IdentityApi,
  JsonValue,
  ObservationPage,
  ProcessApi,
  StoreApi,
} from "@ag-os/protocol";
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
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import WebSocket from "ws";

const usage = `Uso:
  agos workspace create <nombre>
  agos workspace list
  agos bundle upload [--workspace <workspace-id>] <entrada> [otros archivos...]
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
  agos admin resource-type <kv|sqlite> <on|off>
  agos admin agent <perfil-id> <on|off>
  agos admin limit <nombre> <valor>
  agos admin retention <días>
  agos admin users
  agos admin role <usuario-id> <admin|member>
  agos observations list [--after <secuencia>] [--limit <cantidad>]
  agos audit list [--actor <id>] [--kind <tipo>] [--since <fecha ISO>] [--until <fecha ISO>]
  agos audit checkpoint
  agos audit verify [--checkpoint <archivo JSON>]
  agos audit prune
  agos flow create <workspace-id> <nombre> <spec JSON>
  agos flow update <flow-id> <spec JSON>
  agos flow enable <flow-id> [versión]
  agos flow disable <flow-id>
  agos flow run <flow-id> [entrada JSON]
  agos flow runs <flow-id>
  agos flow show <run-id>
  agos flow retry <run-id>
  agos flow drop <run-id>
  agos flow approve <run-id> <step-id>
  agos flow deny <run-id> <step-id>`;

function jsonValue(text: string): JsonValue {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("El valor debe ser JSON.");
  }
  const parsed = parseJsonValue(value);
  if (!parsed.ok) throw new Error("El valor debe ser JSON.");
  return parsed.value;
}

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

type Api = StoreApi & ProcessApi & IdentityApi & FlowApi;
type Invoke = (api: ReturnType<typeof newWebSocketRpcSession<Api>>) => PromiseLike<unknown>;

function admin(action: (api: Pick<RpcStub<AdminApi>, keyof AdminApi>) => PromiseLike<unknown>): Invoke {
  return async (api) => {
    const target = await api.admin();
    if (!target) throw new Error("La administración no está disponible.");
    return await action(target);
  };
}

function auditFilter(args: string[]) {
  const result: AuditFilter = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.slice(2);
    const value = args[i + 1];
    if (
      !args[i]?.startsWith("--") ||
      !value ||
      value.startsWith("--") ||
      (key !== "actor" && key !== "kind" && key !== "since" && key !== "until") ||
      result[key] !== undefined
    ) {
      throw new Error(usage);
    }
    result[key] = value;
  }
  return result;
}

function observationPage(args: string[]): ObservationPage {
  const page: ObservationPage = {};
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i];
    const raw = args[i + 1];
    const key = option === "--after" ? "after" : option === "--limit" ? "limit" : undefined;
    if (key === undefined || page[key] !== undefined || !raw || !/^\d+$/.test(raw)) {
      throw new Error("Página de observaciones no válida.");
    }
    page[key] = Number(raw);
  }
  return page;
}

function readCheckpoint(path: string): AuditCheckpoint {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (
      !value ||
      !Number.isSafeInteger(value.sequence) ||
      value.sequence < 1 ||
      typeof value.hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.hash)
    )
      throw new Error();
    return { sequence: value.sequence, hash: value.hash };
  } catch {
    throw new Error("No se pudo leer un punto de control de auditoría válido.");
  }
}

function command([group, action, ...args]: string[]): Invoke {
  const [first, second, third, fourth, fifth] = args;
  switch (group === "action" ? group : `${group} ${action}`) {
    case "workspace create":
      if (first !== undefined && args.length === 1) return (api) => api.createWorkspace(first);
      break;
    case "workspace list":
      if (args.length === 0) return (api) => api.listWorkspaces();
      break;
    case "bundle upload":
      if (first === "--workspace") {
        if (second !== undefined && third !== undefined) {
          const files = bundleFiles(args.slice(2));
          return (api) => api.uploadBundle(third, files, second);
        }
        break;
      }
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
    case "action":
      if (action === "list" && args.length <= 1) return (api) => api.listActions(first);
      if (
        first !== undefined &&
        args.length === 1 &&
        (action === "approve" || action === "deny" || action === "retry" || action === "drop")
      ) {
        return (api) => {
          if (action === "retry")
            console.error("La primera ejecución puede haber surtido efecto. El reintento puede repetirlo.");
          return api.decideAction(first, action);
        };
      }
      break;
    case "audit list":
      return (api) => api.listAudit(auditFilter(args));
    case "audit checkpoint":
      if (args.length === 0) return (api) => api.auditCheckpoint();
      break;
    case "audit verify":
      if (args.length === 0) return (api) => api.verifyAudit();
      if (args.length === 2 && first === "--checkpoint" && second) {
        const checkpoint = readCheckpoint(second);
        return (api) => api.verifyAudit(checkpoint);
      }
      break;
    case "audit prune":
      if (args.length === 0) return admin((api) => api.pruneAudit());
      break;
    case "flow create":
      if (args.length === 3 && first && second && third)
        return (api) => api.flowCreate(first, second, jsonValue(third));
      break;
    case "flow update":
      if (args.length === 2 && first && second) return (api) => api.flowUpdate(first, jsonValue(second));
      break;
    case "flow enable":
      if (args.length === 1 && first) return (api) => api.flowEnable(first);
      if (args.length === 2 && first && second && Number.isSafeInteger(Number(second))) {
        return (api) => api.flowEnable(first, Number(second));
      }
      break;
    case "flow disable":
      if (args.length === 1 && first) return (api) => api.flowDisable(first);
      break;
    case "flow run":
      if (args.length === 1 && first) return (api) => api.flowRun(first, null);
      if (args.length === 2 && first && second) return (api) => api.flowRun(first, jsonValue(second));
      break;
    case "flow runs":
      if (args.length === 1 && first) return (api) => api.flowRuns(first);
      break;
    case "flow show":
      if (args.length === 1 && first) return (api) => api.flowShow(first);
      break;
    case "flow retry":
      if (args.length === 1 && first) return (api) => api.flowRetry(first);
      break;
    case "flow drop":
      if (args.length === 1 && first) return (api) => api.flowDrop(first);
      break;
    case "flow approve":
      if (args.length === 2 && first && second) return (api) => api.flowApprove(first, second);
      break;
    case "flow deny":
      if (args.length === 2 && first && second) return (api) => api.flowDeny(first, second);
      break;
    case "observations list":
      return (api) => api.listObservations(observationPage(args));
    case "admin resource-type":
      if (args.length === 2 && first && (second === "on" || second === "off")) {
        return admin((api) => api.setResourceType(first, second === "on"));
      }
      break;
    case "admin agent":
      if (args.length === 2 && first && (second === "on" || second === "off")) {
        return admin((api) => api.setAgentProfile(first, second === "on"));
      }
      break;
    case "admin limit":
      if (args.length === 2 && first && second && Number.isFinite(Number(second))) {
        return admin((api) => api.setLimit(first, Number(second)));
      }
      break;
    case "admin retention":
      if (args.length === 1 && first && Number.isSafeInteger(Number(first))) {
        return admin((api) => api.setRetention(Number(first)));
      }
      break;
    case "admin users":
      if (args.length === 0) return admin((api) => api.listUsers());
      break;
    case "admin role":
      if (args.length === 2 && first && (second === "admin" || second === "member")) {
        return admin((api) => api.setRole(first, second));
      }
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
  const base = URL.parse(value);
  if (!base) throw new Error("AGOS_URL no es una URL válida.");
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

const FILE_ERROR_CODES = new Set([
  "EACCES",
  "EIO",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "ENAMETOOLONG",
  "ENOENT",
  "ENOTDIR",
  "EPERM",
]);

try {
  await run(process.argv.slice(2));
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  console.error(
    typeof code === "string" && FILE_ERROR_CODES.has(code)
      ? "No se pudo leer un archivo local."
      : code === undefined && error instanceof Error
        ? error.message
        : "La solicitud falló.",
  );
  process.exitCode = 1;
}
