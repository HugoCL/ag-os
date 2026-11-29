import assert from "node:assert/strict";
import { test } from "node:test";
import { DefaultChatTransport } from "ai";
import { rejectedPrompt } from "./draft.ts";

test("a forbidden message send preserves the submitted question instead of retrying an older turn", async () => {
  const prompt = "Nueva pregunta";
  const transport = new DefaultChatTransport({
    api: "/shell/api/chats/chat/messages",
    fetch: async () => Response.json({ error: "Modelo no autorizado." }, { status: 403 }),
  });
  await assert.rejects(
    transport.sendMessages({
      chatId: "chat",
      trigger: "submit-message",
      messages: [{ id: "new", role: "user", parts: [{ type: "text", text: prompt }] }],
      abortSignal: undefined,
      messageId: undefined,
    }),
    (error) => {
      assert.equal(rejectedPrompt(error, prompt), prompt);
      return true;
    },
  );
  assert.equal(rejectedPrompt(new Error("Interrupted"), prompt), undefined);
});
