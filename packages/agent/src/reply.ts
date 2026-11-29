import { isIPv4 } from "node:net";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText, tool } from "ai";
import { uiSurfaceSchema } from "./ui-surface.ts";

const displayUi = tool({
  description: "Muestra un resumen o una lista de tareas de solo lectura cuando facilite la respuesta.",
  inputSchema: uiSurfaceSchema,
  execute: async (surface) => surface,
});

export function modelConfig(env: NodeJS.ProcessEnv = process.env) {
  const endpoint = env.AGOS_MODEL_ENDPOINT;
  const model = env.AGOS_MODEL_NAME?.trim();
  const tools = env.AGOS_MODEL_TOOLS;
  if (
    endpoint === undefined &&
    env.AGOS_MODEL_NAME === undefined &&
    env.AGOS_MODEL_API_KEY === undefined &&
    tools === undefined
  )
    return;
  if (!endpoint || !model) throw new Error("Configura AGOS_MODEL_ENDPOINT y AGOS_MODEL_NAME.");
  if (tools !== undefined && tools !== "display-ui") {
    throw new Error("AGOS_MODEL_TOOLS solo admite display-ui.");
  }
  const url = URL.parse(endpoint);
  const host = url?.hostname ?? "";
  const loopback = host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    endpoint.includes("?") ||
    endpoint.includes("#")
  ) {
    throw new Error("AGOS_MODEL_ENDPOINT requiere HTTPS o HTTP en loopback, sin credenciales, consulta ni fragmento.");
  }
  return { endpoint: url.href, model, apiKey: env.AGOS_MODEL_API_KEY, displayUi: tools === "display-ui" };
}

export function createReply(config: NonNullable<ReturnType<typeof modelConfig>>) {
  const provider = createOpenAICompatible({
    name: "agos",
    baseURL: config.endpoint,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
  const model = provider.chatModel(config.model);
  return (prompt: string, abortSignal: AbortSignal) =>
    streamText({
      model,
      system: "Responde en español.",
      prompt,
      abortSignal,
      maxRetries: 0,
      maxOutputTokens: 1024,
      ...(config.displayUi ? { tools: { displayUi } } : {}),
      onError() {},
    }).toUIMessageStreamResponse({
      sendReasoning: false,
      sendSources: false,
      onError: () => "No se pudo generar la respuesta.",
    });
}
