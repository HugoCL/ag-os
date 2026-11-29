export default class App {
  constructor(env) {
    this.db = env.DB;
  }

  async sql(method, ...args) {
    try {
      return { status: "done", value: await this.db[method](...args) };
    } catch (error) {
      return { status: "error", code: error.code };
    }
  }
}
