import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppId, JsonValue } from "@ag-os/protocol";
import { sha256 } from "@ag-os/protocol";
import type { AppAccess, AppGrant, LinkAttempt, Publication } from "./app-access.ts";
import { appProviderConfig } from "./app-providers.ts";
import type { ChangeSet } from "./change-sets.ts";
import { AccessDeniedError, AppBusyError, RefusedError, type RunOptions } from "./kernel.ts";
import {
  LIVE_VIEW_ID,
  type LiveBinding,
  type LiveHub,
  type LiveRender,
  STREAM_ID,
  serveLiveStream,
} from "./live-hub.ts";
import { ATTEMPT_TTL, finishOidc, oidcAttempts, oidcClient, readCookie, startOidc } from "./oidc.ts";
import type { AccessDecision } from "./store.ts";

/** A content-hashed module URL may be cached for a year. The names served today are not hashed. */
const HASHED_MODULE = /\.[0-9a-f]{8,}\.js$/;

/** How a browser may cache a trusted bootstrap module. The bytes contain no App data. */
export function bootstrapCacheControl(pathname: string): string {
  return HASHED_MODULE.test(pathname) ? "public, max-age=31536000, immutable" : "no-cache";
}

const HANDOFF_TTL_MS = 60_000;
const LOGIN_TTL = 300;
const MAX_BODY = 4096;
const CALLBACK = "/.agos/oidc/callback";
const LIVE_PATH = "/.agos/live";
/** The live client of a tab on an App origin, which the trusted renderer and the checklist page import. */
const LIVE_JS = readFileSync(new URL("./gateway-live.js", import.meta.url), "utf8");

export type AppGatewayConfig = {
  routes: ReadonlyMap<string, AppId>;
  port: number;
  sessionTtl: number;
  providers?: ReturnType<typeof appProviderConfig>;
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
      routes.has(url.origin) ||
      [...routes.values()].includes(appId as AppId)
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
  return { routes, port, sessionTtl, providers: appProviderConfig(env, routes) };
}

/** The approved App operations. The trusted renderer calls only these; anything else is a 404 before the runtime. */
const OPERATIONS: Record<
  string,
  { method: "GET" | "POST"; readOnly?: true; args: (body: unknown) => JsonValue[] | undefined }
