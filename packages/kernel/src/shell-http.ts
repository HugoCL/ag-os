import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { createReply } from "@ag-os/agent";
import type { createOidc } from "./oidc.ts";

const assets = new URL("../../shell/dist/", import.meta.url);
const media = { js: "text/javascript", css: "text/css", svg: "image/svg+xml" };
const maxBytes = 16_384;
const maxPromptLength = 2_000;
const maxActive = 16;
const maxDuration = 60_000;

async function readPrompt(request: IncomingMessage) {
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return 415;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      request.resume();
      return 413;
    }
    chunks.push(chunk);
  }
  try {
    const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    if (typeof input === "object" && input && Object.keys(input).length === 1 && "prompt" in input) {
      const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
      if (prompt && prompt.length <= maxPromptLength && prompt.isWellFormed()) return prompt;
    }
  } catch {}
  return 400;
}

export function createShell(origin: string, reply: ReturnType<typeof createReply> | undefined) {
  const active = new Map<string, AbortController>();
  return {
    signOut(session: string) {
      active.get(session)?.abort();
    },
    close() {
      for (const turn of active.values()) turn.abort();
    },
    async handle(request: IncomingMessage, response: ServerResponse, oidc: Awaited<ReturnType<typeof createOidc>>) {
      const path = request.url;
      if (path !== "/shell" && !path?.startsWith("/shell/")) return oidc.handle(request, response);
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("X-Content-Type-Options", "nosniff");
      if (request.method === "GET") {
        if (path === "/shell/session") return response.writeHead(oidc.browserSession(request) ? 204 : 401).end();
        const asset = path.match(/^\/shell\/(assets\/[\w-]+\.(js|css|svg))$/);
        if (path !== "/shell" && !asset?.[1]) return response.writeHead(404).end();
        const file = await readFile(new URL(asset?.[1] ?? "index.html", assets)).catch(() => undefined);
        if (!file) return response.writeHead(503).end("La interfaz no está disponible.");
        const contentType = asset ? media[asset[2] as keyof typeof media] : "text/html";
        response.setHeader(
          "Content-Security-Policy",
          "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
        );
        return response.writeHead(200, { "Content-Type": `${contentType}; charset=utf-8` }).end(file);
      }
      if (request.method !== "POST" || path !== "/shell/chat") return response.writeHead(404).end();
      if (request.headers.origin !== origin || !oidc.originAllowed(request)) return response.writeHead(403).end();
      const session = oidc.browserSession(request);
      if (!session) return response.writeHead(401).end();
      if (!reply) return response.writeHead(503).end();
      if (active.has(session)) return response.writeHead(409).end();
      if (active.size >= maxActive) return response.writeHead(429).end();

      const turn = new AbortController();
      const abort = () => turn.abort();
      const disconnect = () => {
        if (!response.writableFinished) abort();
      };
      const destroy = () => response.destroy();
      const expiry = setInterval(() => {
        if (!oidc.sessionActive(session)) abort();
      }, 250).unref();
      const timeout = setTimeout(abort, maxDuration).unref();
      active.set(session, turn);
      response.once("close", disconnect);
      turn.signal.addEventListener("abort", destroy, { once: true });
      try {
        const prompt = await readPrompt(request);
        if (typeof prompt === "number") return response.writeHead(prompt).end();
        turn.signal.throwIfAborted();
        if (!oidc.sessionActive(session)) return response.writeHead(401).end();
        const stream = reply(prompt, turn.signal);
        for (const [name, value] of stream.headers) response.setHeader(name, value);
        if (!stream.body) return response.writeHead(502).end();
        response.flushHeaders();
        await pipeline(Readable.fromWeb(stream.body), response, { signal: turn.signal });
      } finally {
        clearInterval(expiry);
        clearTimeout(timeout);
        active.delete(session);
        response.off("close", disconnect);
        turn.signal.removeEventListener("abort", destroy);
      }
    },
  };
}
