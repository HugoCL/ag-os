import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppId, JsonValue } from "@ag-os/protocol";
import { sha256 } from "@ag-os/protocol";
import type { AppAccess, AppGrant, Publication } from "./app-access.ts";

const HANDOFF_TTL_MS = 60_000;
const LOGIN_TTL = 300;
const MAX_BODY = 4096;

export type AppGatewayConfig = {
  routes: ReadonlyMap<string, AppId>;
  port: number;
  sessionTtl: number;
};

/** Reads `AGOS_APP_ROUTES` (`https://notes.apps.example=<appId>,...`). No routes means no App Gateway listener. */
export function appGatewayConfig(env: NodeJS.ProcessEnv = process.env): AppGatewayConfig | undefined {
  if (!env.AGOS_APP_ROUTES) return undefined;
  const routes = new Map<string, AppId>();
  for (const entry of env.AGOS_APP_ROUTES.split(",")) {
    const [origin = "", appId = "", extra] = entry.trim().split("=");
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("AGOS_APP_ROUTES requiere origen=app.");
    }
    const loopback = env.AGOS_DEV_OIDC_HTTP === "1" && url.protocol === "http:" && url.hostname === "127.0.0.1";
    if (
      extra !== undefined ||
      !appId ||
      url.origin !== origin ||
      (url.protocol !== "https:" && !loopback) ||
      routes.has(url.origin)
    ) {
      throw new Error("AGOS_APP_ROUTES requiere un origen HTTPS exacto y único por app.");
    }
    routes.set(url.origin, appId as AppId);
  }
  const port = Number(env.AGOS_APP_GATEWAY_PORT ?? 7071);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("AGOS_APP_GATEWAY_PORT no es válido.");
  const sessionTtl = Number(env.AGOS_APP_SESSION_TTL_SECONDS ?? 3600);
  if (!Number.isInteger(sessionTtl) || sessionTtl < 1 || sessionTtl > 43_200) {
    throw new Error("AGOS_APP_SESSION_TTL_SECONDS debe estar entre un segundo y doce horas.");
  }
  return { routes, port, sessionTtl };
}

/** The approved App operations. The trusted renderer calls only these; anything else is a 404 before the runtime. */
const OPERATIONS: Record<string, { method: "GET" | "POST"; args: (body: unknown) => JsonValue[] | undefined }> = {
  "/.agos/api/list": { method: "GET", args: () => [] },
  "/.agos/api/add": {
    method: "POST",
    args: (body) => {
      const text = (body as { text?: unknown } | null)?.text;
      return typeof text === "string" && text.trim() && text.length <= 500 && text.isWellFormed()
        ? [text.trim()]
        : undefined;
    },
  },
};

const RENDERER = `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>App</title>
<link rel="stylesheet" href="/.agos/renderer.css"><script src="/.agos/renderer.js" defer></script></head>
<body><main>
<header><h1>Notas</h1><form method="post" action="/.agos/logout"><button>Salir</button></form></header>
<form id="add"><input name="text" maxlength="500" placeholder="Nueva nota" required autocomplete="off"><button>Agregar</button></form>
<p id="status" role="status"></p><ul id="notes"></ul>
</main></body></html>`;

const RENDERER_JS = `const list = document.getElementById("notes");
const status = document.getElementById("status");
const show = (notes) => list.replaceChildren(...notes.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
const call = async (path, init) => {
  const response = await fetch(path, { credentials: "same-origin", ...init });
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? "Acceso denegado." : "La app no respondió.");
  return response.json();
};
call("/.agos/api/list").then(show, (error) => { status.textContent = error.message; });
document.getElementById("add").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    show(await call("/.agos/api/add", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: form.text.value }) }));
    form.reset();
    status.textContent = "Nota guardada.";
  } catch (error) { status.textContent = error.message; }
});`;

const RENDERER_CSS = `body{font-family:system-ui,sans-serif;margin:0;background:#f5f5f4;color:#1c1917}
main{max-width:36rem;margin:3rem auto;padding:1.5rem;background:#fff;border-radius:.75rem;box-shadow:0 1px 3px #0002}
header{display:flex;justify-content:space-between;align-items:center}form#add{display:flex;gap:.5rem}
input{flex:1;padding:.5rem;font:inherit}button{padding:.5rem .9rem;font:inherit;cursor:pointer}li{padding:.35rem 0}`;

const page = (title: string, text: string, link = "") =>
  `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${title}</title>` +
  `<link rel="stylesheet" href="/.agos/renderer.css"></head><body><main><h1>${title}</h1><p>${text}</p>${link}</main></body></html>`;

type Run = (grant: AppGrant, method: string, args: JsonValue[]) => Promise<JsonValue>;

/**
 * The App Gateway: the only way a browser reaches a published App. It resolves the exact origin, checks the App session
 * and current ownership on every request, and only then calls an approved operation. It never reads control credentials.
 */
