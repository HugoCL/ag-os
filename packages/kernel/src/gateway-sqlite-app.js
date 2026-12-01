// A published test App that keeps its notes in `sqlite`. `init` creates its table on the owner's first write. A view
// runs read-only and never runs `init`, so `list` shows no notes until then.
export default class App {
  constructor(env) {
    this.env = env;
  }

  async init() {
    await this.env.DB.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  }

  async list() {
    try {
      const rows = await this.env.DB.query("SELECT body FROM notes ORDER BY id DESC LIMIT 50");
      return rows.map((row) => row.body).reverse();
    } catch (error) {
      // The table does not exist before `init`. The kernel names no table in its error.
      if (error?.code === "sql_error") return [];
      throw error;
    }
  }

  async add(text) {
    await this.env.DB.exec("INSERT INTO notes (body) VALUES (?)", [text]);
    return this.list();
  }
}
