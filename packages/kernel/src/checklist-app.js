const spec = JSON.parse("__AGOS_CHECKLIST_SPEC__");

export default class App {
  #env;
  #state = Promise.resolve();

  constructor(env) {
    this.#env = env;
  }

  view() {
    return this.#update();
  }

  toggle(index, done) {
    return this.#update((items) => {
      if (!Number.isInteger(index) || index < 0 || index >= items.length || typeof done !== "boolean") {
        throw new Error("Elemento no válido.");
      }
      items[index].done = done;
    });
  }

  add(text) {
    return this.#update((items) => {
      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.trim().length > 120 ||
        items.length >= (spec.maxItems ?? 20)
      ) {
        throw new Error("No se puede añadir la tarea.");
      }
      items.push({ text: text.trim(), done: false });
    });
  }

  #update(change) {
    const operation = this.#state.then(async () => {
      const items = (await this.#env.ITEMS.get("items")) ?? spec.items.map((text) => ({ text, done: false }));
      if (change) {
        change(items);
        await this.#env.ITEMS.put("items", items);
      }
      return { title: spec.title, items };
    });
    this.#state = operation.catch(() => {});
    return operation;
  }
}
