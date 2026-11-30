import assert from "node:assert/strict";
import test from "node:test";
import { type PromptKey, promptToSend, sendButton, sendsOnKey } from "./prompt.ts";

const enter: PromptKey = { key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 };

test("Enter sends; Shift+Enter, an IME confirmation and other keys do not", () => {
  assert.equal(sendsOnKey(enter), true);
  assert.equal(sendsOnKey({ ...enter, shiftKey: true }), false);
  assert.equal(sendsOnKey({ ...enter, isComposing: true }), false);
  assert.equal(sendsOnKey({ ...enter, keyCode: 229 }), false, "Safari ends a composition with keyCode 229");
  assert.equal(sendsOnKey({ ...enter, key: "a", keyCode: 65 }), false);
});

test("while a reply is on its way the one button is Detener, whatever the text", () => {
  for (const status of ["submitted", "streaming"] as const) {
    assert.deepEqual(sendButton(status, "", false), { action: "stop", label: "Detener", blocked: false });
    assert.deepEqual(sendButton(status, "otra pregunta", true), { action: "stop", label: "Detener", blocked: false });
    assert.equal(promptToSend(status, "otra pregunta", false), undefined, "nothing is sent while busy");
  }
});

test("Enviar is blocked with nothing to send or with sending off, and sends the trimmed prompt otherwise", () => {
  for (const status of ["ready", "error"] as const) {
    assert.deepEqual(sendButton(status, "", false), { action: "submit", label: "Enviar", blocked: true });
    assert.deepEqual(sendButton(status, " \n ", false), { action: "submit", label: "Enviar", blocked: true });
    assert.deepEqual(sendButton(status, "Hola", true), { action: "submit", label: "Enviar", blocked: true });
    assert.deepEqual(sendButton(status, "Hola", false), { action: "submit", label: "Enviar", blocked: false });
    assert.equal(promptToSend(status, "  Hola\n", false), "Hola");
    assert.equal(promptToSend(status, "   ", false), undefined);
    assert.equal(promptToSend(status, "Hola", true), undefined);
  }
});
