// Behaviour of Tabs, Field and Dialog without React or the DOM, so node:test can cover it.

/** The tab a key moves to, or undefined when the key is not a tab key. */
export function tabAfter<T>(values: readonly T[], current: T, key: string): T | undefined {
  if (!values.length) return undefined;
  const index = Math.max(0, values.indexOf(current));
  const target =
    key === "ArrowRight"
      ? index + 1
      : key === "ArrowLeft"
        ? index - 1
        : key === "Home"
          ? 0
          : key === "End"
            ? values.length - 1
            : undefined;
  return target === undefined ? undefined : values[(target + values.length) % values.length];
}

/** Ids for a Field: the control keeps its own id if it has one, and an error replaces the hint. */
export function fieldWiring(base: string, { id, hint, error }: { id?: string; hint: boolean; error: boolean }) {
  const controlId = id ?? base;
  const messageId = error ? `${base}-error` : hint ? `${base}-hint` : undefined;
  return { controlId, messageId, invalid: error || undefined };
}

export type ModalNode = { open: boolean; showModal(): void; close(): void };

/** Brings a native <dialog> in line with the `open` prop. */
export function syncModal(node: ModalNode, open: boolean) {
  if (open && !node.open) node.showModal();
  if (!open && node.open) node.close();
}