> = {
  "/.agos/api/list": { method: "GET", readOnly: true, args: () => [] },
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
<html lang="es" data-renderer="notes">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>App</title>
<link rel="stylesheet" href="/.agos/renderer.css"><script type="module" src="/.agos/renderer.js"></script></head>
<body><main>
<header><h1 tabindex="-1">Notas</h1><form method="post" action="/.agos/logout"><button>Salir</button></form></header>
<form id="add"><input name="text" maxlength="500" placeholder="Nueva nota" aria-label="Nueva nota" required autocomplete="off"><button>Agregar</button></form>
<p id="status" role="status"></p><p id="changes" class="sr" role="status"></p><ul id="notes"></ul>
</main></body></html>`;

/**
 * Both renderers, in one module the Gateway serves on every host. The access-checked HTML sets `data-renderer` to
 * `notes` or `checklist`. One view reloads through that route on `stale`, one load at a time, and closes with
 * "Ya no tienes acceso a esta app." when the person loses the App. The live client is `gateway-live.js`.
 */
const APP_JS = `import { liveViews, lostAccess, serialLoads } from "/.agos/live.js";
const checklist = document.documentElement?.dataset.renderer === "checklist";
const path = checklist ? "/.agos/api/view" : "/.agos/api/list";
const heading = document.querySelector("h1");
const list = document.getElementById("notes");
const status = document.getElementById("status");
const form = document.getElementById("add");
const failure = async (response) =>
  (response.status === 503 && (await response.json().catch(() => null))?.error) || "La app no respondió.";
let lost = false;
let failed = false;
let watch;
const showNotes = (notes) =>
  list.replaceChildren(...notes.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
const showChecklist = (view) => {
  heading.textContent = view.title;
  list.replaceChildren(...view.items.map(({ text, done }, index) => {
    const item = document.createElement("li");
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = done;
    input.addEventListener("change", () => {
      input.disabled = true;
      act("toggle", { index, done: input.checked }).catch((error) => {
        input.checked = done;
        input.disabled = false;
        status.textContent = error.message;
      });
    });
    label.append(input, " " + text);
    item.append(label);
    return item;
  }));
  form.hidden = view.items.length >= 20;
};
const show = checklist ? showChecklist : showNotes;
if (checklist) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      await act("add", { text: form.text.value });
      form.reset();
      status.textContent = "";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
} else {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await act("add", { text: form.text.value });
      form.reset();
      status.textContent = "Nota guardada.";
    } catch (error) {
      status.textContent = error.message;
    }
  });
}
/** The view on screen, as its JSON. A reload that changes nothing leaves the page alone, focus included. */
let shown;
const changes = document.getElementById("changes");
/** Shows a view. A reload that changes what is on screen came from someone else, and assistive tech hears it once. */
const display = (view, reloaded) => {
  const text = JSON.stringify(view);
  if (text === shown) return;
  // The same text again would not be heard, so a second change alternates a trailing space.
  if (reloaded && shown !== undefined)
    changes.textContent = changes.textContent === "La lista cambió." ? "La lista cambió.\u00a0" : "La lista cambió.";
  shown = text;
  // A checkbox that had focus keeps it in the new list, by its place.
  const focused = [...list.querySelectorAll("input")].indexOf(document.activeElement);
  show(view);
  if (focused !== -1) list.querySelectorAll("input")[focused]?.focus();
};
function lose() {
  if (lost) return;
  lost = true;
  watch?.stop();
  // Focus inside the view would fall to the page when the view goes; it moves to the heading instead.
  const focused = document.querySelector("main").contains(document.activeElement);
  form.remove();
  list.remove();
  status.remove();
  changes.remove();
  const alert = Object.assign(document.createElement("p"), { textContent: "Ya no tienes acceso a esta app." });
  alert.setAttribute("role", "alert");
  heading.parentElement.after(alert);
  if (focused) heading.focus();
}
const loads = serialLoads(async () => {
  try {
    const live = watch?.live();
    const response = await fetch(live ? (checklist ? "/.agos/api/view?live=" : "/.agos/api/list?live=") + live : path);
    if (await lostAccess(response)) {
      lose();
      return true;
    }
    if (!response.ok) {
      status.textContent = await failure(response);
      failed = true;
      return false;
    }
    display(await response.json(), true);
    // A load that works replaces the error of an earlier one. The result of an action stays.
    if (failed) status.textContent = "";
    failed = false;
    return true;
  } catch {
    if (!lost) status.textContent = "La app no respondió.";
    failed = true;
    return false;
  }
}, () => !lost);
watch = liveViews.watch("app", { reload: loads.stale, lost: lose });
void loads.now();
/** Sends an action. Its answer shows at once, and the view route renders again so the live view reads what shows. */
const act = async (action, body) => {
  const response = await fetch("/.agos/api/" + action, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  }).catch(() => null);
  if (!response) throw new Error("La app no respondió.");
  if (!response.ok) {
    // The view route tells whether access remains. When it does not, the view closes and this error goes with it.
    if (await lostAccess(response)) void loads.now();
    throw new Error(await failure(response));
  }
  display(await response.json());
  void loads.now();
};`;

const RENDERER_CSS = `body{font-family:system-ui,sans-serif;margin:0;background:#f5f5f4;color:#1c1917}
main{max-width:36rem;margin:3rem auto;padding:1.5rem;background:#fff;border-radius:.75rem;box-shadow:0 1px 3px #0002}
header{display:flex;justify-content:space-between;align-items:center}form#add{display:flex;gap:.5rem}
form#add[hidden]{display:none}
input{flex:1;padding:.5rem;font:inherit}button{padding:.5rem .9rem;font:inherit;cursor:pointer}li{padding:.35rem 0}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}`;

const CHECKLIST = RENDERER.replace('data-renderer="notes"', 'data-renderer="checklist"')
  .replace(">Notas</h1>", ">Lista de tareas</h1>")
  .replace(
    '<input name="text" maxlength="500" placeholder="Nueva nota" aria-label="Nueva nota"',
    '<input name="text" maxlength="120" placeholder="Nueva tarea" aria-label="Nueva tarea"',
  );

const CHECKLIST_OPERATIONS = {
  "/.agos/api/view": { method: "GET", readOnly: true, args: () => [] },
  "/.agos/api/add": {
    method: "POST",
    args: (body: unknown) => {
      const text = (body as { text?: unknown } | null)?.text;
      return typeof text === "string" && text.trim() && text.trim().length <= 120 && text.isWellFormed()
        ? [text.trim()]
        : undefined;
    },
  },
  "/.agos/api/toggle": {
    method: "POST",
    args: (body: unknown) => {
      const { index, done } = (body ?? {}) as { index?: unknown; done?: unknown };
      return typeof index === "number" &&
        Number.isInteger(index) &&
        index >= 0 &&
        index < 20 &&
        typeof done === "boolean"
        ? [index, done]
        : undefined;
    },
  },
} satisfies Record<string, (typeof OPERATIONS)[string]>;

const page = (title: string, text: string, link = "") =>
  `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${title}</title>` +
  `<link rel="stylesheet" href="/.agos/renderer.css"></head><body><main><h1>${title}</h1><p>${text}</p>${link}</main></body></html>`;

type Run = (grant: AppGrant, method: string, args: JsonValue[], options: RunOptions) => Promise<JsonValue>;

/**
 * The App Gateway: the only way a browser reaches a published App. It resolves the exact origin, checks the App session
 * and current ownership on every request, and only then calls an approved operation. It never reads control credentials.
 */
export function createAppGateway(options: {
  access: AppAccess;
  config: AppGatewayConfig;
  controlOrigin: string;
  run: Run;
  /** The live views of the kernel. A tab on an App origin opens its stream here, as a Shell tab does on its own. */
  live: LiveHub;
}) {
  const { access, config, controlOrigin, run, live } = options;
  const hosts = new Map([...config.routes.keys()].map((origin) => [new URL(origin).host, origin]));
  const attempts = oidcAttempts();
  const findProvider = (publication: Publication, key: string) =>
    config.providers?.get(publication.appId)?.find((provider) => provider.key === key);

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
    if (!origin || !request.url?.startsWith("/") || request.url.startsWith("//")) {
      return response.writeHead(404).end();
    }
    const url = new URL(request.url, origin);
    // The renderer and the live client are static and hold no App data. Every configured host serves the same bytes,
    // with or without a publication, so a page whose App was unpublished after the HTML arrived can still say so.
    // The HTML, which was access-checked, selects the renderer. The URLs are not content-hashed.
    if (request.method === "GET" && (url.pathname === "/.agos/renderer.js" || url.pathname === "/.agos/live.js")) {
      response.setHeader("Cache-Control", bootstrapCacheControl(url.pathname));
      const script = url.pathname === "/.agos/live.js" ? LIVE_JS : APP_JS;
      return response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(script);
    }
    const publication = access.route(origin);
    if (!publication) return response.writeHead(404).end();
    const secure = origin.startsWith("https:");
    const sessionName = secure ? "__Host-agos_app" : "agos_app";
    const loginName = secure ? "__Host-agos_app_login" : "agos_app_login";
    const attemptName = secure ? "__Host-agos_app_oidc" : "agos_app_oidc";
    const cookie = (name: string, value: string, ttl: number) =>
      `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${secure ? "; Secure" : ""}`;
    const refuse = (status: 401 | 403, reason: string, html = false) => {
      access.refused(publication, reason);
      if (!html) return response.writeHead(status).end();
      return response
        .writeHead(status, { "content-type": "text/html; charset=utf-8" })
        .end(page("Acceso denegado", "No tienes acceso a esta app."));
    };
    const writing = request.method !== "GET" && request.method !== "HEAD";
    if (writing && request.headers.origin !== origin) return refuse(403, "origin");
    if (request.method === "GET" && url.pathname === LIVE_PATH) {
      // A browser sends no `Origin` on a same-origin GET, so a present one must be this App's. `Sec-Fetch-Site` too.
      const site = request.headers["sec-fetch-site"];
      if (
        (request.headers.origin !== undefined && request.headers.origin !== origin) ||
        (site !== undefined && site !== "same-origin")
      ) {
        return refuse(403, "origin");
      }
    }

    const beginProvider = async (key: string, version: number, link?: LinkAttempt) => {
      const provider = findProvider(publication, key);
      if (!provider) return refuse(403, "provider_unavailable", true);
      try {
        const client = await oidcClient(provider, true);
        const { attempt, destination } = await startOidc(client, new URL(CALLBACK, origin), "openid");
        const browser = await attempts.seal({
          ...attempt,
          publication: publication.id,
          provider: key,
          version,
          ...(link && { user: link.user, binding: link.binding }),
        });
        return response
          .writeHead(303, { location: destination.href, "set-cookie": cookie(attemptName, browser, ATTEMPT_TTL) })
          .end();
      } catch {
        return refuse(403, "provider_unavailable", true);
      }
    };

    if (request.method === "GET" && url.pathname === "/.agos/oidc/link") {
      const attempt = access.spendLink(publication, url.searchParams.get("code") ?? "");
      return attempt ? beginProvider(attempt.provider, attempt.version, attempt) : refuse(403, "link_attempt", true);
    }

    if (request.method === "GET" && url.pathname === CALLBACK) {
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Set-Cookie", cookie(attemptName, "", 0));
      const attempt = await attempts.read(readCookie(request, attemptName));
      if (
        !attempt ||
        attempt.payload.publication !== publication.id ||
        typeof attempt.payload.provider !== "string" ||
        typeof attempt.payload.version !== "number"
      )
        return refuse(403, "provider_attempt", true);
      const { provider: key, version, user, binding } = attempt.payload;
      const current = access.policy(publication);
      const provider = findProvider(publication, key);
      const link = typeof user === "string" && typeof binding === "string" && { user, binding, provider: key, version };
      if (!provider || current.version !== version || (!link && current.provider !== key))
        return refuse(403, "provider_policy", true);
      let claims: Awaited<ReturnType<typeof finishOidc>>;
      try {
        const client = await oidcClient(provider, true);
        claims = await finishOidc(client, new URL(CALLBACK, origin), url.search, attempt);
      } catch {
        return refuse(403, "provider_sign_in", true);
      }
      if (!claims || typeof claims.sub !== "string" || !claims.sub || typeof claims.iss !== "string")
        return refuse(403, "provider_sign_in", true);
      const verified = { sub: claims.sub, iss: claims.iss };
      if (link) {
        const proof = access.verifyLink(publication, link, verified);
        if (!proof) return refuse(403, "link_attempt", true);
        const back = new URL(`/shell/apps/${publication.appId}`, controlOrigin);
        back.hash = `link=${proof}`;
        return response.writeHead(303, { location: back.href }).end();
      }
      const signedIn = access.signIn(publication, { provider: key, version }, verified, config.sessionTtl * 1000);
      if (typeof signedIn === "string") return refuse(403, `provider_${signedIn}`, true);
      return response
        .writeHead(303, {
          location: "/",
          "set-cookie": [cookie(attemptName, "", 0), cookie(sessionName, signedIn.value, config.sessionTtl)],
        })
        .end();
    }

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
      if (value) {
        access.endSession(origin, value);
        live.end({ session: sha256(value) }, "signed_out");
      }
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
      const { provider, version } = access.policy(publication);
      if (provider !== null) return beginProvider(provider, version);
      return startLogin(publication, response, (nonce) => cookie(loginName, nonce, LOGIN_TTL));
    }

    // The session is valid here, so the cookie is there.
    const session = value as string;
    /** The decision of every request of this session, asked again during an invocation and before each push. */
    const decide = (): AccessDecision => {
      const now = access.authorize(origin, session);
      if (now === "invalid") return { status: "denied", code: "session", message: "La sesión ya no es válida." };
      if (now === "not_owner") return { status: "denied", code: "not_owner", message: "No tienes acceso a esta app." };
      return { status: "allowed", level: "owner" };
    };
    // A stream and its live views work only for this App session, on this App Gateway, at this App origin. Only a
    // live route and a load that names a live view need it.
    const binding = (): LiveBinding => ({
      session: sha256(session),
      surface: "gateway",
      origin,
      app: publication.appId,
    });
    if (url.pathname === LIVE_PATH || url.pathname.startsWith(`${LIVE_PATH}/`)) {
      return serveLive(request, response, url, grant, session, binding(), decide);
    }

    const checklist = access.isChecklist(publication);
    if (request.method === "GET" && url.pathname === "/") {
      return response
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(checklist ? CHECKLIST : RENDERER);
    }
    const operations: typeof OPERATIONS = checklist ? CHECKLIST_OPERATIONS : OPERATIONS;
    const operation = operations[url.pathname];
    if (!operation || operation.method !== request.method) return response.writeHead(404).end();
    const args = operation.args(writing ? await readJson(request) : null);
    if (!args) return response.writeHead(400).end();
    const current = writing ? access.authorize(origin, value) : grant;
    if (current === "invalid") return refuse(401, "session");
    if (current === "not_owner") return refuse(403, "not_owner");
    // `?live=<live view id>` names the live view that this load renders for. The hub takes the id only from this App
    // session at this origin, and the view then loads without refresh.
    const liveId = operation.readOnly ? url.searchParams.get("live") : null;
    const seen: { render?: LiveRender | undefined; reads?: ChangeSet | undefined } = {};
    let result: JsonValue;
    try {
      // Rendering is read-only for every actor, the owner included. Writes go only through the POST operations.
      result = await run(current, url.pathname.slice("/.agos/api/".length), args, {
        expireWhenIdle: checklist,
        readOnly: operation.readOnly === true,
        access: decide,
        ...(liveId !== null && LIVE_VIEW_ID.test(liveId)
          ? {
              onStart: () => {
                seen.render = live.beginRender(liveId, binding(), publication.org, publication.appId);
              },
              onReadSet: (reads: ChangeSet) => {
                seen.reads = reads;
              },
            }
          : {}),
      });
      const final = decide();
      if (final.status === "denied") throw new AccessDeniedError(final.code, final.message);
      // The read set of a render that the route answers replaces the one of its live view. Nothing else does.
      if (seen.render && seen.reads) seen.render.finish(seen.reads);
    } catch (caught) {
      // Ask the route again before any other answer, so the status never shows how a lapsed invocation ended.
      const lapsed = caught instanceof AccessDeniedError ? undefined : decide();
      const error = lapsed?.status === "denied" ? new AccessDeniedError(lapsed.code, lapsed.message) : caught;
      if (error instanceof AccessDeniedError) return refuse(error.code === "not_owner" ? 403 : 401, error.code);
      if (error instanceof AppBusyError) {
        return response
          .writeHead(503, { "content-type": "application/json" })
          .end(JSON.stringify({ code: "busy", error: error.message }));
      }
      if (error instanceof RefusedError) {
        return response
          .writeHead(403, { "content-type": "application/json" })
          .end(JSON.stringify({ code: error.code, error: error.message }));
      }
      return response.writeHead(502).end();
    } finally {
      // A render that did not finish keeps the read set of its live view.
      seen.render?.fail();
    }
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  }

  /**
   * The live routes of an App origin, for a session that `handle` let in:
   *
   *     GET    /.agos/live         the stream of the tab, as server-sent events (see `serveLiveStream`)
   *     POST   /.agos/live         { "stream": "<stream id>" } opens the live view of the App: 200 { "live": "<id>" }
   *     DELETE /.agos/live/<id>    closes it, as the tab does when it leaves: 204
   *
   * A stream id or a live view id that this App session did not open at this origin answers 404, whether it exists
   * or not. Over a limit the answer is 429 and the view still works without refresh.
   */
  async function serveLive(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    grant: AppGrant,
    session: string,
    binding: LiveBinding,
    decide: () => AccessDecision,
  ) {
    const { publication, identity } = grant;
    const json = (status: number, body: JsonValue) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname !== LIVE_PATH) {
      const closing = url.pathname.slice(LIVE_PATH.length + 1);
      if (request.method !== "DELETE" || !LIVE_VIEW_ID.test(closing)) return response.writeHead(404).end();
      return response.writeHead(live.closeView(closing, binding) ? 204 : 404).end();
    }
    if (request.method === "GET") {
      const refused = serveLiveStream(live, request, response, identity, binding, {
        sessionActive: () => access.authorize(publication.origin, session) !== "invalid",
        sessionExpires: access.sessionExpires(publication.origin, session),
      });
      if (refused === "closed") return response.writeHead(503).end();
      if (refused === "limit") return json(429, { code: "live_limit", error: "Hay demasiadas conexiones abiertas." });
      return;
    }
    if (request.method !== "POST") return response.writeHead(405).end();
    const body = (await readJson(request)) as { stream?: unknown } | null | undefined;
    const stream = body?.stream;
    if (typeof body !== "object" || !body || Object.keys(body).length !== 1 || typeof stream !== "string") {
      return response.writeHead(400).end();
    }
    if (!STREAM_ID.test(stream)) return response.writeHead(400).end();
    // The session may have ended while the body arrived.
    const decision = decide();
    if (decision.status === "denied") {
      access.refused(publication, decision.code);
      return response.writeHead(decision.code === "not_owner" ? 403 : 401).end();
    }
    const opened = live.openView(stream, identity, binding, publication.appId, decide);
    if (opened === "not_found") return json(404, { error: "Conexión no disponible." });
    if (opened === "limit") return json(429, { code: "live_limit", error: "Hay demasiadas vistas abiertas." });
    return json(200, { live: opened.id });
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
      known: (origin: string) => {
        const publication = access.route(origin);
        return publication !== undefined && access.policy(publication).provider === null;
      },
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
