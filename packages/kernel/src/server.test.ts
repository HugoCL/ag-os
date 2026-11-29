import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StoreApi } from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { startLocalOwner } from "./server.ts";

test("does not start without the development flag", async () => {
  const dir = join(homedir(), "unused");
  await assert.rejects(startLocalOwner({ devLocalOwner: false, dir, port: 0 }), /--dev-local-owner/);
});

test("requires both the loopback origin and token before opening Cap'n Web", async (t) => {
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
  const authorization = `Bearer ${token}`;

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
  assert.equal(await status({ authorization: "Bearer invalid", origin }), 401);
  assert.equal(await status({ authorization, origin: "https://example.invalid" }), 403);
  assert.equal(await status({ authorization }), 403);

  const socket = new WebSocket(url, { headers: { authorization, origin }, handshakeTimeout: 2000 });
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
});
