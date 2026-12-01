import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppId, Identity, JsonValue, OrgId, UserId } from "@ag-os/protocol";
import { type ChangeSet, meets } from "./change-sets.ts";
import type { AccessDecision } from "./store.ts";

/** The starting limits of ADR 0020. Over one, the route answers 429 and the view still works without refresh. */
export type LiveLimits = { perUser: number; perApp: number; perKernel: number; streamsPerUser: number };
export const LIVE_LIMITS: LiveLimits = { perUser: 10, perApp: 100, perKernel: 2_000, streamsPerUser: 4 };
/** How long the hub waits after the first write that meets a live view, so that a burst of writes is one push. */
export const LIVE_WINDOW_MS = 100;
/** How often the hub asks the decision again for every live view, to catch access that lapsed with no kernel event. */
export const LIVE_RECHECK_MS = 60_000;
/** How often the hub asks whether the session of each stream is still active. Expiry has no event. */
export const LIVE_SESSION_SWEEP_MS = 5_000;

/** Why a person lost a live view. The browser shows one text for all of them, and the audit log keeps the reason. */
export type LiveLossReason =
  | "session_ended"
  | "signed_out"
  | "published"
  | "access_lost"
  // The causes of read-through sharing 04, 05, and 06 and of the growth helper of live-apps 07 pass these.
  | "revoked"
  | "share_ended"
  | "level_changed"
  | "requirements_changed"
  | "unpublished";

/** Why a live view ended. Only a loss of access is pushed to the browser, as `ended`. The others are in the audit log. */
export type LiveEndReason = LiveLossReason | "disconnected" | "closed" | "replaced" | "kernel_stopped";

/** What the hub pushes to a stream. A push carries no App data and no sequence. */
export type LiveEvent = { type: "stale"; live: string } | { type: "ended"; live: string; reason: LiveLossReason };

/**
 * Where a stream's events go. `send` may throw when the connection is gone, and the hub then closes the stream.
 * `sessionActive` asks about the session that opened the stream, and `sessionExpires` is when that session ends, in
 * milliseconds since the epoch. The hub ends the stream at that moment, with no write and no sweep.
 */
export type LiveSink = {
  send(event: LiveEvent): void;
  close(): void;
  sessionActive(): boolean;
  sessionExpires?: number | undefined;
};

/**
 * Who may use a stream: the session that opened it, the surface that serves it, and its origin.
 * A Gateway stream also names its App, so one that has no view yet still ends with that App.
 */
export type LiveBinding = { session: string; surface: "shell" | "gateway"; origin: string; app?: AppId };

/** The change sequences that a render of an App can depend on: its own and those of each resource it holds a grant to. */
export type ChangeSequences = { app: number; resources: ReadonlyMap<string, number> };

/** One render of the view of a live view. It ends once, with `finish` or `fail`. */
export type LiveRender = {
  /** The read set of the render replaces the one of the live view. */
  finish(reads: ChangeSet): void;
  /** The render failed or was refused. The live view keeps its read set. */
  fail(): void;
};

/** Ends the live views of an App, of one person in an App, or of one session. */
export type LiveEndTarget = { org: OrgId; app: AppId; user?: UserId } | { session: string };

export type LiveHubOptions = {
  audit: (
    org: OrgId,
    kind: "live_view.start" | "live_view.end",
    subject: string,
    detail: JsonValue,
    actor: UserId,
  ) => void;
  sequences: (org: OrgId, app: AppId) => ChangeSequences;
  limits?: Partial<LiveLimits>;
  windowMs?: number;
  recheckMs?: number;
  sweepMs?: number;
};

type Stream = {
  id: string;
  user: Identity;
  binding: LiveBinding;
  sink: LiveSink;
  views: Map<string, View>;
  /** Ends the stream when its session reaches its deadline. */
  expiry: NodeJS.Timeout | undefined;
};

