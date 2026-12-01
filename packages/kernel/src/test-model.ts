import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const surfaceOnlyPrompt = "Organiza una mudanza solo con tarjetas";
export const draftWithInvalidSurfacePrompt = "Crea una app de lista para la mudanza con una vista no compatible";
export const draftOnlyWithInvalidSurfacePrompt = "Propón una app de mudanza sin texto y con una vista no compatible";
export const invalidSurfaceOnlyPrompt = "Muestra solo una vista no compatible";

const draftsWithInvalidSurface = [draftWithInvalidSurfacePrompt, draftOnlyWithInvalidSurfacePrompt];

function surfaceFor(prompt: string | undefined) {
  if (prompt === "Organiza una mudanza en una lista de tareas" || prompt === surfaceOnlyPrompt) {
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
  if (
    prompt === "Muestra una vista no compatible" ||
    (prompt !== undefined && draftsWithInvalidSurface.includes(prompt)) ||
    prompt === invalidSurfaceOnlyPrompt
  ) {
    return { version: 1, blocks: [{ kind: "iframe", title: "Contenido no admitido" }] };
  }
}

/** A reply in Markdown for the Shell's renderer. The first chunk ends inside an open code fence. */
const markdownPrompt = "Muestra una tabla y un bloque de código";
const markdownReply = [
  [
    "### Plan de la semana",
    "",
    "Revisé la lista y propongo **tres cambios**, según la [política de mudanzas](https://docs.example.com/mudanzas):",
    "",
    "1. Mover *Pedir cajas* al lunes.",
    "2. Unir las dos tareas del banco.",
    "",
    "| Tarea | Día | Estado |",
    "|---|---|---|",
    "| Pedir cajas | Lunes | Pendiente |",
    "| Avisar al edificio | Martes | Hecha |",
    "",
    "> El kernel guarda cada cambio en el registro de auditoría.",
    "",
    '<script>alert("no")</script> queda como texto, igual que [este enlace](javascript:alert(1)).',
    "",
    "```ts",
    'await env.LISTA.put("cajas", { done: false, nota: "Una línea larga que no cabe en un teléfono y se desplaza de lado" });',
    "",
  ].join("\n"),
  ["const tareas = await env.LISTA.list();", "```", "", "Usa `env.LISTA` para leer la lista."].join("\n"),
];

/** The request that the fixture answers with a `proposeFlow` call when the tool is offered. */
export const flowPrompt = "Crea un flujo que añada una tarea a mi lista";
/** The same, but the step adds the `titulo` of the run input, so the flow needs input to run. */
export const inputFlowPrompt = "Crea un flujo que añada a mi lista el título que le dé";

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
    const slow = prompt === "Respuesta lenta" || prompt === markdownPrompt;
    const guided = body.messages[0]?.content.includes("<indicaciones_de_tarea>");
    const surface = surfaceFor(prompt);
    const spec =
      (prompt === "Crea una app de lista para la mudanza" || draftsWithInvalidSurface.includes(prompt)) &&
      body.tools?.some((tool: { function: { name: string } }) => tool.function.name === "proposeApp")
        ? {
            version: 1,
            kind: "checklist",
            title: "Lista de mudanza",
            items: ["Reserva el transporte", "Consigue cajas"],
          }
        : undefined;
    // A flow proposal names the first App that the prompt lists, so it belongs to the chat's workspace.
    const flowAppId = /"id":"([^"]+)"/.exec(body.messages[0]?.content ?? "")?.[1];
    const flow =
      (prompt === flowPrompt || prompt === inputFlowPrompt) &&
      flowAppId &&
      body.tools?.some((tool: { function: { name: string } }) => tool.function.name === "proposeFlow")
        ? {
            version: 1,
            nodes: [
              { id: "inicio", kind: "trigger.manual" },
              {
                id: "agregar",
                kind: "app.invoke",
                appId: flowAppId,
                method: "add",
                arguments: [
                  prompt === inputFlowPrompt
                    ? { source: "input", pointer: "/titulo" }
                    : { constant: "Revisar el correo" },
                ],
              },
            ],
            edges: [{ from: "inicio", to: "agregar" }],
          }
        : undefined;
    const offered = (name: string) =>
      body.tools?.some((entry: { function: { name: string } }) => entry.function.name === name);
    const sales = offered("proposeSourcedApp")
      ? {
          version: 2,
          title: "Panel de ventas",
          sections: [
            {
              columns: [
                { blocks: [{ kind: "stat", binding: "sales", title: "Ingresos", metric: "revenue" }] },
                { blocks: [{ kind: "stat", binding: "sales", title: "Pedidos", metric: "orders" }] },
                { blocks: [{ kind: "stat", binding: "sales", title: "Cumplimiento", metric: "attainment" }] },
              ],
            },
            {
              columns: [
                {
                  blocks: [
                    { kind: "chart", binding: "sales", title: "Ingresos mensuales", metric: "revenue", style: "bar" },
                    {
                      kind: "table",
                      binding: "sales",
                      title: "Detalle regional",
                      columns: ["month", "region", "revenue", "target", "orders"],
                    },
                  ],
                },
              ],
            },
          ],
        }
      : undefined;
    const tracker =
      offered("proposeApp") &&
      (prompt === "Crea una app de incidencias" ||
        prompt === "Crea una app de incidencias con campos" ||
        prompt === "Crea un tablero de triaje con campos")
        ? {
            version: 2,
            title: "Seguimiento de incidencias",
            sections: [
              {
                columns: [
                  {
                    blocks: [
                      { kind: "table", binding: "state", title: "Incidencias registradas", collection: "incidents" },
                      ...(prompt.startsWith("Crea un tablero")
                        ? [
                            { kind: "detail", binding: "state", title: "Detalle", collection: "incidents" },
                            {
                              kind: "board",
                              binding: "state",
                              title: "Triaje",
                              collection: "incidents",
                              statusField: "Estado",
                            },
                          ]
                        : []),
                    ],
                  },
                  {
                    blocks: [
                      {
                        kind: "form",
                        binding: "state",
                        title: "Registrar una incidencia",
                        collection: "incidents",
                        ...(prompt.endsWith("con campos")
                          ? {
                              fields: [
                                { kind: "text", label: "Incidencia" },
                                { kind: "text", label: "Servicio" },
                                { kind: "select", label: "Impacto", options: ["Alto", "Bajo"] },
                                ...(prompt.startsWith("Crea un tablero")
                                  ? [{ kind: "select", label: "Estado", options: ["Nuevo", "Resuelto"] }]
                                  : []),
                              ],
                            }
                          : { label: "Descripción" }),
                      },
                    ],
                  },
                ],
              },
            ],
          }
        : undefined;
    const toolName = sales ? "proposeSourcedApp" : spec || tracker ? "proposeApp" : flow ? "proposeFlow" : "displayUi";
    const payload = sales ?? tracker ?? spec ?? flow ?? surface;
    const toolCalls = payload
      ? [
          ...(spec && surface ? [{ id: "call_surface", name: "displayUi", payload: surface }] : []),
          { id: sales || tracker || spec ? "call_app" : flow ? "call_flow" : "call_surface", name: toolName, payload },
        ]
      : [];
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
      } else if (sourceResult && !sales) {
        emit({
          content:
            prompt.includes("18 cajas") && prompt.includes("25 cajas")
              ? "Hay 43 cajas en total: 18 en el norte y 25 en el sur."
              : "No puedo calcular el total porque falta una fuente.",
        });
      } else if (toolCalls.length) {
        if (
          prompt !== surfaceOnlyPrompt &&
          prompt !== invalidSurfaceOnlyPrompt &&
          prompt !== draftOnlyWithInvalidSurfacePrompt
        ) {
          emit({ content: "Aquí tienes la propuesta." });
        }
        emit({
          tool_calls: toolCalls.map(({ id, name }, index) => ({
            index,
            id,
            type: "function",
            function: { name, arguments: "" },
          })),
        });
      } else if (prompt === markdownPrompt) {
        emit({ content: markdownReply[0] });
      } else {
        emit({ content: "Hola desde " });
      }
      next = setTimeout(
        () => {
          if (sourceCall) {
            emit({}, "tool_calls");
          } else if (sourceResult && !sales) {
            emit({}, "stop");
          } else if (toolCalls.length) {
            emit({
              tool_calls: toolCalls.map(({ payload }, index) => ({
                index,
                function: { arguments: JSON.stringify(payload) },
              })),
            });
            emit({}, "tool_calls");
          } else if (prompt === markdownPrompt) {
            emit({ content: markdownReply[1] });
            emit({}, "stop");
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
