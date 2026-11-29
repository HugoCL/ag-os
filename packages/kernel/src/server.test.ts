import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { StoreApi } from "@ag-os/protocol";
import {
  LOCAL_AUTH_NONCE,
  LOCAL_AUTH_PROOF,
  LOCAL_AUTH_SERVER_NONCE,
  LOCAL_CHALLENGE_PATH,
  localOwnerProof,
} from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { startLocalOwner } from "./server.ts";

test("does not start without the development flag", async () => {
  const dir = join(homedir(), "unused");
  await assert.rejects(startLocalOwner({ devLocalOwner: false, dir, port: 0 }), /--dev-local-owner/);
});

test("removes the owner token on shutdown", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kernel = await startLocalOwner({ devLocalOwner: true, dir, port: 0 });
  const tokenFile = join(dir, "owner.token");
  assert.equal(existsSync(tokenFile), true);
  await kernel.close();
  assert.equal(existsSync(tokenFile), false);
});

test("agos authenticates on port 10080, which Fetch blocks", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = 10080;
  const kernel = await startLocalOwner({ devLocalOwner: true, dir, port });
  t.after(() => kernel.close());
  const cli = fileURLToPath(new URL("../../cli/src/agos.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "workspace", "list"], {
    env: { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: String(port) },
    timeout: 5000,
  });
  assert.deepEqual(JSON.parse(stdout), []);
});

test("requires both the origin and token, and refuses relayed or reused proofs before opening Cap'n Web", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startLocalOwner({ devLocalOwner: true, dir, port: 0 });
  t.after(() => server.close());
  assert.equal(server.address.address, "127.0.0.1");
  const { port } = server.address;
  const url = `ws://127.0.0.1:${port}/rpc`;
  const origin = `http://127.0.0.1:${port}`;
  const tokenFile = join(dir, "owner.token");
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const token = readFileSync(tokenFile, "utf8").trim();
  assert.match(token, /^[a-f0-9]{64}$/);
  const clientNonce = "1".repeat(64);
  const response = await fetch(`${origin}${LOCAL_CHALLENGE_PATH}`, {
    headers: { origin, [LOCAL_AUTH_NONCE]: clientNonce },
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 204);
  const serverNonce = response.headers.get(LOCAL_AUTH_SERVER_NONCE);
  assert(serverNonce);
  const challenge = { origin, clientNonce, serverNonce };
  assert.equal(response.headers.get(LOCAL_AUTH_PROOF), localOwnerProof(token, challenge, "server"));
  const auth = {
    [LOCAL_AUTH_NONCE]: clientNonce,
    [LOCAL_AUTH_SERVER_NONCE]: serverNonce,
    [LOCAL_AUTH_PROOF]: localOwnerProof(token, challenge, "client"),
  };

  function status(headers: Record<string, string>): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers, handshakeTimeout: 2000 });
      socket.on("error", reject);
      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      socket.on("open", () => {
        socket.close();
        resolve(101);
      });
    });
  }

  assert.equal(await status({ origin }), 401);
  assert.equal(await status({ ...auth, [LOCAL_AUTH_PROOF]: "0".repeat(64), origin }), 401);
  assert.equal(await status({ ...auth, origin: "https://example.invalid" }), 403);
  assert.equal(await status(auth), 403);
  const impostorOrigin = `http://127.0.0.1:${port === 65535 ? 65534 : 65535}`;
  const relayedProof = localOwnerProof(token, { ...challenge, origin: impostorOrigin }, "client");
  assert.equal(
    await status({ ...auth, origin, [LOCAL_AUTH_PROOF]: relayedProof }),
    401,
    "rewriting the Origin cannot make a proof for another port valid",
  );

  const socket = new WebSocket(url, { headers: { ...auth, origin }, handshakeTimeout: 2000 });
  socket.once("upgrade", (response) => {
    assert.equal(response.headers[LOCAL_AUTH_PROOF], localOwnerProof(token, challenge, "upgrade"));
  });
  const api = newWebSocketRpcSession<StoreApi>(socket as unknown as globalThis.WebSocket);
  try {
    const workspace = await api.createWorkspace("Taller");
    assert.deepEqual(
      Array.from(await api.listWorkspaces(), ({ id, name }) => ({ id, name })),
      [workspace],
    );
    await assert.rejects(async () => api.createWorkspace(""), /Nombre no válido/);
  } finally {
    socket.close();
  }
  assert.equal(await status({ ...auth, origin }), 401, "a captured client proof cannot be replayed");
});
