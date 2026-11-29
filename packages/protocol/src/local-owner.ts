import { homedir } from "node:os";
import { join } from "node:path";

export const LOCAL_HOST = "127.0.0.1";
export const LOCAL_RPC_PATH = "/rpc";
export const OWNER_TOKEN_FILE = "owner.token";

export function localOwnerConfig() {
  const port = Number(process.env.AGOS_PORT ?? 8740);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("AGOS_PORT no es un puerto válido.");
  return { port, dir: process.env.AGOS_STATE_DIR ?? join(homedir(), ".agos") };
}
