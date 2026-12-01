import assert from "node:assert/strict";
import { test } from "node:test";
import { DefaultChatTransport } from "ai";
import { draftFocus, rejectedPrompt } from "./draft.ts";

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

test("crossing 900px moves focus only when it hid the focused control, to the opener or the draft's title", () => {
  const wide = (open: boolean) => ({ narrow: false, open });
  const narrow = (open: boolean) => ({ narrow: true, open });
  assert.equal(draftFocus(wide(false), narrow(false), true), "opener", "the draft hid behind its opener");
  assert.equal(draftFocus(wide(true), narrow(true), true), "heading", "the chat hid behind the open draft");
  assert.equal(draftFocus(narrow(true), wide(true), true), "heading", "Volver al chat hid beside the draft");
  assert.equal(draftFocus(narrow(false), wide(false), true), "heading", "Ver app en borrador hid beside the draft");
  assert.equal(draftFocus(wide(false), narrow(false), false), null, "a control still shown keeps focus");
  assert.equal(draftFocus(narrow(true), narrow(false), true), null, "Volver al chat moves focus itself");
  assert.equal(draftFocus(wide(true), wide(true), true), null);
});
