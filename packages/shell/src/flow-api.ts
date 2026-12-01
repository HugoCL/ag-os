import type { FlowInfo, FlowRunSummary, FlowRunView } from "../../protocol/src/store-api.ts";
import type { FlowSpec } from "./flow-model.ts";

export type Detail = { flow: FlowInfo; version: number; latest: number; spec: FlowSpec; sourced?: boolean };
export type RunRow = FlowRunSummary & { trigger?: string };
export type RunDetail = { run: FlowRunView; spec: FlowSpec };
export type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string | undefined };

export async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<Result<T>> {
  try {
    const response = await fetch(
      path,
      body === undefined && method === "GET"
        ? { signal: signal ?? null }
        : {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body ?? {}),
            signal: signal ?? null,
          },
    );
    if (response.ok) return { ok: true, data: (await response.json()) as T };
    const payload = (await response.json().catch(() => ({}))) as { error?: string };
    return { ok: false, status: response.status, error: payload.error };
  } catch {
    return { ok: false, status: 0, error: undefined };
  }
}
