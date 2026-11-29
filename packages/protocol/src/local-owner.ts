import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RPC_PATH } from "./identity-api.ts";

export const LOCAL_HOST = "127.0.0.1";
export const LOCAL_RPC_PATH = RPC_PATH;
export const LOCAL_CHALLENGE_PATH = "/rpc/challenge";
export const LOCAL_HEALTH_PATH = "/health";
export const OWNER_TOKEN_FILE = "owner.token";
export const LOCAL_AUTH_NONCE = "agos-nonce";
export const LOCAL_AUTH_SERVER_NONCE = "agos-server-nonce";
export const LOCAL_AUTH_PROOF = "agos-proof";
export const LOCAL_AUTH_HEX = /^[a-f0-9]{64}$/;

export type LocalOwnerChallenge = { origin: string; clientNonce: string; serverNonce: string };

export function localOwnerProof(
  token: string,
  { origin, clientNonce, serverNonce }: LocalOwnerChallenge,
  role: "client" | "server" | "upgrade",
): string {
  return createHmac("sha256", Buffer.from(token, "hex"))
    .update(`ag-os/local-owner/v2/${role}/${origin}/${clientNonce}/${serverNonce}`)
    .digest("hex");
}

export function matchesLocalOwnerProof(proof: unknown, expected: string): boolean {
  return (
    typeof proof === "string" &&
    LOCAL_AUTH_HEX.test(proof) &&
    timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(expected, "hex"))
  );
}

export function localOwnerConfig() {
  const port = Number(process.env.AGOS_PORT ?? 8740);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("AGOS_PORT no es un puerto válido.");
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const containerRuntime = process.env.AGOS_CONTAINER_RUNTIME ?? "runc";
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(containerRuntime)) {
    throw new Error("AGOS_CONTAINER_RUNTIME no es un runtime válido.");
  }
  return { port, dir: resolve(root, process.env.AGOS_STATE_DIR ?? join(homedir(), ".agos")), containerRuntime };
}
