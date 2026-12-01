import { test } from "node:test";
import type { GrantsState, LinkState } from "./chat-sharing.tsx";

// `pnpm typecheck` is the assertion: each @ts-expect-error fails to compile once a state can carry another's data.
test("a share dialog's state holds one step's data only", () => {
  const preview = { snapshot: { title: "Mudanza", messages: [] }, sources: [], version: "v1" };
  const failure = { message: "Aún no hay mensajes para compartir.", ineligible: true };
  const grants = [{ id: "1", title: "Mudanza", recipientEmail: "ana@example.test", createdAt: 0, revokedAt: null }];
  // @ts-expect-error an issued link is not a list of grants
  const issuedWithGrants: LinkState = { step: "issued", preview, link: "http://x", copied: false, grants };
  // @ts-expect-error a chat that cannot be shared has no preview to send
  const ineligibleWithPreview: LinkState = { step: "unavailable", failure, preview };
  // @ts-expect-error the recipient step needs the preview it sends
  const recipientWithoutPreview: LinkState = { step: "recipient", sending: false };
  // @ts-expect-error a list of grants has no link to copy
  const grantsWithLink: GrantsState = { step: "listed", grants, revoking: false, link: "http://x" };
  // @ts-expect-error a failed list has no grants beside it
  const failedWithGrants: GrantsState = { step: "failed", failure, grants };
  const states: [LinkState, GrantsState] = [
    { step: "recipient", preview, sending: false },
    { step: "listed", grants, revoking: false },
  ];
  void [issuedWithGrants, ineligibleWithPreview, recipientWithoutPreview, grantsWithLink, failedWithGrants, states];
});
