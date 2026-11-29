import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function startModelFixture({ first = 40, second = 40, delayed = 10_000 } = {}) {
  const calls: { model: string; messages: { role: string; content: string }[]; stream: boolean }[] = [];
  let disconnected = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    const slow = body.messages.at(-1)?.content === "Respuesta lenta";
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.flushHeaders();
    function emit(delta: { content: string } | Record<string, never>, finish_reason: "stop" | null = null) {
      response.write(
        `data: ${JSON.stringify({ id: "fixture", model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    }
    let next: NodeJS.Timeout;
    const firstChunk = setTimeout(() => {
      emit({ content: "Hola desde " });
      next = setTimeout(
        () => {
          emit({ content: "el modelo local." });
          emit({}, "stop");
          response.end("data: [DONE]\n\n");
        },
        slow ? delayed : second,
      );
    }, first);
    response.once("close", () => {
      clearTimeout(firstChunk);
      clearTimeout(next);
      if (!response.writableFinished) disconnected++;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    calls,
    get disconnected() {
      return disconnected;
    },
    close() {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}
