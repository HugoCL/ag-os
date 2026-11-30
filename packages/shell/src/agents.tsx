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

type Listing = { workspaceId: string | null } & ({ agents: AgentCard[] } | { failed: true });

export function AgentList({ workspaceId }: { workspaceId: string | null }) {
  const [listing, setListing] = useState<Listing>();

  useEffect(() => {
    const controller = new AbortController();
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    void fetch(`/shell/api/agents${query}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const { agents } = (await response.json()) as { agents: AgentCard[] };
        setListing({ workspaceId, agents });
      })
      .catch(() => {
        if (!controller.signal.aborted) setListing({ workspaceId, failed: true });
      });
    return () => controller.abort();
  }, [workspaceId]);

  const current = listing?.workspaceId === workspaceId ? listing : undefined;
  const agents = current && "agents" in current ? current.agents : undefined;

  return (
    <section className="agents" aria-labelledby="agents-heading">
      <h1 id="agents-heading">Agentes</h1>
      <p className="muted">Cada agente está pensado para un propósito. Tu organización elige cuáles puedes usar.</p>
      {current && "failed" in current ? (
        <p role="alert">No se pudieron cargar los agentes.</p>
      ) : !agents ? (
        <p role="status">Cargando agentes…</p>
      ) : agents.length === 0 ? (
        <p className="muted">Tu organización no tiene agentes disponibles.</p>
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
                <p className="agent-sources muted">
                  {agent.sources.length > 0 &&
                    `Funciona mejor con ${agent.sources.map(({ label }) => label).join(", ")}.`}
                  {agent.sources.length > 0 && agent.unavailableSources > 0 && " "}
                  {agent.unavailableSources > 0 && `${unavailableLabel(agent.unavailableSources)}.`}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