export function createAppGateway(options: {
  access: AppAccess;
  config: AppGatewayConfig;
  controlOrigin: string;
  run: Run;
}) {
  const { access, config, controlOrigin, run } = options;
  const hosts = new Map([...config.routes.keys()].map((origin) => [new URL(origin).host, origin]));

  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("Cache-Control", "no-store");
    // `no-referrer` makes browsers send `Origin: null` on same-origin form posts, which the write check refuses.
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    const origin = hosts.get(request.headers.host?.toLowerCase() ?? "");
    const publication = origin ? access.route(origin) : undefined;
    if (!origin || !publication || !request.url?.startsWith("/") || request.url.startsWith("//")) {
      return response.writeHead(404).end();
    }
    const secure = origin.startsWith("https:");
    const sessionName = secure ? "__Host-agos_app" : "agos_app";
    const loginName = secure ? "__Host-agos_app_login" : "agos_app_login";
    const cookie = (name: string, value: string, ttl: number) =>
      `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${secure ? "; Secure" : ""}`;
    const url = new URL(request.url, origin);
    const refuse = (status: 401 | 403, reason: string, html = false) => {
      access.refused(publication, reason);
      if (!html) return response.writeHead(status).end();
      return response
        .writeHead(status, { "content-type": "text/html; charset=utf-8" })
        .end(page("Acceso denegado", "No tienes acceso a esta app."));
    };
    const writing = request.method !== "GET" && request.method !== "HEAD";
    if (writing && request.headers.origin !== origin) return refuse(403, "origin");

    if (request.method === "GET" && url.pathname === "/.agos/handoff") {
      const nonce = readCookie(request, loginName);
      const redeemed = nonce
        ? access.redeem(origin, url.searchParams.get("code") ?? "", sha256(nonce), config.sessionTtl * 1000)
        : "invalid";
      if (typeof redeemed === "string") return refuse(403, `handoff_${redeemed}`, true);
      return response
        .writeHead(303, {
          location: "/",
          "set-cookie": [cookie(loginName, "", 0), cookie(sessionName, redeemed.value, config.sessionTtl)],
        })
        .end();
    }

    if (request.method === "GET" && url.pathname === "/.agos/renderer.css") {
      return response.writeHead(200, { "content-type": "text/css; charset=utf-8" }).end(RENDERER_CSS);
    }

    const value = readCookie(request, sessionName);
    if (request.method === "POST" && url.pathname === "/.agos/logout") {
      if (value) access.endSession(origin, value);
      // A page, not a redirect: following `/` on to the control login would break the form's `form-action 'self'`.
      return response
        .writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": cookie(sessionName, "", 0) })
        .end(page("Sesión cerrada", "Cerraste tu sesión en esta app.", '<a href="/">Volver a entrar</a>'));
    }

    const grant = access.authorize(origin, value);
    if (grant === "not_owner") return refuse(403, "not_owner", request.method === "GET");
    if (grant === "invalid") {
      if (value) access.refused(publication, "session");
      if (request.method !== "GET" || url.pathname !== "/") return response.writeHead(401).end();
      return startLogin(publication, response, (nonce) => cookie(loginName, nonce, LOGIN_TTL));
    }

    if (request.method === "GET" && url.pathname === "/") {
      return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(RENDERER);
    }
    if (request.method === "GET" && url.pathname === "/.agos/renderer.js") {
      return response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(RENDERER_JS);
    }
    const operation = OPERATIONS[url.pathname];
    if (!operation || operation.method !== request.method) return response.writeHead(404).end();
    const args = operation.args(writing ? await readJson(request) : null);
    if (!args) return response.writeHead(400).end();
    const current = writing ? access.authorize(origin, value) : grant;
    if (current === "invalid") return response.writeHead(401).end();
    if (current === "not_owner") return response.writeHead(403).end();
    let result: JsonValue;
    try {
      result = await run(current, url.pathname.slice("/.agos/api/".length), args);
    } catch {
      return response.writeHead(502).end();
    }
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  }

  function startLogin(publication: Publication, response: ServerResponse, loginCookie: (nonce: string) => string) {
    const nonce = randomBytes(32).toString("base64url");
    const login = new URL("/auth/login", controlOrigin);
    login.searchParams.set("app", publication.origin);
    login.searchParams.set("binding", sha256(nonce));
    return response.writeHead(303, { location: login.href, "set-cookie": loginCookie(nonce) }).end();
  }

  return {
    handle,
    /** For the control login: whether an origin is published, and a single-use way back to it. */
    handoff: {
      known: (origin: string) => access.route(origin) !== undefined,
      issue(identity: Parameters<AppAccess["issueHandoff"]>[0], origin: string, binding: string) {
        const code = access.issueHandoff(identity, origin, binding, HANDOFF_TTL_MS);
        if (!code) return undefined;
        const back = new URL("/.agos/handoff", origin);
        back.searchParams.set("code", code);
        return back;
      },
    },
  };
}

function readCookie(request: IncomingMessage, name: string) {
  const matches = request.headers.cookie
    ?.split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`));
  if (matches?.length === 1) return matches[0]?.slice(name.length + 1) || undefined;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (!request.headers["content-type"]?.startsWith("application/json")) return undefined;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}
