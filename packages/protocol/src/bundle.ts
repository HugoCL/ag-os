import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { BundleId } from "./ids.ts";

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_BUNDLE_BYTES = 8 * MAX_FILE_BYTES;
export const MAX_BUNDLE_FILES = 1024;
const MAX_PATH_BYTES = 1024;

export class StoreInputError extends Error {}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function bundlePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    Buffer.byteLength(value) > MAX_PATH_BYTES ||
    /^[A-Za-z]:/.test(value) ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new StoreInputError("Ruta de bundle no válida.");
  }
  return value;
}

export function canonicalBundle(rawEntry: unknown, rawFiles: unknown) {
  const entry = bundlePath(rawEntry);
  if (!Array.isArray(rawFiles) || rawFiles.length > MAX_BUNDLE_FILES) {
    throw new StoreInputError("Lista de archivos del bundle no válida.");
  }
  const paths = new Set<string>();
  let totalBytes = 0;
  const files = rawFiles.map((file: unknown) => {
    if (typeof file !== "object" || file === null || !("path" in file) || !("bytes" in file)) {
      throw new StoreInputError("Archivo de bundle no válido.");
    }
    const path = bundlePath(file.path);
    if (paths.has(path)) throw new StoreInputError("Ruta de bundle duplicada.");
    paths.add(path);
    const { bytes } = file;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_FILE_BYTES) {
      throw new StoreInputError("Archivo de bundle no válido o demasiado grande.");
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_BUNDLE_BYTES) throw new StoreInputError("Bundle demasiado grande.");
    return { path, bytes, sortKey: Buffer.from(path) };
  });
  if (!paths.has(entry)) throw new StoreInputError("El archivo de entrada no está en el bundle.");
  for (const path of paths) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (paths.has(path.slice(0, slash)))
        throw new StoreInputError("Ruta de bundle en conflicto: un archivo no puede ser también un directorio.");
    }
  }
  files.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
  const hashed = files.map(({ path, bytes }) => ({ path, bytes, hash: sha256(bytes) }));
  const manifest = JSON.stringify({ entry, files: hashed.map(({ path, hash }) => [path, hash]) });
  return { id: sha256(manifest) as BundleId, manifest, files: hashed };
}
