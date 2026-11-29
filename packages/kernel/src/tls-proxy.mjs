import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";

/** A throwaway CA and one certificate for every host, so the browser and the scripts can trust the proxy. */
export function makeCerts(dir, hosts) {
  const ssl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  ssl(
    "req",
    "-x509",
    ...ec,
    "-keyout",
    "ca-key.pem",
    "-out",
    "ca.pem",
    "-days",
    "2",
    "-subj",
    "/CN=ag-os App Gateway test CA",
  );
  ssl("req", ...ec, "-keyout", "site-key.pem", "-out", "site.csr", "-subj", `/CN=${hosts[0]}`);
  writeFileSync(
    join(dir, "site.ext"),
    `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`,
  );
  ssl(
    "x509",
    "-req",
    "-in",
    "site.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca-key.pem",
    "-CAcreateserial",
    "-out",
    "site.pem",
    "-days",
    "2",
    "-extfile",
    "site.ext",
  );
  return readFileSync(join(dir, "ca.pem"));
}

/** Caddy as the only public ingress: exact hosts to loopback ports, nothing else. Same shape as deploy/app-gateway.Caddyfile. */
export function startProxy(dir, name, routes, port = 443) {
  const sites = Object.entries(routes)
    .map(
      ([host, upstream]) =>
        `https://${host}:${port} {\n\ttls /srv/site.pem /srv/site-key.pem\n\treverse_proxy 127.0.0.1:${upstream}\n}`,
    )
    .join("\n");
  writeFileSync(join(dir, "Caddyfile"), `{\n\tadmin off\n\tauto_https off\n}\n${sites}\n`);
  execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--name",
      name,
      "--network",
      "host",
      "-v",
      `${dir}:/srv:ro`,
      "caddy:2",
      "caddy",
      "run",
      "--config",
      "/srv/Caddyfile",
      "--adapter",
      "caddyfile",
    ],
    { stdio: "ignore" },
  );
  return () => execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
}

/** One HTTPS request through the proxy, trusting only the test CA. Resolves at the response headers for TTFB. */
export function send(ca, url, { method = "GET", headers = {}, body, agent } = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const call = request(url, { method, headers, ca, agent }, (response) => {
      const ttfb = performance.now() - started;
      let text = "";
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: text, ttfb }));
    });
    call.on("error", reject);
    call.end(body);
  });
}

export const cookieOf = (reply, name) =>
  (reply.headers["set-cookie"] ?? []).find((value) => value.startsWith(`${name}=`))?.split(";")[0] ?? "";

export async function waitFor(check, what) {
  for (let i = 0; i < 100; i++) {
    try {
      if (await check()) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
