export default class App {
  constructor(env) {
    this.env = env;
  }

  ping() {
    return "pong";
  }

  async kv(method, ...args) {
    return (await this.env.NOTES[method](...args)) ?? null;
  }

  async sql(binding, method, ...args) {
    return (await this.env[binding][method](...args)) ?? null;
  }
}
