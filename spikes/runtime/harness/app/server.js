import { runProbe } from "./probes.js";

export default class App {
  constructor(env) {
    this.env = env;
  }

  ping() {
    return "pong";
  }

  bindings() {
    return Object.keys(this.env).sort();
  }

  async putNote(key, value) {
    await this.env.NOTES.put(key, value);
    return true;
  }

  async getNote(key) {
    return (await this.env.NOTES.get(key)) ?? null;
  }

  async callNotes(method, args) {
    return await this.env.NOTES[method](...args);
  }

  async sql(sql, params = []) {
    return await this.env.DB.exec(sql, params);
  }

  async probe(name, params) {
    return await runProbe(name, params, this.env);
  }
}
