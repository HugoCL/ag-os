import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Identity, OrgId } from "@ag-os/protocol";
import { API_TOKEN } from "@ag-os/protocol";
import { EncryptJWT, jwtDecrypt } from "jose";
import * as oidc from "openid-client";
import { sharedChatPath } from "./chat-shares.ts";
import type { IdentityStore } from "./identity-store.ts";

const CALLBACK = "/auth/callback";
const ATTEMPT_TTL = 600;
const ATTEMPT_HEADER = { alg: "dir", enc: "A256GCM", typ: "agos-oidc-attempt+jwt" };

type TokenAuthMethod = "client_secret_basic" | "client_secret_post";

function tokenAuthMethod(value: string | undefined): TokenAuthMethod | undefined {
  if (value === undefined || value === "client_secret_basic" || value === "client_secret_post") return value;
  throw new Error("AGOS_OIDC_TOKEN_AUTH_METHOD requiere client_secret_basic o client_secret_post.");
}

function configuredUrl(value: string, allowLoopbackHttp: boolean) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== "https:" && !(allowLoopbackHttp && url.protocol === "http:" && url.hostname === "127.0.0.1"))
  ) {
    throw new Error("Se requiere una URL HTTPS sin credenciales, consulta ni fragmento.");
  }
  return url;
}

export function identityConfig(env: NodeJS.ProcessEnv = process.env) {
  const required = (key: string) => {
    const value = env[key];
    if (!value) throw new Error(`Falta ${key}.`);
    return value;
  };
  const allowLoopbackHttp = env.AGOS_DEV_OIDC_HTTP === "1";
  const issuer = configuredUrl(required("AGOS_OIDC_ISSUER"), allowLoopbackHttp);
  const redirect = configuredUrl(required("AGOS_OIDC_REDIRECT_URI"), allowLoopbackHttp);
  if (redirect.pathname !== CALLBACK) throw new Error(`AGOS_OIDC_REDIRECT_URI debe terminar en ${CALLBACK}.`);
  const origins = new Set(
    required("AGOS_ALLOWED_ORIGINS")
      .split(",")
      .map((value) => {
        const url = configuredUrl(value.trim(), allowLoopbackHttp);
        if (url.pathname !== "/") throw new Error("AGOS_ALLOWED_ORIGINS requiere orígenes sin ruta.");
        return url.origin;
      }),
  );
  const sessionTtl = Number(env.AGOS_SESSION_TTL_SECONDS ?? 43_200);
  if (!Number.isInteger(sessionTtl) || sessionTtl < 1 || sessionTtl > 86_400) {
    throw new Error("AGOS_SESSION_TTL_SECONDS debe estar entre un segundo y un día.");
  }
  return {
    issuer,
    redirect,
    origins,
    sessionTtl,
    allowLoopbackHttp,
    clientId: required("AGOS_OIDC_CLIENT_ID"),
    clientSecret: required("AGOS_OIDC_CLIENT_SECRET"),
    tokenAuthMethod: tokenAuthMethod(env.AGOS_OIDC_TOKEN_AUTH_METHOD),
    admins: new Set(
      (env.AGOS_FIRST_ADMINS ?? "")
        .split(",")
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean),
    ),
  };
}

type Config = ReturnType<typeof identityConfig>;
export type Credential = { kind: "session" | "api_token"; value: string };

