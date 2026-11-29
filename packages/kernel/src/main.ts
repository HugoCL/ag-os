import { LOCAL_HOST, LOCAL_RPC_PATH, localOwnerConfig } from "@ag-os/protocol";
import { startLocalOwner } from "./server.ts";

try {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== "--dev-local-owner") throw new Error("Uso: kernel --dev-local-owner");
  const kernel = await startLocalOwner({ ...localOwnerConfig(), devLocalOwner: true });
  console.log(`Kernel en ws://${LOCAL_HOST}:${kernel.address.port}${LOCAL_RPC_PATH}`);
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
