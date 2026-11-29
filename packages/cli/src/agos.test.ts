import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";

test("refuses a shared state directory, a shared token, and a symlink token", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, "owner.token");
  writeFileSync(tokenFile, "a".repeat(64), { mode: 0o600 });
  const cli = fileURLToPath(new URL("./agos.ts", import.meta.url));
  async function refusesPrivateState() {
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, "workspace", "list"], {
        env: { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: "0" },
        timeout: 5000,
      }),
      /deben ser privados y pertenecer al usuario actual/,
    );
  }

  chmodSync(dir, 0o750);
  await refusesPrivateState();
  chmodSync(dir, 0o700);
  chmodSync(tokenFile, 0o644);
  await refusesPrivateState();
  rmSync(tokenFile);
  const target = join(dir, "target");
  writeFileSync(target, "a".repeat(64), { mode: 0o600 });
  symlinkSync(target, tokenFile);
  await refusesPrivateState();
});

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

test("tells an invalid AGOS_URL apart from a local file error, and never prints a host path", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("./agos.ts", import.meta.url));
  const stderrOf = async (env: Record<string, string>) => {
    const failure = await promisify(execFile)(process.execPath, [cli, "identity", "show"], {
      env: { ...process.env, ...env },
      timeout: 5000,
    }).then(
      () => assert.fail("expected the CLI to fail"),
      (error: { stderr: string }) => error,
    );
    return failure.stderr;
  };

  const missing = join(dir, "missing");
  const fileError = await stderrOf({ AGOS_STATE_DIR: missing });
  assert.match(fileError, /No se pudo leer un archivo local\./, "control: a real file error keeps the file message");
  assert.doesNotMatch(fileError, new RegExp(dir));

  const badUrl = await stderrOf({ AGOS_URL: "not-a-url", AGOS_API_TOKEN: "a".repeat(43) });
  assert.match(badUrl, /AGOS_URL/);
  assert.doesNotMatch(badUrl, /archivo local/);
});
