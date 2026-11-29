import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createReply, modelConfig, replayReply } from "./reply.ts";

function configure(endpoint: string) {
  return modelConfig({ AGOS_MODEL_ENDPOINT: endpoint, AGOS_MODEL_NAME: "test-model" });
}

test("model tools are opt-in and only recognized tools can be enabled", () => {
  const env = { AGOS_MODEL_ENDPOINT: "https://models.example.test/v1", AGOS_MODEL_NAME: "test-model" };
  assert.equal(modelConfig(env)?.appDraft, false);
  assert.equal(modelConfig({ ...env, AGOS_MODEL_TOOLS: "display-ui" })?.appDraft, false);
  const both = modelConfig({ ...env, AGOS_MODEL_TOOLS: "display-ui, app-draft" });
  assert.equal(both?.displayUi, true);
  assert.equal(both?.appDraft, true);
  assert.throws(() => modelConfig({ ...env, AGOS_MODEL_TOOLS: "app-draft,other" }), /AGOS_MODEL_TOOLS/);
});

test("requires HTTPS for remote model endpoints and permits loopback HTTP", () => {
  for (const endpoint of [
    "https://models.example.test/v1",
    "http://localhost:8123/v1",
    "http://127.0.0.1:8123/v1",
    "http://127.255.0.42:8123/v1",
    "http://[::1]:8123/v1",
  ]) {
    assert.equal(configure(endpoint)?.endpoint, endpoint);
  }
  for (const endpoint of [
    "http://models.example.test/v1",
    "http://192.168.1.1/v1",
    "http://localhost.example.test/v1",
    "http://127.example.test/v1",
    "http://[::2]/v1",
  ]) {
    assert.throws(() => configure(endpoint), /requiere HTTPS o HTTP en loopback/);
  }
});

test("rejects model endpoint queries and fragments even when empty", () => {
  for (const delimiter of ["?", "#", "?key=value", "#section"]) {
    assert.throws(() => configure(`https://models.example.test/v1${delimiter}`), /consulta ni fragmento/);
  }
});
test("replayReply emits a UI message stream with the saved text without calling a model", async () => {
  const response = replayReply("Respuesta guardada.");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  const body = await response.text();
  assert.match(body, /"delta":"Respuesta guardada\."/);
  assert.match(body, /data: \[DONE\]/);
});

test("streams plain text from a model that rejects tool parameters when tools are not configured", async (t) => {
  let body = "";
  const server = createServer(async (request, response) => {
    for await (const chunk of request) body += chunk;
    if (Object.hasOwn(JSON.parse(body), "tools")) return response.writeHead(400).end();
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      'data: {"choices":[{"index":0,"delta":{"content":"Hola"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = configure(`http://127.0.0.1:${address.port}/v1`);
  assert.ok(config);
  const { response } = createReply(config)([{ role: "user", content: "Hola" }], AbortSignal.timeout(5000));
  const events = await response.text();
  assert.equal(Object.hasOwn(JSON.parse(body), "tools"), false);
  assert.deepEqual(JSON.parse(body).messages[0], { role: "system", content: "Responde en español." });
  assert.match(events, /"type":"text-delta".*"delta":"Hola"/);
});
