import { mkdirSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { modelConfig } from "@ag-os/agent";
import { createContainerDriver } from "@ag-os/driver-container";
import { createIsolateDriver } from "@ag-os/driver-isolate";
import { LOCAL_HOST, localOwnerConfig, RPC_PATH } from "@ag-os/protocol";
import { appGatewayConfig } from "./app-gateway.ts";
import { sourcePolicy } from "./chat-sources.ts";
import { identityConfig } from "./oidc.ts";
import { policyBounds } from "./policy.ts";
import { startLocalOwner, startOrganization } from "./server.ts";

try {
  const args = process.argv.slice(2);
  const devLocalOwner = args.length === 1 && args[0] === "--dev-local-owner";
  if (args.length && !devLocalOwner) throw new Error("Uso: kernel [--dev-local-owner]");
  const config = localOwnerConfig();
  const model = devLocalOwner ? undefined : modelConfig();
  const sources = devLocalOwner ? undefined : sourcePolicy();
  if (sources && model && process.env.AGOS_MCP_ALLOW_EXTERNAL_MODEL !== "1") {
    const { hostname } = new URL(model.endpoint);
    if (hostname !== "localhost" && hostname !== "[::1]" && !(isIPv4(hostname) && hostname.startsWith("127."))) {
      throw new Error("Configura AGOS_MCP_ALLOW_EXTERNAL_MODEL=1 para enviar datos de fuentes a un modelo externo.");
    }
  }
  const options = {
    ...config,
    storeOptions: { bounds: policyBounds() },
    drivers: {
      container: () => {
        const workDir = join(config.dir, "runtime");
        mkdirSync(workDir, { mode: 0o700, recursive: true });
        return createContainerDriver({ runtime: config.containerRuntime, workDir });
      },
      isolate: () => {
        const workDir = join(config.dir, "runtime-isolate");
        mkdirSync(workDir, { mode: 0o700, recursive: true });
        return createIsolateDriver({ runtime: config.containerRuntime, workDir });
      },
    },
  };
  const kernel = devLocalOwner
    ? await startLocalOwner({ ...options, devLocalOwner })
    : await startOrganization({
        ...options,
        identity: identityConfig(),
        model,
        sources,
        apps: appGatewayConfig(),
      });
  console.log(`Kernel en ws://${LOCAL_HOST}:${kernel.address.port}${RPC_PATH}`);
  const stop = () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void kernel.close().catch(() => {
      console.error("No se pudo cerrar el kernel.");
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch (error) {
  console.error(error instanceof Error ? error.message : "No se pudo iniciar el kernel.");
  process.exitCode = 1;
}
