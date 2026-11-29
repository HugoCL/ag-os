import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";

test("does not send the token or an RPC request to an unproven server", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = "a".repeat(64);
  writeFileSync(join(dir, "owner.token"), token, { mode: 0o600 });
  const fake = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => {
    for (const socket of fake.clients) socket.terminate();
    fake.close();
  });
  await once(fake, "listening");
  let receivedUpgrade = false;
  let receivedToken = false;
  let receivedRpc = false;
  fake.on("connection", (socket, request) => {
    receivedUpgrade = true;
    receivedToken = JSON.stringify(request.headers).includes(token);
    socket.on("message", () => {
      receivedRpc = true;
      socket.close();
    });
  });
  const address = fake.address();
  assert(address && typeof address !== "string");
  const cli = fileURLToPath(new URL("./agos.ts", import.meta.url));
  await assert.rejects(
    promisify(execFile)(process.execPath, [cli, "workspace", "create", "Taller"], {
      env: { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: String(address.port) },
      timeout: 5000,
    }),
    /No se pudo autenticar el kernel/,
  );
  assert.equal(receivedToken, false);
  assert.equal(receivedRpc, false);
  assert.equal(receivedUpgrade, false);
});
