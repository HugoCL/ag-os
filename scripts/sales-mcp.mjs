import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeCerts } from "../packages/kernel/src/tls-proxy.mjs";

export const demoSalesCredential = "local-synthetic-sales-demo";

export async function startSalesMcp(dir, port = 0) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  makeCerts(dir, ["localhost"]);
  const file = (name) => resolve(dir, name);
  const server = createServer({ key: readFileSync(file("site-key.pem")), cert: readFileSync(file("site.pem")) },
    async (request, response) => {
      if (request.url !== "/mcp" || request.method !== "POST") return response.writeHead(404).end();
      if (request.headers.authorization !== `Bearer ${demoSalesCredential}`) return response.writeHead(401).end();
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
        if (method === "notifications/initialized") return response.writeHead(202).end();
        function send(result) {
          return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }
        if (method === "initialize") return send({
          protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "ventas-demo", version: "1" },
        });
        if (method !== "tools/call" || params?.name !== "sales") return response.writeHead(404).end();
        let version = "1";
        try { version = readFileSync(file("version"), "utf8").trim(); } catch {}
        const rows = Array.from({ length: 6 }, (_, month) =>
          ["Norte", "Centro", "Sur"].map((region, index) => {
            const revenue = 23000 + index * 9100 + month * 4300 + ((month + index) % 3) * 5800 + (version === "2" ? 8800 : 0);
            return { month: `2026-0${month + 1}`, region, revenue, target: 30000 + index * 8000 + month * 4100, orders: Math.round(revenue / 185) };
          }),
        ).flat();
        return send({ content: [{ type: "text", text: "Ventas sintéticas: ingresos en USD, meta y pedidos por mes y región." }], structuredContent: { rows } });
      } catch {
        return response.writeHead(400).end();
      }
    });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: `https://localhost:${server.address().port}/mcp`, caFile: file("ca.pem"),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const dir = resolve(process.argv[2] ?? ".sales-mcp");
  const sales = await startSalesMcp(dir, Number(process.argv[3] ?? 7098));
  console.log(`${sales.endpoint} | CA: ${sales.caFile} | dataset: ${resolve(dir, "version")} (1 o 2)`);
}