function readCookie(request: IncomingMessage, name: string) {
  const matches = request.headers.cookie
    ?.split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`));
  if (matches?.length === 1) return matches[0]?.slice(name.length + 1);
}

/** Lets the control login send a signed-in user back to a published App with a single-use code, never with the control session. */
export type AppHandoff = {
  known(origin: string): boolean;
  issue(identity: Identity, origin: string, binding: string): URL | undefined;
};
const BINDING = /^[0-9a-f]{64}$/;

export async function createOidc(
  config: Config,
  store: IdentityStore,
  org: OrgId,
  onLogout: (session: string) => void,
  handoff?: AppHandoff,
) {
  const secure = config.redirect.protocol === "https:";
  const sessionName = secure ? "__Host-agos_session" : "agos_session";
  const attemptName = secure ? "__Host-agos_oidc" : "agos_oidc";
  const cookie = (name: string, value: string, ttl: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${secure ? "; Secure" : ""}`;
  const clientAuth = {
    client_secret_basic: oidc.ClientSecretBasic(config.clientSecret),
    client_secret_post: oidc.ClientSecretPost(config.clientSecret),
  };
  const method = (metadata: oidc.ServerMetadata): TokenAuthMethod => {
    const supported = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    if (config.tokenAuthMethod && supported.includes(config.tokenAuthMethod)) return config.tokenAuthMethod;
    if (config.tokenAuthMethod === undefined) {
      if (supported.includes("client_secret_basic")) return "client_secret_basic";
      if (supported.includes("client_secret_post")) return "client_secret_post";
    }
    throw new Error("El proveedor OIDC no anuncia un método de autenticación de cliente compatible.");
  };
  const authenticateClient: oidc.ClientAuth = (metadata, ...args) => clientAuth[method(metadata)](metadata, ...args);
  const client = await oidc.discovery(config.issuer, config.clientId, undefined, authenticateClient, {
    execute: config.allowLoopbackHttp
      ? [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks]
      : [oidc.enableNonRepudiationChecks],
  });
  method(client.serverMetadata());
  // The test switch should not make a non-loopback endpoint eligible for plaintext.
  for (const endpoint of [
    client.serverMetadata().authorization_endpoint,
    client.serverMetadata().token_endpoint,
    client.serverMetadata().jwks_uri,
  ]) {
    if (!endpoint) throw new Error("El proveedor OIDC no anuncia los endpoints requeridos.");
    const url = new URL(endpoint);
    if (
      url.protocol !== "https:" &&
      !(config.allowLoopbackHttp && url.protocol === "http:" && url.hostname === "127.0.0.1")
    ) {
      throw new Error("El proveedor OIDC debe usar HTTPS.");
    }
  }

  const attemptKey = randomBytes(32);
  async function readAttempt(request: IncomingMessage) {
    const value = readCookie(request, attemptName);
    if (!value || value.length > 1024) return;
    try {
      const { payload } = await jwtDecrypt(value, attemptKey, {
        typ: ATTEMPT_HEADER.typ,
        keyManagementAlgorithms: [ATTEMPT_HEADER.alg],
        contentEncryptionAlgorithms: [ATTEMPT_HEADER.enc],
        requiredClaims: ["exp", "jti"],
      });
      const { jti, state, nonce, verifier, shell, sharedChat, app, binding } = payload;
      if (
        typeof jti === "string" &&
        typeof state === "string" &&
        typeof nonce === "string" &&
        typeof verifier === "string" &&
        (app === undefined || (typeof app === "string" && typeof binding === "string"))
      ) {
        return {
          id: jti,
          state,
          nonce,
          verifier,
          shell: shell === true,
          sharedChat: typeof sharedChat === "string" && sharedChatPath.test(sharedChat) ? sharedChat : undefined,
          back: app === undefined ? undefined : { app, binding: binding as string },
        };
      }
    } catch {
      return;
    }
  }
  const originAllowed = (request: IncomingMessage) => config.origins.has(request.headers.origin ?? "");
  const session = (request: IncomingMessage) => {
    const value = readCookie(request, sessionName);
    return value && API_TOKEN.test(value) ? value : undefined;
  };
  const issuer = client.serverMetadata().issuer;
  store.reconcileAdminSeeds(org, issuer, config.admins);
  const authenticate = ({ kind, value }: Credential) => store.authenticate(org, issuer, kind, value);
  const sessionActive = (value: string) => authenticate({ kind: "session", value }) !== undefined;
  function browserSession(request: IncomingMessage) {
    const value = session(request);
    return value && sessionActive(value) ? value : undefined;
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    if (!request.url?.startsWith("/") || request.url.startsWith("//")) return response.writeHead(404).end();
    const url = new URL(request.url, config.redirect);
    if (request.headers.origin !== undefined && !originAllowed(request)) return response.writeHead(403).end();

    if (request.method === "GET" && (url.pathname === "/auth/login" || url.pathname === "/auth/shell/login")) {
      const app = url.searchParams.get("app");
      const binding = url.searchParams.get("binding");
      if (app !== null || binding !== null) {
        if (!handoff || !app || !binding || !BINDING.test(binding) || !handoff.known(app)) {
          return response.writeHead(404).end();
        }
        const value = session(request);
        const user = value && authenticate({ kind: "session", value });
        const back = user && handoff.issue(user, app, binding);
        if (back) return response.writeHead(303, { location: back.href }).end();
      }
      const attempt = {
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        verifier: oidc.randomPKCECodeVerifier(),
        ...(app && binding ? { app, binding } : {}),
      };
      const destination = oidc.buildAuthorizationUrl(client, {
        redirect_uri: config.redirect.href,
        scope: "openid email",
        response_type: "code",
        state: attempt.state,
        nonce: attempt.nonce,
        code_challenge_method: "S256",
        code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier),
      });
      const shell = url.pathname === "/auth/shell/login";
      const destinationPath = url.searchParams.get("next");
      const sharedChat = shell && destinationPath && sharedChatPath.test(destinationPath) ? destinationPath : null;
      const browser = await new EncryptJWT({ ...attempt, shell, sharedChat })
        .setProtectedHeader(ATTEMPT_HEADER)
        .setJti(randomUUID())
        .setExpirationTime(`${ATTEMPT_TTL}s`)
        .encrypt(attemptKey);
      return response
        .writeHead(303, { location: destination.href, "set-cookie": cookie(attemptName, browser, ATTEMPT_TTL) })
        .end();
    }

    if (request.method === "GET" && url.pathname === CALLBACK) {
      const attempt = await readAttempt(request);
      if (!attempt) return response.writeHead(401).end("No se pudo iniciar sesión.");
      let claims: ReturnType<oidc.TokenEndpointResponseHelpers["claims"]>;
      try {
        const callback = new URL(config.redirect);
        callback.search = url.search;
        const tokens = await oidc.authorizationCodeGrant(client, callback, {
          pkceCodeVerifier: attempt.verifier,
          expectedState: attempt.state,
          expectedNonce: attempt.nonce,
        });
        claims = tokens.claims();
      } catch {
        store.refuse(org, issuer, undefined, attempt.id);
        return response.writeHead(401).end("No se pudo iniciar sesión.");
      }
      const email = claims?.email;
      if (
        claims?.email_verified !== true ||
        typeof email !== "string" ||
        !email ||
        email.length > 254 ||
        !email.isWellFormed() ||
        /\s|\p{Cc}/u.test(email)
      ) {
        store.refuse(org, issuer, claims?.sub, attempt.id);
        return response.writeHead(401).end("No se pudo iniciar sesión.");
      }
      const role = config.admins.has(email.toLowerCase()) ? "admin" : "member";
      const token = store.signIn(org, claims.iss, claims.sub, email, role, Date.now() + config.sessionTtl * 1000);
      const cookies = [cookie(attemptName, "", 0), cookie(sessionName, token, config.sessionTtl)];
      const user = attempt.back && authenticate({ kind: "session", value: token });
      const back = user && attempt.back && handoff?.issue(user, attempt.back.app, attempt.back.binding);
      if (back) {
        return response
          .writeHead(303, {
            location: back.href,
            "set-cookie": cookies,
          })
          .end();
      }
      if (attempt.shell) {
        return response.writeHead(303, { location: attempt.sharedChat ?? "/shell", "set-cookie": cookies }).end();
      }
      return response
        .writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "set-cookie": cookies,
        })
        .end("Sesión iniciada.");
    }

    if (request.method === "POST" && url.pathname === "/auth/logout") {
      const origin = request.headers.origin;
      if (!origin || !originAllowed(request)) return response.writeHead(403).end();
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Access-Control-Allow-Credentials", "true");
      response.setHeader("Vary", "Origin");
      const value = session(request);
      const user = value && authenticate({ kind: "session", value });
      if (!user) return response.writeHead(401).end();
      store.signOut(user, value);
      onLogout(value);
      return response.writeHead(204, { "set-cookie": cookie(sessionName, "", 0) }).end();
    }

    return response.writeHead(404).end();
  }

  function upgrade(request: IncomingMessage): Credential | 401 | 403 {
    const value = session(request);
    if (value) return originAllowed(request) ? { kind: "session", value } : 403;
    const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
    return token ? { kind: "api_token", value: token } : 401;
  }

  return { authenticate, browserSession, handle, issuer, originAllowed, sessionActive, upgrade };
}
