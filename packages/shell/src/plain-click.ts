export type ClickModifiers = { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };

export function isPlainClick({ button, metaKey, ctrlKey, shiftKey, altKey }: ClickModifiers) {
  return button === 0 && !metaKey && !ctrlKey && !shiftKey && !altKey;
}
