import { isIPv4 } from "node:net";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createUIMessageStream, createUIMessageStreamResponse, streamText, tool } from "ai";
import { type AppSpec, appSpecSchema } from "./app-spec.ts";
import { uiSurfaceSchema } from "./ui-surface.ts";

export { type AppSpec, appSpecSchema } from "./app-spec.ts";

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type ReplyOutcome = {
  outcome: "completed" | "cancelled" | "failed";
  text: string;
};

const displayUi = tool({
  description: "Muestra un resumen o una lista de tareas de solo lectura cuando facilite la respuesta.",
  inputSchema: uiSurfaceSchema,
  execute: async (surface) => surface,
});

export function modelConfig(env: NodeJS.ProcessEnv = process.env) {
  const endpoint = env.AGOS_MODEL_ENDPOINT;
  const model = env.AGOS_MODEL_NAME?.trim();
  const tools = env.AGOS_MODEL_TOOLS?.split(",").map((name) => name.trim());
  if (
    endpoint === undefined &&
    env.AGOS_MODEL_NAME === undefined &&
    env.AGOS_MODEL_API_KEY === undefined &&
    tools === undefined
  )
    return;
  if (!endpoint || !model) throw new Error("Configura AGOS_MODEL_ENDPOINT y AGOS_MODEL_NAME.");
  if (tools?.some((name) => name !== "display-ui" && name !== "app-draft")) {
    throw new Error("AGOS_MODEL_TOOLS solo admite display-ui y app-draft.");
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
  return {
    endpoint: url.href,
    model,
    apiKey: env.AGOS_MODEL_API_KEY,
    displayUi: tools?.includes("display-ui") ?? false,
    appDraft: tools?.includes("app-draft") ?? false,
  };
}

export function replayReply(text: string): Response {
  const stream = createUIMessageStream({
    execute({ writer }) {
      const id = "replay-0";
      if (text.length > 0) {
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: text });
        writer.write({ type: "text-end", id });
      }
    },
  });
  return createUIMessageStreamResponse({ stream });
}

export function createReply(config: NonNullable<ReturnType<typeof modelConfig>>) {
  const provider = createOpenAICompatible({
    name: "agos",
    baseURL: config.endpoint,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
  const model = provider.chatModel(config.model);
  return (
    messages: readonly ChatMessage[],
    abortSignal: AbortSignal,
    onComplete?: (result: ReplyOutcome) => void,
    createDraft?: (spec: AppSpec) => { draftId: string },
  ) => {
    let text = "";
    let failed = false;
    let settled = false;
    const settle = (outcome: ReplyOutcome["outcome"], finalText: string) => {
      if (settled) return;
      settled = true;
      onComplete?.({ outcome, text: finalText });
    };
    const draftPort = config.appDraft ? createDraft : undefined;
    const result = streamText({
      model,
      system: draftPort
        ? "Responde en español. Si la persona describe una lista de tareas o pide una app de lista, llama a proposeApp para proponer un borrador."
        : "Responde en español.",
      messages: messages.map((message) => ({ role: message.role, content: message.content })),
      abortSignal,
      maxRetries: 0,
      maxOutputTokens: 1024,
      tools: {
        ...(config.displayUi ? { displayUi } : {}),
        ...(draftPort
          ? {
              proposeApp: tool({
                description:
                  "Propón un borrador cuando la persona pida una app de lista de tareas. No la crea ni la ejecuta.",
                inputSchema: appSpecSchema,
                execute: async (spec) => {
                  abortSignal.throwIfAborted();
                  return { ...draftPort(spec), spec };
                },
              }),
            }
          : {}),
      },
      onChunk({ chunk }) {
        if (chunk.type === "text-delta") text += chunk.text;
      },
      onAbort() {
        settle("cancelled", text);
      },
      onError() {
        failed = true;
        settle("failed", text);
      },
      onFinish({ text: finalText }) {
        if (failed) return;
        settle(abortSignal.aborted ? "cancelled" : "completed", finalText || text);
      },
    });
    const response = result.toUIMessageStreamResponse({
      sendReasoning: false,
      sendSources: false,
      onError: () => {
        failed = true;
        settle("failed", text);
        return "No se pudo generar la respuesta.";
      },
      onFinish({ isAborted }) {
        if (isAborted || abortSignal.aborted) settle("cancelled", text);
        else if (failed) settle("failed", text);
        else settle("completed", text);
      },
    });
    return { response, partialText: () => text };
  };
}
