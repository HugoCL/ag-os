import type { ReactNode } from "react";
import type { UiSurfaceV1 } from "../../agent/src/ui-surface";

function keyed<T>(items: T[]) {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const content = JSON.stringify(item);
    const count = (counts.get(content) ?? 0) + 1;
    counts.set(content, count);
    return { item, key: `${content}:${count}` };
  });
}

export function UiSurface({
  surface,
  checklistItem,
}: {
  surface: UiSurfaceV1;
  checklistItem?: (text: string, index: number) => ReactNode;
}) {
  return (
    <div className="ui-surface">
      {keyed(surface.blocks).map(({ item: block, key }) => (
        <section key={key}>
          <h3>{block.title}</h3>
          {block.kind === "summary" ? (
            <p>{block.text}</p>
          ) : (
            <ul>
              {keyed(block.items).map(({ item, key }, index) => (
                <li key={key}>{checklistItem ? checklistItem(item, index) : item}</li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
