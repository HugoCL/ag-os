export default class App {
  constructor(env) {
    this.env = env;
  }

  async list() {
    return (await this.env.NOTES.get("notes")) ?? [];
  }

  async add(text) {
    const notes = [...(await this.list()), text].slice(-50);
    await this.env.NOTES.put("notes", notes);
    return notes;
  }
}