type View = {
  id: string;
  stream: Stream;
  app: AppId;
  decide: () => AccessDecision;
  /** The read set of the last render. Until one ends, the whole App. */
  reads: ChangeSet;
  /** The resources that the App held a grant to at the last render start, grant change, or open of the live view. */
  granted: ReadonlySet<string>;
  /** A write met the read set and no push has settled it. */
  marked: boolean;
  timer: NodeJS.Timeout | undefined;
  /** The renders in flight. A view holds its push while one runs. */
  rendering: number;
  started: number;
  applied: number;
};

/** The shape of a stream id and of a live view id, as the routes take them. */
export const STREAM_ID = /^[A-Za-z0-9_-]{43}$/;
export const LIVE_VIEW_ID = /^[0-9a-f-]{36}$/;
const KEEPALIVE_MS = 25_000;
/** A stream whose browser reads slower than this many bytes behind is closed. Its events are a few dozen bytes each. */
const MAX_BACKLOG = 65_536;

/**
 * One server-sent event of a live stream, `GET /shell/api/live` in the Shell and `GET /.agos/live` on an App origin.
 * The name is the kind of event and the data is one JSON object.
 *
 *     event: stream    data: {"id":"<stream id>"}                    first event, on each connection
 *     event: stale     data: {"live":"<live view id>"}               reload that view through its route
 *     event: ended     data: {"live":"<live view id>","reason":"..."}  the view is gone: show the loss of access
 *
 * A push carries no App data and no sequence. `ended` means the person lost the view: the reason is one of
 * `LiveLossReason`, and the browser shows the same text, "Ya no tienes acceso a esta app.", for every one of them.
 * A line that starts with a colon is a keepalive. After the `ended` events of a session that ended, the server closes
 * the stream. A kernel that stops sends no `ended`: it closes the stream, and the browser reconnects.
 */
