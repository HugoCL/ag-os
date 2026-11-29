import type { AppId } from "@ag-os/protocol";
import { sha256 } from "@ag-os/protocol";
import type { AppProviderChoice } from "./app-access.ts";
import { configuredUrl, type OidcClientSettings } from "./oidc.ts";

type AppProvider = AppProviderChoice & OidcClientSettings;

export function appProviderConfig(env: NodeJS.ProcessEnv, routes: ReadonlyMap<string, AppId>) {
  const providers = new Map<AppId, AppProvider[]>();
  if (!env.AGOS_APP_PROVIDERS) return providers;
  const invalid = () => new Error("AGOS_APP_PROVIDERS requiere clientes OIDC válidos y únicos para apps publicadas.");
  let entries: unknown;
  try {
    entries = JSON.parse(env.AGOS_APP_PROVIDERS);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(entries)) throw invalid();
  const apps = new Set(routes.values());
  for (const entry of entries as unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalid();
    const {
      app,
      id,
      label,
      issuer: issuerUrl,
      clientId,
      secretRef,
      tokenAuthMethod,
      ...extra
    } = entry as Record<string, unknown>;
    if (
      Object.keys(extra).length ||
      typeof app !== "string" ||
      !apps.has(app as AppId) ||
      typeof id !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
      typeof label !== "string" ||
      !label.trim() ||
      label.length > 120 ||
      typeof issuerUrl !== "string" ||
      typeof clientId !== "string" ||
      !clientId ||
      typeof secretRef !== "string" ||
      !/^[A-Z_][A-Z0-9_]*$/.test(secretRef) ||
      (tokenAuthMethod !== undefined &&
        tokenAuthMethod !== "client_secret_basic" &&
        tokenAuthMethod !== "client_secret_post")
    )
      throw invalid();
    const choices = providers.get(app as AppId) ?? [];
    if (choices.some((provider) => provider.id === id)) throw invalid();
    const allowLoopbackHttp = env.AGOS_DEV_OIDC_HTTP === "1";
    const issuer = configuredUrl(issuerUrl, allowLoopbackHttp);
    const clientSecret = env[secretRef];
    if (!clientSecret) continue;
    const key = sha256(JSON.stringify([id, issuer.href, clientId]));
    choices.push({ id, label, key, issuer, clientId, clientSecret, tokenAuthMethod, allowLoopbackHttp });
    providers.set(app as AppId, choices);
  }
  return providers;
}
