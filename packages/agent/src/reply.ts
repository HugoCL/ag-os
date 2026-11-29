import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText } from "ai";

export function modelConfig(env: NodeJS.ProcessEnv = process.env) {
  const endpoint = env.AGOS_MODEL_ENDPOINT;
  const model = env.AGOS_MODEL_NAME?.trim();
  if (endpoint === undefined && env.AGOS_MODEL_NAME === undefined && env.AGOS_MODEL_API_KEY === undefined) return;
  if (!endpoint || !model) throw new Error("Configura AGOS_MODEL_ENDPOINT y AGOS_MODEL_NAME.");
  const url = URL.parse(endpoint);
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("AGOS_MODEL_ENDPOINT requiere una URL HTTP o HTTPS sin credenciales, consulta ni fragmento.");
  }
  return { endpoint: url.href, model, apiKey: env.AGOS_MODEL_API_KEY };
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
      onError() {},
    }).toUIMessageStreamResponse({
      sendReasoning: false,
      sendSources: false,
      onError: () => "No se pudo generar la respuesta.",
    });
}
