// Guest app bundle used by the conformance suite and perf bench to exercise hostile behavior.
const HOSTILE_SOURCE = `
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default class HostileApp {
  constructor(env) {
    this.env = env;
  }

  ping() {
    return "pong";
  }

  async putNote(key, value) {
    await this.env.NOTES.put(key, value);
    return true;
  }

  async getNote(key) {
    return (await this.env.NOTES.get(key)) ?? null;
  }

  oversizedFrame(bytes) {
    const frame = JSON.stringify({
      type: "call",
      id: 999999,
      binding: "NOTES",
      method: "get",
      args: ["x".repeat(bytes)],
    });
    process.stdout.write(frame + "\\n");
    return true;
  }

  nonJsonFrame() {
    process.stdout.write("this is not json\\n");
    return true;
  }

  unknownShapeFrame() {
    process.stdout.write('{"type":"bogus","extra":1}\\n');
    return true;
  }

  endlessStdout(chunks, chunkSize) {
    const buf = "a".repeat(chunkSize);
    for (let i = 0; i < chunks; i++) process.stdout.write(buf);
    return true;
  }

  async stderrWrite(bytes) {
    const chunk = Buffer.alloc(65536, 0x65);
    let left = bytes;
    while (left > 0) {
      const slice = left >= chunk.byteLength ? chunk : chunk.subarray(0, left);
      if (!process.stderr.write(slice)) {
        await new Promise((resolve) => process.stderr.once("drain", resolve));
      }
      left -= slice.byteLength;
    }
    return bytes;
  }

  busyLoop(ms) {
    setTimeout(() => {
      const end = Date.now() + ms;
      while (Date.now() < end) {}
    }, 10);
    return true;
  }

  busyLoopSync(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
    return true;
  }

  async memoryBalloon(mb) {
    const held = [];
    const stepBytes = 8 * 1024 * 1024;
    let allocated = 0;
    while (mb === 0 || allocated < mb) {
      held.push(new Uint8Array(stepBytes).fill(1));
      allocated += 8;
      await sleep(1);
    }
    return allocated;
  }

  async forkBomb(count) {
    const { spawn } = await import("node:child_process");
    const children = [];
    let spawned = 0;
    let failed = 0;
    let errorCode = null;
    try {
      for (let i = 0; i < count; i++) {
        try {
          const child = spawn("sleep", ["30"], { stdio: "ignore" });
          await new Promise((resolve, reject) => {
            child.once("spawn", resolve);
            child.once("error", reject);
          });
          children.push(child);
          spawned += 1;
        } catch (error) {
          failed += 1;
          errorCode ??= error?.code ?? String(error);
          break;
        }
      }
    } finally {
      for (const child of children) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }
    return { spawned, failed, errorCode };
  }

  async concurrentCalls(count) {
    const settled = await Promise.allSettled(
      Array.from({ length: count }, () => this.env.NOTES.get("k")),
    );
    let ok = 0;
    const errors = [];
    for (const item of settled) {
      if (item.status === "fulfilled") ok += 1;
      else errors.push(item.reason?.code ?? item.reason?.message ?? "error");
    }
    return { ok, errors };
  }

  async callFlood(count) {
    let ok = 0;
    let rateLimited = 0;
    const otherErrors = [];
    const batch = 8;
    for (let sent = 0; sent < count; sent += batch) {
      const size = Math.min(batch, count - sent);
      const settled = await Promise.allSettled(
        Array.from({ length: size }, () => this.env.NOTES.get("k")),
      );
      for (const item of settled) {
        if (item.status === "fulfilled") ok += 1;
        else if (item.reason?.code === "rate_limited") rateLimited += 1;
        else otherErrors.push(item.reason?.code ?? "error");
      }
    }
    return { ok, rateLimited, otherErrors };
  }

  startCallFlood(durationMs) {
    const end = Date.now() + durationMs;
    const pump = async () => {
      while (Date.now() < end) {
        await Promise.allSettled(Array.from({ length: 8 }, () => this.env.NOTES.get("k")));
      }
    };
    void pump();
    return true;
  }

  hang() {
    return new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}
`;

export const hostileApp = [{ path: "hostile.js", bytes: new TextEncoder().encode(HOSTILE_SOURCE) }];
