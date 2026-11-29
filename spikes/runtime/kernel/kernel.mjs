import { mkdirSync } from "node:fs";
import path from "node:path";
import { constants, DatabaseSync } from "node:sqlite";

const APP_ID = /^[a-z0-9-]+$/;

export function createKernel({ stateDir }) {
  const root = path.resolve(stateDir);
  const noteStores = new Map();
  const noteCaps = new Map();
  const databases = new Map();
  const dbCaps = new Map();
  const processes = new Map();
  const audit = [];

  const checkAppId = (appId) => {
    if (typeof appId !== "string" || !APP_ID.test(appId)) throw new Error(`invalid appId ${JSON.stringify(appId)}`);
  };
  const dbPath = (appId) => {
    checkAppId(appId);
    return path.join(root, `${appId}.sqlite`);
  };

  const openDatabase = (appId) => {
    let database = databases.get(appId);
    if (!database) {
      mkdirSync(root, { recursive: true });
      database = new DatabaseSync(dbPath(appId));
      database.setAuthorizer((action) => (action === constants.SQLITE_ATTACH ? constants.SQLITE_DENY : constants.SQLITE_OK));
      databases.set(appId, database);
    }
    return database;
  };

  const notes = (resourceId) => {
    let cap = noteCaps.get(resourceId);
    if (!cap) {
      const store = new Map();
      noteStores.set(resourceId, store);
      cap = {
        get: (key) => store.get(String(key)) ?? null,
        put: (key, value) => void store.set(String(key), value),
        list: () => [...store.keys()],
      };
      noteCaps.set(resourceId, cap);
    }
    return cap;
  };

  const db = (appId) => {
    checkAppId(appId);
    let cap = dbCaps.get(appId);
    if (!cap) {
      cap = {
        exec: (sql, params = []) => {
          const statement = openDatabase(appId).prepare(sql);
          return statement.columns().length > 0 ? statement.all(...params).map((row) => ({ ...row })) : (statement.run(...params), []);
        },
      };
      dbCaps.set(appId, cap);
    }
    return cap;
  };

  const dispatch = async (processId, binding, method, args) => {
    let ok = false;
    try {
      const target = processes.get(processId)?.get(binding);
      if (!target) throw new Error(`binding ${binding} is not granted`);
      const callable = Object.keys(target).includes(method) && typeof target[method] === "function";
      if (!callable) throw new Error(`${binding}.${method} is not part of the capability`);
      const result = await target[method](...args);
      ok = true;
      return result;
    } finally {
      audit.push({ processId, binding, method, ok });
    }
  };

  return {
    notes,
    db,
    dbPath,
    register: (processId, grants) => void processes.set(processId, new Map(Object.entries(grants))),
    unregister: (processId) => void processes.delete(processId),
    revoke: (processId, binding) => void processes.get(processId)?.delete(binding),
    dispatch,
    audit,
  };
}
