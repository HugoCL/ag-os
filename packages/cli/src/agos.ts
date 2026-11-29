#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BundleFile, StoreApi } from "@ag-os/protocol";
import {
  bundlePath,
  LOCAL_HOST,
  LOCAL_RPC_PATH,
  localOwnerConfig,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  MAX_FILE_BYTES,
  OWNER_TOKEN_FILE,
  parseJsonValue,
} from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";

const usage = `Uso:
  agos workspace create <nombre>
  agos workspace list
  agos bundle upload <entrada> [otros archivos...]
  agos app create <nombre> <workspace-id> <bundle-id> <container|isolate>
  agos app list
  agos audit list`;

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

type Invoke = (api: ReturnType<typeof newWebSocketRpcSession<StoreApi>>) => PromiseLike<unknown>;

function command([group, action, ...args]: string[]): Invoke {
  const [first, second, third, fourth] = args;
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
    case "audit list":
      if (args.length === 0) return (api) => api.listAudit();
      break;
  }
  throw new Error(usage);
}

async function run(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const invoke = command(args);
  const { dir, port } = localOwnerConfig();
  const token = readFileSync(join(dir, OWNER_TOKEN_FILE), "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("El token local no es válido.");
  const host = `${LOCAL_HOST}:${port}`;
  const socket = new WebSocket(`ws://${host}${LOCAL_RPC_PATH}`, {
    origin: `http://${host}`,
    headers: { authorization: `Bearer ${token}` },
    handshakeTimeout: 5000,
  });
  try {
    const api = newWebSocketRpcSession<StoreApi>(socket as unknown as globalThis.WebSocket);
    const payload = await invoke(api);
    if (typeof payload !== "object" || payload === null) throw new Error("La respuesta del kernel no es válida.");
    const rpcPayload = payload as Partial<Disposable>;
    const dispose = rpcPayload[Symbol.dispose];
    delete rpcPayload[Symbol.dispose];
    try {
      const result = parseJsonValue(payload);
      if (!result.ok) throw new Error("La respuesta del kernel no es válida.");
      console.log(JSON.stringify(result.value));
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