function liveFrame(event: LiveEvent | { type: "stream"; id: string }): string {
  const data =
    event.type === "stream"
      ? { id: event.id }
      : event.type === "stale"
        ? { live: event.live }
        : { live: event.live, reason: event.reason };
  return `event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Opens a stream of the hub for a person and serves it as server-sent events on `response`. It answers what the hub
 * refused, `closed` or `limit`, for the route to answer in its own words, and nothing once the stream is open.
 */
export function serveLiveStream(
  hub: LiveHub,
  request: IncomingMessage,
  response: ServerResponse,
  user: Identity,
  binding: LiveBinding,
  session: Pick<LiveSink, "sessionActive" | "sessionExpires">,
): "closed" | "limit" | undefined {
  const opened = hub.openStream(user, binding, {
    send(event) {
      if (response.destroyed || response.writableEnded) throw new Error("La conexión ya no está abierta.");
      response.write(liveFrame(event));
      if (response.writableLength > MAX_BACKLOG) {
        response.destroy();
        throw new Error("El navegador no lee los eventos.");
      }
    },
    close: () => response.end(),
    sessionActive: session.sessionActive,
    sessionExpires: session.sessionExpires,
  });
  if (typeof opened === "string") return opened;
  request.socket.setTimeout(0);
  response.on("error", () => {});
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Accel-Buffering": "no",
  });
  response.write(liveFrame({ type: "stream", id: opened.id }));
  const keepalive = setInterval(() => {
    if (!response.destroyed && !response.writableEnded) response.write(": keepalive\n\n");
  }, KEEPALIVE_MS).unref();
  response.once("close", () => {
    clearInterval(keepalive);
    hub.closeStream(opened.id);
  });
}

/** The longest delay that `setTimeout` takes. A session lasts at most a day. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** A stream ends with an `ended` event for each live view and its connection closed, or because it is already gone. */
const TOLD = { notify: true, close: true };
const GONE = { notify: false, close: false };

const sameBinding = (a: LiveBinding, b: LiveBinding) =>
  a.session === b.session && a.surface === b.surface && a.origin === b.origin && a.app === b.app;

function sameSequences(before: ChangeSequences, after: ChangeSequences) {
  if (before.app !== after.app || before.resources.size !== after.resources.size) return false;
  for (const [id, value] of before.resources) {
    if (after.resources.get(id) !== value) return false;
  }
  return true;
}

/**
 * Whether a write set reaches the read set of a live view. A write of another App reaches it only through a resource
 * that the App holds a grant to now: a whole-App read set stands for any such resource, and an exact one may name a
 * resource whose grant ended after its render. A grant or a revoke is a write of the App itself, so it refreshes the
 * view and its grants are taken again then.
 */
function reaches(write: ChangeSet, view: View) {
  if (write.appId === view.app) return meets(write, view.reads);
  const granted = write.entries.filter((entry) => "resourceId" in entry && view.granted.has(entry.resourceId));
  return granted.length > 0 && meets({ ...write, entries: granted }, view.reads);
}

/** A Gateway stream that serves this App for this person. An empty one matches on the App it was opened for. */
function gatewayOf(stream: Stream, target: { org: OrgId; app: AppId; user?: UserId }) {
  if (stream.binding.surface !== "gateway" || stream.user.orgId !== target.org) return false;
  if (target.user !== undefined && stream.user.id !== target.user) return false;
  if (stream.binding.app === target.app) return true;
  for (const view of stream.views.values()) if (view.app === target.app) return true;
  return false;
}

function reasonOf(decision: Extract<AccessDecision, { status: "denied" }>): LiveLossReason {
  switch (decision.code) {
    case "session":
      return "session_ended";
    case "published":
      return "published";
    default:
      return "access_lost";
  }
}

/**
 * The live views of the kernel, in memory. A live view is one person's subscription to one App's view. It belongs to a
 * stream, which is one server-sent connection of one browser tab, and the stream belongs to the session that opened it.
 *
 * A committed write set that meets the read set of a live view starts a window. When the window closes, the hub checks
 * the session and asks the decision again, and then pushes `stale`. The browser reloads the view through its route.
 */
export class LiveHub {
  #options: LiveHubOptions;
  #limits: LiveLimits;
  #streams = new Map<string, Stream>();
  #views = new Map<string, View>();
  #streamsOf = new Map<string, number>();
  #viewsOf = new Map<string, number>();
  #viewsOfApp = new Map<string, number>();
  #closed = false;
  #sweep: NodeJS.Timeout | undefined;
  #recheck: NodeJS.Timeout | undefined;

  constructor(options: LiveHubOptions) {
    this.#options = options;
    this.#limits = { ...LIVE_LIMITS, ...options.limits };
  }

  /** How many streams and live views the hub holds. */
  stats() {
    return { streams: this.#streams.size, views: this.#views.size };
  }

  /** Opens a stream for a person. The id is random and works only for the session, surface, and origin that opened it. */
  openStream(user: Identity, binding: LiveBinding, sink: LiveSink): { id: string } | "limit" | "closed" {
    if (this.#closed) return "closed";
    const person = `${user.orgId}:${user.id}`;
    if ((this.#streamsOf.get(person) ?? 0) >= this.#limits.streamsPerUser) return "limit";
    const id = randomBytes(32).toString("base64url");
    const stream: Stream = { id, user, binding: { ...binding }, sink, views: new Map(), expiry: undefined };
    const expires = sink.sessionExpires;
    if (expires !== undefined) {
      const arm = () => {
        const delay = Math.min(Math.max(expires - Date.now(), 0), MAX_DELAY_MS);
        stream.expiry = setTimeout(() => {
          // A timer may fire a moment early. The sweep stays the backstop for a session that ends any other way.
          if (!this.#sessionActive(stream)) this.#endStream(stream, "session_ended", TOLD);
          else if (Date.now() < expires && this.#streams.get(stream.id) === stream) arm();
        }, delay).unref();
      };
      arm();
    }
    this.#streams.set(id, stream);
    this.#streamsOf.set(person, (this.#streamsOf.get(person) ?? 0) + 1);
    this.#startTimers();
    return { id };
  }

  /** The connection of a stream closed. Its live views end with no event, because nobody is there to get one. */
  closeStream(id: string): void {
    const stream = this.#streams.get(id);
    if (stream) this.#endStream(stream, "disconnected", GONE);
  }

  /**
   * Opens a live view on a stream. `decide` is the decision of the route that serves the view, and the hub asks it
   * again before each push. A stream that is not this person's, from this session, on this surface answers
   * `not_found`, whether it exists or not. One stream holds one live view of an App, so opening it again replaces it.
   */
  openView(
    streamId: string,
    user: Identity,
    binding: LiveBinding,
    app: AppId,
    decide: () => AccessDecision,
  ): { id: string } | "not_found" | "limit" {
    const stream = this.#streams.get(streamId);
    if (
      !stream ||
      stream.user.id !== user.id ||
      stream.user.orgId !== user.orgId ||
      !sameBinding(stream.binding, binding)
    ) {
      return "not_found";
    }
    const person = `${user.orgId}:${user.id}`;
    const key = `${user.orgId}:${app}`;
    const replaced = [...stream.views.values()].find((view) => view.app === app);
    const spare = replaced ? 1 : 0;
    if (
      (this.#viewsOf.get(person) ?? 0) - spare >= this.#limits.perUser ||
      (this.#viewsOfApp.get(key) ?? 0) - spare >= this.#limits.perApp ||
      this.#views.size - spare >= this.#limits.perKernel
    ) {
      return "limit";
    }
    const granted = this.#granted(user.orgId, app) ?? new Set<string>();
    const id = randomUUID();
    this.#options.audit(user.orgId, "live_view.start", id, { appId: app }, user.id);
    if (replaced) this.#endView(replaced, "replaced", false);
    const view: View = {
      id,
      stream,
      app,
      decide,
      reads: { orgId: user.orgId, appId: app, entries: [{ kind: "app" }] },
      granted,
      marked: false,
      timer: undefined,
      rendering: 0,
      started: 0,
      applied: 0,
    };
    stream.views.set(id, view);
    this.#views.set(id, view);
    this.#viewsOf.set(person, (this.#viewsOf.get(person) ?? 0) + 1);
    this.#viewsOfApp.set(key, (this.#viewsOfApp.get(key) ?? 0) + 1);
    return { id };
  }

  /** The person closes a live view, as the browser does when it leaves the App. Another session cannot. */
  closeView(id: string, binding: LiveBinding): boolean {
    const view = this.#views.get(id);
    if (!view || !sameBinding(view.stream.binding, binding)) return false;
    this.#endView(view, "closed", false);
    return true;
  }

  /**
   * A render of the view of a live view is about to read. The hub records the change sequences that it can depend on.
   * It answers nothing for an id that this session did not open for this App, and the view then loads without refresh.
   */
  beginRender(id: string, binding: LiveBinding, org: OrgId, app: AppId): LiveRender | undefined {
    const view = this.#views.get(id);
    if (!view || view.app !== app || view.stream.user.orgId !== org || !sameBinding(view.stream.binding, binding)) {
      return undefined;
    }
    let before: ChangeSequences;
    try {
      before = this.#options.sequences(org, app);
    } catch {
      return undefined;
    }
    view.granted = new Set(before.resources.keys());
    const number = ++view.started;
    view.rendering++;
    let done = false;
    const settle = () => {
      done = true;
      view.rendering--;
      return this.#views.get(id) === view;
    };
    return {
      finish: (reads) => {
        if (done || !settle()) return;
        // A render that a newer one overtook settles nothing, but a write that it held must still push.
        if (number < view.applied) {
          if (view.marked && view.rendering === 0) this.#schedule(view);
          return;
        }
        view.reads = reads;
        view.applied = number;
        // The render saw every write that committed before it started, so the marks it settles are its own.
        let moved = true;
        try {
          moved = !sameSequences(before, this.#options.sequences(org, app));
        } catch {}
        if (view.rendering === 0) this.#unmark(view);
        if (moved) this.#push(view);
      },
      fail: () => {
        if (done || !settle()) return;
        if (view.marked && view.rendering === 0) this.#schedule(view);
      },
    };
  }

  /**
   * A write set committed. Each live view whose last render read something it changed starts its window. A write to the
   * whole App may be a grant or a revoke, so the live views of that App take its grants again: the reload that it pushes
   * may fail before its render starts. The write set does not tell a grant from other writes to the whole App, so the
   * grants are looked up once per write, for all the live views of the App, whether the lookup works or not.
   */
  written(writeSet: ChangeSet): void {
    const { orgId, appId } = writeSet;
    const lifecycle = writeSet.entries.some(({ kind }) => kind === "app");
    let granted: { now: ReadonlySet<string> | undefined } | undefined;
    for (const view of this.#views.values()) {
      if (lifecycle && view.app === appId && view.stream.user.orgId === orgId) {
        granted ??= { now: this.#granted(orgId, appId) };
        if (granted.now) view.granted = granted.now;
      }
      if (!reaches(writeSet, view)) continue;
      view.marked = true;
      if (view.rendering === 0) this.#schedule(view);
    }
  }

  /**
   * Ends live views at once, with no wait for a write: those of an App, those of one person in an App, or those of one
   * session. A Gateway stream of that App closes too, including one that has no view yet: the browser gets `ended`
   * for each view, the connection closes, and the person's stream slot is released. A Shell stream stays open for the
   * person's other Apps. A revoke, the end of a share, a level change, a requirement bump, a publish, the end of a
   * session, a logout, and a change of workspace owner call it. It answers how many live views it ended.
   */
  end(target: LiveEndTarget, reason: LiveLossReason): number {
    let ended = 0;
    if ("session" in target) {
      for (const stream of [...this.#streams.values()]) {
        if (stream.binding.session !== target.session) continue;
        ended += stream.views.size;
        this.#endStream(stream, reason, TOLD);
      }
      return ended;
    }
    for (const stream of [...this.#streams.values()]) {
      if (!gatewayOf(stream, target)) continue;
      ended += stream.views.size;
      this.#endStream(stream, reason, TOLD);
    }
    for (const view of [...this.#views.values()]) {
      if (view.app !== target.app || view.stream.user.orgId !== target.org) continue;
      if (target.user !== undefined && view.stream.user.id !== target.user) continue;
      this.#endView(view, reason, true);
      ended++;
    }
    return ended;
  }

  /**
   * Ends every stream with no event and refuses new ones, so that a server that stops can close its connections. A
   * browser that loses its stream reconnects, opens its live views again, and reloads each view.
   */
  close(): void {
    this.#closed = true;
    for (const stream of [...this.#streams.values()])
      this.#endStream(stream, "kernel_stopped", { notify: false, close: true });
    this.#stopTimers();
  }

  /** The resources that an App holds a grant to now, or nothing when the store cannot say. */
  #granted(org: OrgId, app: AppId): ReadonlySet<string> | undefined {
    try {
      return new Set(this.#options.sequences(org, app).resources.keys());
    } catch {
      return undefined;
    }
  }

  #unmark(view: View) {
    view.marked = false;
    clearTimeout(view.timer);
    view.timer = undefined;
  }

  #schedule(view: View) {
    if (view.timer) return;
    view.timer = setTimeout(() => {
      view.timer = undefined;
      // A render in flight settles the mark when it ends.
      if (view.rendering === 0 && this.#views.get(view.id) === view) this.#push(view);
    }, this.#options.windowMs ?? LIVE_WINDOW_MS);
    view.timer.unref();
  }

  /**
   * Checks the session and the decision, and pushes `stale` or ends the live view. A Gateway stream that lost access
   * sends nothing here: the commit that took the access already ended it, and a session that ended out of band waits
   * for the expiry timer, the sweep, or the recheck. Sending `ended` from this push would tell the browser that a
   * write just happened.
   */
  #push(view: View) {
    this.#unmark(view);
    const stream = view.stream;
    if (!this.#sessionActive(stream)) {
      if (stream.binding.surface === "gateway") return;
      return this.#endStream(stream, "session_ended", TOLD);
    }
    const lapsed = this.#lapse(view);
    if (lapsed) {
      if (stream.binding.surface === "gateway") return;
      return this.#endView(view, lapsed, true);
    }
    this.#send(stream, { type: "stale", live: view.id });
  }

  /** The reason that a live view lost access, or nothing. A decision that throws denies. */
  #lapse(view: View): LiveLossReason | undefined {
    try {
      const decision = view.decide();
      return decision.status === "denied" ? reasonOf(decision) : undefined;
    } catch {
      return "access_lost";
    }
  }

  #sessionActive(stream: Stream) {
    try {
      return stream.sink.sessionActive();
    } catch {
      return false;
    }
  }

  #send(stream: Stream, event: LiveEvent) {
    try {
      stream.sink.send(event);
    } catch {
      if (this.#streams.has(stream.id)) this.#endStream(stream, "disconnected", GONE);
    }
  }

  #endView(view: View, reason: LiveEndReason, notify: boolean) {
    if (this.#views.get(view.id) !== view) return;
    const { stream } = view;
    clearTimeout(view.timer);
    view.timer = undefined;
    this.#views.delete(view.id);
    stream.views.delete(view.id);
    const { orgId, id: userId } = stream.user;
    this.#decrement(this.#viewsOf, `${orgId}:${userId}`);
    this.#decrement(this.#viewsOfApp, `${orgId}:${view.app}`);
    // Only a loss of access reaches `end` and `#push`, so a notified reason is a LiveLossReason.
    if (notify) this.#send(stream, { type: "ended", live: view.id, reason: reason as LiveLossReason });
    try {
      this.#options.audit(orgId, "live_view.end", view.id, { appId: view.app, reason }, userId);
    } catch {
      console.error("No se pudo registrar el fin de una vista en vivo.");
    }
  }

  #endStream(stream: Stream, reason: LiveEndReason, { notify, close }: { notify: boolean; close: boolean }) {
    if (this.#streams.get(stream.id) !== stream) return;
    // Out of the table first, so that a sink that throws while it gets the events cannot end the stream twice.
    this.#streams.delete(stream.id);
    clearTimeout(stream.expiry);
    this.#decrement(this.#streamsOf, `${stream.user.orgId}:${stream.user.id}`);
    for (const view of [...stream.views.values()]) this.#endView(view, reason, notify);
    if (close) {
      try {
        stream.sink.close();
      } catch {}
    }
    if (this.#streams.size === 0) this.#stopTimers();
  }

  #decrement(counts: Map<string, number>, key: string) {
    const left = (counts.get(key) ?? 0) - 1;
    if (left > 0) counts.set(key, left);
    else counts.delete(key);
  }

  #startTimers() {
    this.#sweep ??= setInterval(() => {
      for (const stream of [...this.#streams.values()]) {
        if (!this.#sessionActive(stream)) this.#endStream(stream, "session_ended", TOLD);
      }
    }, this.#options.sweepMs ?? LIVE_SESSION_SWEEP_MS).unref();
    this.#recheck ??= setInterval(() => {
      for (const view of [...this.#views.values()]) {
        if (!this.#views.has(view.id)) continue;
        const lapsed = this.#sessionActive(view.stream) ? this.#lapse(view) : "session_ended";
        if (!lapsed) continue;
        // A Gateway stream is one App, so losing it closes the connection. A Shell stream keeps the person's other Apps.
        if (lapsed === "session_ended" || view.stream.binding.surface === "gateway")
          this.#endStream(view.stream, lapsed, TOLD);
        else this.#endView(view, lapsed, true);
      }
    }, this.#options.recheckMs ?? LIVE_RECHECK_MS).unref();
  }

  #stopTimers() {
    clearInterval(this.#sweep);
    clearInterval(this.#recheck);
    this.#sweep = undefined;
    this.#recheck = undefined;
  }
}
