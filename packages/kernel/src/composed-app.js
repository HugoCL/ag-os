const fields = JSON.parse("__AGOS_COMPOSITION_FIELDS__");

export default class App {
  #env;
  #writes = Promise.resolve();

  constructor(env) {
    this.#env = env;
  }

  async view() {
    return {
      state: (await this.#env.STATE.get("state")) ?? {},
      snapshot: (await this.#env.SALES?.get("snapshot")) ?? null,
    };
  }

  add(collection, text) {
    if (!fields.add.includes(collection)) throw new Error("Colección no disponible.");
    if (typeof text !== "string" || !text.trim() || text.trim().length > 120) throw new Error("Registro no válido.");
    return this.#update(collection, (rows) => {
      if (rows.length >= 20) throw new Error("La colección llegó al límite.");
      return [...rows, { text: text.trim(), done: false }];
    });
  }

  toggle(collection, index, done) {
    if (!fields.toggle.includes(collection)) throw new Error("Colección no disponible.");
    if (!Number.isInteger(index) || index < 0 || typeof done !== "boolean") throw new Error("Registro no válido.");
    return this.#update(collection, (rows) => {
      if (!rows[index]) throw new Error("Elemento no disponible.");
      return rows.map((row, at) => (at === index ? { ...row, done } : row));
    });
  }

  #update(collection, mutate) {
    if (typeof collection !== "string" || !/^[a-z][a-z0-9-]{0,23}$/.test(collection))
      throw new Error("Colección no válida.");
    const next = this.#writes.then(async () => {
      const state = (await this.#env.STATE.get("state")) ?? {};
      const rows = Object.hasOwn(state, collection) ? state[collection] : [];
      state[collection] = mutate(rows);
      await this.#env.STATE.put("state", state);
      return null;
    });
    this.#writes = next.catch(() => {});
    return next;
  }
}
