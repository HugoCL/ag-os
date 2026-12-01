import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AppId, AuditEvent, AuditKind, Identity, JsonValue, OrgId, UserId } from "@ag-os/protocol";
import { API_TOKEN, StoreInputError, sha256 } from "@ag-os/protocol";
import { effectiveRequirements } from "./data-requirements.ts";
import { transaction } from "./migrations.ts";

/** One exact HTTPS origin that serves one kernel App until the operator removes it. */
export type Publication = { id: string; org: OrgId; origin: string; appId: AppId };
/** What the App Gateway may act on: the current publication and the user who currently owns its App. */
export type AppGrant = { publication: Publication; identity: Identity };
export type AppRefusal = "invalid" | "not_owner";
export type AppPolicy = { provider: string | null; version: number };
export type AppProviderChoice = { id: string; label: string; key: string };
export type LinkAttempt = { user: string; provider: string; version: number; binding: string };
/** Why the App sessions or the Shell views of an App ended: a publish, an unpublish, or a change of its sign-in. */
export type AppAccessEnd = "published" | "unpublished" | "session_ended";
type VerifiedSubject = { iss: string; sub: string };

type Audit = (
  org: OrgId,
  kind: AuditKind,
  subject: string,
  detail: JsonValue | null,
  actor: AuditEvent["actorId"],
) => void;

const secret = () => randomBytes(32).toString("base64url");
const publicationOf = (row: Record<string, unknown>): Publication => ({
  id: row.id as string,
  org: row.org_id as OrgId,
  origin: row.origin as string,
  appId: row.app_id as AppId,
});

/** Publications, single-use handoffs, and App sessions. App sessions live apart from control sessions, so Shell and RPC never accept them. */
export class AppAccess {
  #db: DatabaseSync;
  #audit: Audit;
  #now: () => number;
  #onEnd: ((org: OrgId, app: AppId, reason: AppAccessEnd) => void) | undefined;
  /** The ends of the transaction in flight, told once it commits. */
  #ends: [OrgId, AppId, AppAccessEnd][] = [];
  #providers = new Map<OrgId, ReadonlyMap<AppId, readonly AppProviderChoice[]>>();

  /**
   * `onEnd` runs after a commit for each App that a publish made served by an origin, whose publication ended, or whose
   * App sessions ended because its sign-in changed. The live views of that App end with it.
   */
  constructor(
    db: DatabaseSync,
    audit: Audit,
    now: () => number = Date.now,
    onEnd?: (org: OrgId, app: AppId, reason: AppAccessEnd) => void,
  ) {
    this.#db = db;
    this.#audit = audit;
    this.#now = now;
    this.#onEnd = onEnd;
  }

  /** Runs a transaction and then tells `onEnd` of the ends that it committed. A rollback tells nothing. */
  #commit<T>(write: () => T): T {
    this.#ends = [];
    try {
      const result = transaction(this.#db, write);
      for (const [org, app, reason] of this.#ends) this.#onEnd?.(org, app, reason);
      return result;
    } finally {
      this.#ends = [];
    }
  }

  /** Makes the active publications match the operator's routes. A changed or removed route ends its sessions. */
  publish(org: OrgId, routes: ReadonlyMap<string, AppId>): Publication[] {
    return this.#commit(() => {
      const active = this.#db
        .prepare("SELECT org_id, id, origin, app_id FROM app_publication WHERE org_id = ? AND active = 1")
        .all(org)
        .map(publicationOf);
      for (const publication of active) {
        if (routes.get(publication.origin) === publication.appId) continue;
        this.#db.prepare("UPDATE app_publication SET active = 0 WHERE org_id = ? AND id = ?").run(org, publication.id);
        this.#end(org, publication, "unpublished");
        this.#audit(org, "app.unpublish", publication.appId, { origin: publication.origin }, undefined);
      }
      for (const [origin, appId] of routes) {
        if (active.some((p) => p.origin === origin && p.appId === appId)) continue;
        if (!this.#db.prepare("SELECT 1 FROM app WHERE org_id = ? AND id = ?").get(org, appId)) {
          throw new StoreInputError(`La ruta ${origin} apunta a una app que no existe.`);
        }
        if (effectiveRequirements(this.#db, org, appId).length > 0) {
          throw new StoreInputError(`La ruta ${origin} apunta a una app privada de una fuente.`);
        }
        this.#db
          .prepare("INSERT INTO app_publication (org_id, id, origin, app_id) VALUES (?, ?, ?, ?)")
          .run(org, randomUUID(), origin, appId);
        this.#audit(org, "app.publish", appId, { origin }, undefined);
        this.#ends.push([org, appId, "published"]);
      }
      return this.#db
        .prepare(
          "SELECT org_id, id, origin, app_id FROM app_publication WHERE org_id = ? AND active = 1 ORDER BY origin",
        )
        .all(org)
        .map(publicationOf);
    });
  }

