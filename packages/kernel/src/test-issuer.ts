import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export const clientId = "agos-test";
export const clientSecret = "test-issuer-not-a-real-secret";
export const adminEmail = "admin@example.test";
export type BadClaim = "issuer" | "audience" | "expiration" | "signature" | "nonce" | "email";

export async function startIssuer(clientAuth: "client_secret_basic" | "client_secret_post" = "client_secret_basic") {
  const key = await generateKeyPair("RS256");
  const otherKey = await generateKeyPair("RS256");
  const jwk = await exportJWK(key.publicKey);
  const codes = new Map<string, URLSearchParams>();
  let fault: BadClaim | undefined;
  let defaultEmail = "member@example.test";
  let defaultSubject: string | undefined;
  let requests = 0;
  let issuer = "";
  const server = createServer(async (request, response) => {
    requests++;
    try {
      const url = new URL(request.url ?? "", issuer);
      const json = (payload: unknown) =>
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
      switch (url.pathname) {
        case "/.well-known/openid-configuration":
          return json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/keys`,
            id_token_signing_alg_values_supported: ["RS256"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: [clientAuth],
          });
        case "/keys":
          return json({ keys: [{ ...jwk, kid: "test", alg: "RS256" }] });
        case "/authorize": {
          const params = url.searchParams;
          assert.equal(params.get("client_id"), clientId);
          assert.equal(params.get("response_type"), "code");
          assert.equal(params.get("code_challenge_method"), "S256");
          assert.match(params.get("code_challenge") ?? "", /^[\w-]{43}$/);
          assert.ok(params.get("nonce"));
          assert.ok(params.get("state"));
          const code = randomUUID();
          codes.set(code, params);
          const callback = new URL(params.get("redirect_uri") ?? "");
          callback.searchParams.set("code", code);
          callback.searchParams.set("state", params.get("state") ?? "");
          return response.writeHead(303, { location: callback.href }).end();
        }
        case "/token": {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const body = new URLSearchParams(Buffer.concat(chunks).toString());
          const code = body.get("code") ?? "";
          const auth = codes.get(code);
          assert.ok(auth);
          codes.delete(code);
          assert.equal(body.get("grant_type"), "authorization_code");
          if (clientAuth === "client_secret_basic") {
            const header = request.headers.authorization ?? "";
            assert.match(header, /^Basic [A-Za-z0-9+/=]+$/);
            const credentials = Buffer.from(header.slice(6), "base64").toString().split(":").map(decodeURIComponent);
            assert.deepEqual(credentials, [clientId, clientSecret]);
            assert.equal(body.get("client_secret"), null);
          } else {
            assert.equal(request.headers.authorization, undefined);
            assert.equal(body.get("client_id"), clientId);
            assert.equal(body.get("client_secret"), clientSecret);
          }
          assert.equal(body.get("redirect_uri"), auth.get("redirect_uri"));
          const challenge = createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url");
          assert.equal(challenge, auth.get("code_challenge"));
          const email = auth.get("test_email") ?? defaultEmail;
          const token = await new SignJWT({
            email,
            email_verified: fault !== "email",
            nonce: fault === "nonce" ? "wrong" : auth.get("nonce"),
          })
            .setProtectedHeader({ alg: "RS256", kid: "test" })
            .setIssuer(fault === "issuer" ? "https://wrong.example.test" : issuer)
            .setAudience(fault === "audience" ? "wrong" : clientId)
            .setSubject(auth.get("test_subject") ?? defaultSubject ?? email)
            .setIssuedAt(fault === "expiration" ? Math.floor(Date.now() / 1000) - 7200 : undefined)
            .setExpirationTime(fault === "expiration" ? "-1h" : "5m")
            .sign(fault === "signature" ? otherKey.privateKey : key.privateKey);
          return json({ token_type: "Bearer", access_token: "unused", id_token: token });
        }
        default:
          return response.writeHead(404).end();
      }
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    requests: () => requests,
    fault: (value: BadClaim | undefined) => {
      fault = value;
    },
    /** Who a browser without `test_email` signs in as. */
    signInAs: (email: string, subject?: string) => {
      defaultEmail = email;
      defaultSubject = subject;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
