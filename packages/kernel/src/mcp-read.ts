import { createMCPClient } from "@ai-sdk/mcp";

const deadlineMs = 5_000;
const maxResponseBytes = 32_768;
const maxExcerptLength = 4_000;

export type ReadConnector = (input: {
  endpoint: string;
  credential: string;
  method: string;
  query: string;
  signal: AbortSignal;
  allowed: () => boolean;
}) => Promise<string>;

export const readConnector: ReadConnector = async ({ endpoint, credential, method, query, signal, allowed }) => {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
  let received = 0;
  const client = await createMCPClient({
    clientName: "agos",
    protocolVersionDiscovery: false,
    initializationOptions: { signal: deadline },
    transport: {
      type: "http",
      url: endpoint,
      headers: { Authorization: `Bearer ${credential}` },
      async fetch(input, init) {
        // A one-shot read does not subscribe to server-initiated messages.
        if (init?.method === "GET") return new Response(null, { status: 405 });
        deadline.throwIfAborted();
        if (String(input) !== endpoint || !allowed()) throw new Error("Fuente no disponible.");
        const response = await fetch(input, {
          ...init,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
        });
        if (!response.body) return response;
        return new Response(
          response.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                received += chunk.byteLength;
                if (received > maxResponseBytes) throw new Error("Resultado demasiado grande.");
                controller.enqueue(chunk);
              },
            }),
          ),
          { status: response.status, headers: response.headers },
        );
      },
    },
  });
  try {
    const result = await client.callTool({ name: method, arguments: { query }, options: { signal: deadline } });
    deadline.throwIfAborted();
    if (result.isError || !Array.isArray(result.content) || result.content.length === 0 || result.content.length > 8) {
      throw new Error("Resultado no válido.");
    }
    const blocks: string[] = [];
    for (const block of result.content) {
      if (block.type !== "text" || !("text" in block) || typeof block.text !== "string") {
        throw new Error("Resultado no válido.");
      }
      blocks.push(block.text);
    }
    const excerpt = blocks.join("\n").trim();
    if (
      !excerpt ||
      excerpt.length > maxExcerptLength ||
      !excerpt.isWellFormed() ||
      /[^\P{Cc}\r\n\t]|\p{Cf}/u.test(excerpt) ||
      excerpt.includes(credential)
    ) {
      throw new Error("Resultado no válido.");
    }
    return excerpt;
  } finally {
    await client.close();
  }
};
