export function validateSpec(spec) {
  const keys = Object.keys(spec.files);
  for (const key of keys) {
    const bad =
      key === "" ||
      key.startsWith("/") ||
      /^[A-Za-z]:/.test(key) ||
      key.includes("\\") ||
      key.includes("\0") ||
      key.split("/").some((segment) => segment === "." || segment === "..");
    if (bad) throw new Error(`invalid bundle path ${JSON.stringify(key)}`);
  }
  if (!keys.includes(spec.entry)) throw new Error(`entry ${JSON.stringify(spec.entry)} is not in files`);
}
