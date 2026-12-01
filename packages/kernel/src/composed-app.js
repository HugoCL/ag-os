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

  add(collection, input) {
    const valid = (value) =>
      typeof value === "string" &&
      value.trim() &&
      value.trim().length <= 120 &&
      value.isWellFormed() &&
      !value.includes("\0");
    let row;
    if (Object.hasOwn(fields.rows, collection)) {
      const options = fields.rows[collection];
      if (
        !Array.isArray(input) ||
        input.length !== options.length ||
        !input.every((value, index) => valid(value) && (!options[index] || options[index].includes(value.trim())))
      ) {
        throw new Error("Registro no válido.");
      }
      row = {
        ...(fields.identified.includes(collection) ? { id: crypto.randomUUID() } : {}),
        values: input.map((value) => value.trim()),
      };
    } else {
      if (!fields.add.includes(collection)) throw new Error("Colección no disponible.");
      if (!valid(input)) throw new Error("Registro no válido.");
      row = { text: input.trim(), done: false };
    }
    return this.#update(collection, (rows) => {
      if (rows.length >= 20) throw new Error("La colección llegó al límite.");
      return [...rows, row];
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

  setStatus(collection, id, status) {
    if (!Object.hasOwn(fields.boards, collection)) throw new Error("Tablero no disponible.");
    const { index, options } = fields.boards[collection];
    if (typeof id !== "string" || !options.includes(status)) throw new Error("Estado no válido.");
    return this.#update(collection, (rows) => {
      if (!rows.some((row) => row.id === id)) throw new Error("Registro no disponible.");
      return rows.map((row) =>
        row.id === id ? { ...row, values: row.values.map((value, at) => (at === index ? status : value)) } : row,
      );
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
