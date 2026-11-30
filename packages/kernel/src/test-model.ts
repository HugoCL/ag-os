import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

function surfaceFor(prompt: string | undefined) {
  if (prompt === "Organiza una mudanza en una lista de tareas") {
    return {
      version: 1,
      blocks: [
        { kind: "summary", title: "Plan de mudanza", text: "Empieza por lo que requiere una reserva." },
        {
          kind: "checklist",
          title: "Antes de la mudanza",
          items: ["Reserva el transporte", "Consigue cajas", "Etiqueta las cajas por habitación"],
        },
      ],
    };
  }
  if (prompt === "Muestra una vista no compatible") {
    return { version: 1, blocks: [{ kind: "iframe", title: "Contenido no admitido" }] };
  }
}

export async function startModelFixture({ first = 40, second = 40, delayed = 10_000 } = {}) {
  const calls: {
    model: string;
    messages: { role: string; content: string }[];
    stream: boolean;
    tools?: { function: { name: string } }[];
  }[] = [];
  let disconnected = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    const prompt = body.messages.at(-1)?.content;
    const slow = prompt === "Respuesta lenta";
    const guided = body.messages[0]?.content.includes("<indicaciones_de_tarea>");
    const surface = surfaceFor(prompt);
    const spec =
      prompt === "Crea una app de lista para la mudanza" &&
      body.tools?.some((tool: { function: { name: string } }) => tool.function.name === "proposeApp")
        ? {
            version: 1,
            kind: "checklist",
            title: "Lista de mudanza",
            items: ["Reserva el transporte", "Consigue cajas"],
          }
        : undefined;
    const payload = spec ?? surface;
    const sourceCall = body.tools?.some(
      (entry: { function: { name: string } }) => entry.function.name === "readApprovedSources",
    );
    const sourceResult = body.messages.at(-1)?.role === "tool" && body.messages.at(-1)?.tool_call_id === "call_sources";
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.flushHeaders();
    function emit(delta: object, finish_reason: "stop" | "tool_calls" | null = null) {
      response.write(
        `data: ${JSON.stringify({ id: "fixture", model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    }
    let next: NodeJS.Timeout;
    const firstChunk = setTimeout(() => {
      if (sourceCall) {
        emit({
          tool_calls: [
            {
              index: 0,
              id: "call_sources",
              type: "function",
              function: { name: "readApprovedSources", arguments: "{}" },
            },
          ],
        });
      } else if (sourceResult) {
        emit({
          content:
            prompt.includes("18 cajas") && prompt.includes("25 cajas")
              ? "Hay 43 cajas en total: 18 en el norte y 25 en el sur."
              : "No puedo calcular el total porque falta una fuente.",
        });
      } else if (payload) {
        emit({ content: "Aquí tienes la propuesta." });
        emit({
          tool_calls: [
            {
              index: 0,
              id: spec ? "call_app" : "call_surface",
              type: "function",
              function: { name: spec ? "proposeApp" : "displayUi", arguments: "" },
            },
          ],
        });
      } else {
        emit({ content: "Hola desde " });
      }
      next = setTimeout(
        () => {
          if (sourceCall) {
            emit({}, "tool_calls");
          } else if (sourceResult) {
            emit({}, "stop");
          } else if (payload) {
            emit({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(payload) } }] });
            emit({}, "tool_calls");
          } else {
            emit({ content: guided ? "el modelo local, con las indicaciones del agente." : "el modelo local." });
            emit({}, "stop");
          }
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