  route(origin: string): Publication | undefined {
    const row = this.#db
      .prepare("SELECT org_id, id, origin, app_id FROM app_publication WHERE origin = ? AND active = 1")
      .get(origin);
    return row && publicationOf(row);
  }

  published(org: OrgId, app: AppId): Publication | undefined {
    const row = this.#db
      .prepare("SELECT org_id, id, origin, app_id FROM app_publication WHERE org_id = ? AND app_id = ? AND active = 1")
      .get(org, app);
    return row && publicationOf(row);
  }

  isChecklist({ org, appId }: Publication) {
    return (
      this.#db.prepare("SELECT 1 FROM shell_app_spec WHERE org_id = ? AND app_id = ?").get(org, appId) !== undefined
    );
  }

  configureProviders(org: OrgId, providers: ReadonlyMap<AppId, readonly AppProviderChoice[]>) {
    const configured = (app: AppId, key: string) => providers.get(app)?.some((provider) => provider.key === key);
    this.#commit(() => {
      const policies = this.#db
        .prepare("SELECT app_id, provider FROM app_access_policy WHERE org_id = ? AND provider IS NOT NULL")
        .all(org);
      for (const row of policies) {
        const app = row.app_id as AppId;
        const provider = row.provider as string;
        if (!configured(app, provider)) this.#endApp(org, app);
      }
      const links = this.#db
        .prepare("SELECT DISTINCT app_id, provider FROM app_identity_link WHERE org_id = ?")
        .all(org);
      for (const row of links) {
        const app = row.app_id as AppId;
        const provider = row.provider as string;
        if (configured(app, provider)) continue;
        this.#db
          .prepare("DELETE FROM app_identity_link WHERE org_id = ? AND app_id = ? AND provider = ?")
          .run(org, app, provider);
        this.#audit(org, "app_access.unlink", app, { reason: "provider_unavailable" }, undefined);
      }
    });
    this.#providers.set(org, providers);
  }

  policy({ org, appId }: Publication): AppPolicy {
    return (
      (this.#db
        .prepare("SELECT provider, version FROM app_access_policy WHERE org_id = ? AND app_id = ?")
        .get(org, appId) as AppPolicy | undefined) ?? { provider: null, version: 0 }
    );
  }

  #choices({ org, appId }: Publication) {
    return this.#providers.get(org)?.get(appId) ?? [];
  }

  #owned(identity: Identity, app: AppId) {
    const publication = this.published(identity.orgId, app);
    if (publication && typeof this.#grant(publication, identity.id) === "object") return publication;
  }

  #linked({ org, appId }: Publication, user: string, provider: string) {
    return (
      this.#db
        .prepare("SELECT 1 FROM app_identity_link WHERE org_id = ? AND app_id = ? AND provider = ? AND user_id = ?")
        .get(org, appId, provider, user) !== undefined
    );
  }

  settings(identity: Identity, app: AppId) {
    const publication = this.#owned(identity, app);
    if (!publication) return;
    const { provider } = this.policy(publication);
    const choices = this.#choices(publication);
    return {
      origin: publication.origin,
      alternate: provider !== null,
      active: choices.find(({ key }) => key === provider)?.id ?? null,
      providers: choices.map(({ id, label, key }) => ({
        id,
        label,
        linked: this.#linked(publication, identity.id, key),
      })),
    };
  }

  changePolicy(identity: Identity, app: AppId, id: string | null) {
    return this.#commit(() => {
      const publication = this.#owned(identity, app);
      if (!publication) return false;
      const provider = id === null ? null : this.#choices(publication).find((choice) => choice.id === id);
      if (provider === undefined || (provider && !this.#linked(publication, identity.id, provider.key))) return false;
      const { provider: current } = this.policy(publication);
      if (current === (provider?.key ?? null)) return true;
      this.#advancePolicy(publication, provider?.key ?? null);
      this.#audit(publication.org, "app_access.policy", app, { provider: id }, identity.id);
      return true;
    });
  }

  unlink(identity: Identity, app: AppId, id: string) {
    return this.#commit(() => {
      const publication = this.#owned(identity, app);
      const provider = publication && this.#choices(publication).find((choice) => choice.id === id);
      if (!publication || !provider) return false;
      const { provider: current } = this.policy(publication);
      this.#db
        .prepare("DELETE FROM app_identity_link WHERE org_id = ? AND app_id = ? AND provider = ? AND user_id = ?")
        .run(publication.org, app, provider.key, identity.id);
      this.#advancePolicy(publication, current);
      this.#audit(publication.org, "app_access.unlink", app, { provider: id }, identity.id);
      return true;
    });
  }

  startLink(identity: Identity, app: AppId, id: string, binding: string) {
    const publication = this.#owned(identity, app);
    const provider = publication && this.#choices(publication).find((choice) => choice.id === id);
    if (!publication || !provider || this.#linked(publication, identity.id, provider.key)) return;
    const code = this.#saveLink(publication, {
      user: identity.id,
      provider: provider.key,
      version: this.policy(publication).version,
      binding,
    });
    const url = new URL("/.agos/oidc/link", publication.origin);
    url.searchParams.set("code", code);
    return url.href;
  }

  spendLink(publication: Publication, code: string): LinkAttempt | undefined {
    const row = this.#spendLink(publication, code, null);
    if (row)
      return {
        user: row.user_id as string,
        provider: row.provider as string,
        version: row.version as number,
        binding: row.binding as string,
      };
  }

  verifyLink(publication: Publication, attempt: LinkAttempt, verified: VerifiedSubject) {
    if (!this.#validLink(publication, attempt)) return;
    return this.#saveLink(publication, attempt, verified);
  }

  completeLink(identity: Identity, app: AppId, code: string, binding: string) {
    return transaction(this.#db, () => {
      const publication = this.#owned(identity, app);
      if (!publication) return false;
      const row = this.#spendLink(publication, code, binding, identity.id);
      if (!row || typeof row.issuer !== "string" || typeof row.subject !== "string") return false;
      const provider = this.#choices(publication).find(({ key }) => key === row.provider);
      if (!provider) return false;
      const linked = this.#db
        .prepare(
          "INSERT INTO app_identity_link (org_id, app_id, provider, issuer, subject, user_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        )
        .run(publication.org, app, provider.key, row.issuer, row.subject, identity.id);
      if (!linked.changes) return false;
      this.#audit(publication.org, "app_access.link", app, { provider: provider.id }, identity.id);
      return true;
    });
  }

  #saveLink(publication: Publication, attempt: LinkAttempt, verified?: VerifiedSubject) {
    const code = secret();
    const now = this.#now();
    this.#db.prepare("DELETE FROM app_link_attempt WHERE expires <= ?").run(now);
    this.#db
      .prepare(`INSERT INTO app_link_attempt
      (hash, org_id, publication_id, user_id, provider, version, binding, expires, issuer, subject)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        sha256(code),
        publication.org,
        publication.id,
        attempt.user,
        attempt.provider,
        attempt.version,
        attempt.binding,
        now + 300_000,
        verified?.iss ?? null,
        verified?.sub ?? null,
      );
    return code;
  }

  #spendLink(publication: Publication, code: string, binding: string | null, user: string | null = null) {
    if (!API_TOKEN.test(code)) return;
    const row = this.#db
      .prepare(`DELETE FROM app_link_attempt
      WHERE hash = ? AND org_id = ? AND publication_id = ? AND expires > ?
      AND ((? IS NULL AND subject IS NULL) OR (binding = ? AND user_id = ? AND subject IS NOT NULL))
      RETURNING user_id, provider, version, binding, issuer, subject`)
      .get(sha256(code), publication.org, publication.id, this.#now(), binding, binding, user);
    if (
      row &&
      this.#validLink(publication, {
        user: row.user_id as string,
        provider: row.provider as string,
        version: row.version as number,
      })
    )
      return row;
  }

  #validLink(publication: Publication, attempt: Omit<LinkAttempt, "binding">) {
    return (
      this.route(publication.origin)?.id === publication.id &&
      this.policy(publication).version === attempt.version &&
      this.#choices(publication).some(({ key }) => key === attempt.provider) &&
      typeof this.#grant(publication, attempt.user) === "object"
    );
  }

  #advancePolicy({ org, appId }: Publication, provider: string | null) {
    this.#db
      .prepare(`INSERT INTO app_access_policy (org_id, app_id, provider, version) VALUES (?, ?, ?, 1)
      ON CONFLICT (org_id, app_id) DO UPDATE SET provider = excluded.provider, version = version + 1`)
      .run(org, appId, provider);
    this.#endApp(org, appId);
  }

  #endApp(org: OrgId, app: AppId) {
    for (const { id } of this.#db
      .prepare("SELECT id FROM app_publication WHERE org_id = ? AND app_id = ? AND active = 1")
      .all(org, app)) {
      this.#end(org, { id: id as string, appId: app }, "session_ended");
    }
  }

  signIn(publication: Publication, policy: AppPolicy, verified: VerifiedSubject, ttlMs: number) {
    return transaction(this.#db, () => {
      const current = this.policy(publication);
      if (
        !policy.provider ||
        current.provider !== policy.provider ||
        current.version !== policy.version ||
        this.route(publication.origin)?.id !== publication.id ||
        !this.#choices(publication).some(({ key }) => key === policy.provider)
      )
        return "invalid";
      const link = this.#db
        .prepare(
          "SELECT user_id FROM app_identity_link WHERE org_id = ? AND app_id = ? AND provider = ? AND issuer = ? AND subject = ?",
        )
        .get(publication.org, publication.appId, policy.provider, verified.iss, verified.sub);
      const grant = link ? this.#grant(publication, link.user_id as string) : "invalid";
      return typeof grant === "string" ? grant : this.#openSession(grant, current, ttlMs);
    });
  }

  /** A short-lived code for one browser, redeemable once on one App origin. It grants nothing on the control origin. */
  issueHandoff(identity: Identity, origin: string, binding: string, ttlMs: number): string | undefined {
    const publication = this.route(origin);
    if (!publication || publication.org !== identity.orgId || this.policy(publication).provider !== null)
      return undefined;
    const value = secret();
    this.#db.prepare("DELETE FROM app_handoff WHERE expires <= ?").run(this.#now());
    this.#db
      .prepare(
        "INSERT INTO app_handoff (org_id, hash, publication_id, user_id, binding, expires) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(identity.orgId, sha256(value), publication.id, identity.id, binding, this.#now() + ttlMs);
    return value;
  }

  /** Spends a handoff and, when its user still owns the App, opens an App session bound to this route. */
  redeem(
    origin: string,
    code: string,
    binding: string,
    ttlMs: number,
  ): { value: string; grant: AppGrant } | AppRefusal {
    if (!API_TOKEN.test(code)) return "invalid";
    return transaction(this.#db, () => {
      const handoff = this.#db
        .prepare("DELETE FROM app_handoff WHERE hash = ? RETURNING org_id, publication_id, user_id, binding, expires")
        .get(sha256(code));
      const publication = this.route(origin);
      if (
        !handoff ||
        !publication ||
        handoff.publication_id !== publication.id ||
        handoff.binding !== binding ||
        (handoff.expires as number) <= this.#now()
      ) {
        return "invalid";
      }
      const policy = this.policy(publication);
      if (policy.provider !== null) return "invalid";
      const grant = this.#grant(publication, handoff.user_id as string);
      if (typeof grant === "string") return grant;
      return this.#openSession(grant, policy, ttlMs);
    });
  }

  #openSession(grant: AppGrant, policy: AppPolicy, ttlMs: number) {
    const { publication, identity } = grant;
    const value = secret();
    this.#db.prepare("DELETE FROM app_session WHERE expires <= ?").run(this.#now());
    this.#db
      .prepare(
        "INSERT INTO app_session (org_id, hash, publication_id, user_id, expires, provider, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        publication.org,
        sha256(value),
        publication.id,
        identity.id,
        this.#now() + ttlMs,
        policy.provider,
        policy.version,
      );
    this.#audit(publication.org, "app_session.create", publication.appId, { origin: publication.origin }, identity.id);
    return { value, grant };
  }

  /** Checks one request: a live session for this route, a current publication, and the user owning the App now. */
  authorize(origin: string, value: string | undefined): AppGrant | AppRefusal {
    if (!value || !API_TOKEN.test(value)) return "invalid";
    const session = this.#db
      .prepare(`SELECT s.user_id, s.provider FROM app_session s
      JOIN app_publication p ON p.org_id = s.org_id AND p.id = s.publication_id
      LEFT JOIN app_access_policy policy ON policy.org_id = p.org_id AND policy.app_id = p.app_id
      WHERE s.hash = ? AND s.expires > ? AND p.active = 1 AND p.origin = ?
      AND s.provider IS policy.provider AND s.version = coalesce(policy.version, 0)`)
      .get(sha256(value), this.#now(), origin);
    const publication = session && this.route(origin);
    if (
      publication &&
      session.provider !== null &&
      !this.#choices(publication).some(({ key }) => key === session.provider)
    )
      return "invalid";
    return publication ? this.#grant(publication, session.user_id as string) : "invalid";
  }

  /** When an App session for this route ends, in milliseconds since the epoch, or nothing for one that is not there. */
  sessionExpires(origin: string, value: string): number | undefined {
    if (!API_TOKEN.test(value)) return undefined;
    const row = this.#db
      .prepare(`SELECT s.expires FROM app_session s
      JOIN app_publication p ON p.org_id = s.org_id AND p.id = s.publication_id
      WHERE s.hash = ? AND p.active = 1 AND p.origin = ?`)
      .get(sha256(value), origin);
    return row ? (row.expires as number) : undefined;
  }

  endSession(origin: string, value: string) {
    const publication = this.route(origin);
    if (!publication || !API_TOKEN.test(value)) return;
    transaction(this.#db, () => {
      const ended = this.#db
        .prepare("DELETE FROM app_session WHERE org_id = ? AND publication_id = ? AND hash = ? RETURNING user_id")
        .get(publication.org, publication.id, sha256(value));
      if (ended)
        this.#audit(publication.org, "app_session.end", publication.appId, { origin }, ended.user_id as UserId);
    });
  }

  refused(publication: Publication, reason: string, actor?: UserId) {
    this.#audit(
      publication.org,
      "app_access.refused",
      publication.appId,
      { origin: publication.origin, reason },
      actor,
    );
  }

  #grant(publication: Publication, userId: string): AppGrant | AppRefusal {
    const row = this.#db
      .prepare(`SELECT u.id, u.org_id AS orgId, u.email, u.role, w.owner_id IS u.id AS owner FROM user u
      JOIN app a ON a.org_id = u.org_id AND a.id = ?
      JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
      WHERE u.org_id = ? AND u.id = ?`)
      .get(publication.appId, publication.org, userId);
    if (!row) return "invalid";
    if (row.owner !== 1) return "not_owner";
    const { owner: _, ...identity } = row;
    return { publication, identity: identity as Identity };
  }

  /** Ends App sessions and handoffs of users from any other OIDC provider, so a provider change signs everyone out of every App. */
  trustIssuer(org: OrgId, issuer: string) {
    transaction(this.#db, () => {
      for (const table of ["app_session", "app_handoff"]) {
        this.#db
          .prepare(
            `DELETE FROM ${table} WHERE org_id = ? AND user_id IN (SELECT id FROM user WHERE org_id = ? AND issuer != ?)`,
          )
          .run(org, org, issuer);
      }
    });
  }

  #end(org: OrgId, { id, appId }: Pick<Publication, "id" | "appId">, reason: AppAccessEnd) {
    this.#db.prepare("DELETE FROM app_session WHERE org_id = ? AND publication_id = ?").run(org, id);
    this.#db.prepare("DELETE FROM app_handoff WHERE org_id = ? AND publication_id = ?").run(org, id);
    this.#db.prepare("DELETE FROM app_link_attempt WHERE org_id = ? AND publication_id = ?").run(org, id);
    this.#ends.push([org, appId, reason]);
  }
}
