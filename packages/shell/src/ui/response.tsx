import { Button } from "./button";
import { renderMarkdown } from "./markdown.ts";
import { cx, useCopy } from "./state.ts";

export type CodeBlockProps = {
  code: string;
  language?: string | undefined;
  filename?: string | undefined;
  onCopy?: (code: string) => void;
  className?: string;
};

/** Code on the `code` ink, with its name and a copy button. Scrolls sideways, never wraps. */
export function CodeBlock({ code, language, filename, onCopy, className }: CodeBlockProps) {
  const [copied, copy] = useCopy();
  return (
    <figure className={cx("ag-code", className)}>
      <figcaption className="ag-code-bar">
        <span className="ag-code-name">{filename || language || "código"}</span>
        <Button
          variant="ghost"
          size="sm"
          icon={copied ? "check" : "copy"}
          onClick={() => {
            void copy(code);
            onCopy?.(code);
          }}
        >
          {copied ? "Copiado" : "Copiar"}
        </Button>
      </figcaption>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the box scrolls sideways, so a keyboard must be able to reach it. */}
      <pre tabIndex={0}>
        <code>{code}</code>
      </pre>
    </figure>
  );
}

export type ResponseProps = { children: string; className?: string };

/** The model's text as Markdown. Anything else it writes, HTML included, stays literal text. */
export function Response({ children, className }: ResponseProps) {
  return (
    <div className={cx("ag-response", className)}>
      {renderMarkdown(children, ({ key, code, language }) => (
        <CodeBlock key={key} code={code} language={language} />
      ))}
    </div>
  );
}
