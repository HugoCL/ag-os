import { useEffect, useState } from "react";
import "./agents.css";

type AgentCard = {
  id: string;
  name: string;
  summary: string;
  isDefault: boolean;
  sources: { label: string; available: true }[];
  unavailableSources: number;
};

function unavailableLabel(count: number) {
  return count === 1 ? "1 fuente no disponible para ti" : `${count} fuentes no disponibles para ti`;
}

type Listing = { agents: AgentCard[] } | { failed: true };

export function AgentList({
  workspaceId,
  onStart,
}: {
  workspaceId: string | null;
  onStart: (agentId: string) => Promise<boolean>;
}) {
  const [listing, setListing] = useState<Listing>();
  const [starting, setStarting] = useState<string>();
  const [startFailed, setStartFailed] = useState(false);

  async function start(agentId: string) {
    setStarting(agentId);
    setStartFailed(false);
    const started = await onStart(agentId);
    setStarting(undefined);
    setStartFailed(!started);
  }

  useEffect(() => {
    const controller = new AbortController();
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    void fetch(`/shell/api/agents${query}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const { agents } = (await response.json()) as { agents: AgentCard[] };
        setListing({ agents });
      })
      .catch(() => {
        if (!controller.signal.aborted) setListing({ failed: true });
      });
    return () => controller.abort();
  }, [workspaceId]);

  const agents = listing && "agents" in listing ? listing.agents : undefined;

  return (
    <section className="agents" aria-labelledby="agents-heading">
      <h1 id="agents-heading">Agentes</h1>
      <p className="ag-muted">Cada agente está pensado para un propósito. Tu organización elige cuáles puedes usar.</p>
      {startFailed && <p role="alert">No se pudo iniciar el chat.</p>}
      {listing && "failed" in listing ? (
        <p role="alert">No se pudieron cargar los agentes.</p>
      ) : !agents ? (
        <p role="status">Cargando agentes…</p>
      ) : agents.length === 0 ? (
        <p className="ag-muted">Tu organización no tiene agentes disponibles.</p>
      ) : (
        <ul className="agent-cards">
          {agents.map((agent) => (
            <li key={agent.id} className="agent-card">
              <div className="agent-card-heading">
                <h2>{agent.name}</h2>
                {agent.isDefault && <span className="agent-badge">Predeterminado</span>}
              </div>
              <p>{agent.summary}</p>
              {(agent.sources.length > 0 || agent.unavailableSources > 0) && (
                <p className="agent-sources ag-muted">
                  {agent.sources.length > 0 &&
                    `Funciona mejor con ${agent.sources.map(({ label }) => label).join(", ")}.`}
                  {agent.sources.length > 0 && agent.unavailableSources > 0 && " "}
                  {agent.unavailableSources > 0 && `${unavailableLabel(agent.unavailableSources)}.`}
                </p>
              )}
              <button
                type="button"
                className="agent-start"
                aria-label={`Iniciar chat con ${agent.name}`}
                aria-disabled={starting !== undefined}
                onClick={() => {
                  if (starting === undefined) void start(agent.id);
                }}
              >
                {starting === agent.id ? "Iniciando…" : "Iniciar chat"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
