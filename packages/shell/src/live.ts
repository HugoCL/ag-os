/**
 * The live views of the Apps open in this tab, over one live stream, `GET /shell/api/live`. The stream opens with the
 * first App and closes a moment after the last one leaves. Each `stream` event, the first one and every reconnect, opens
 * every App on that stream again and reloads it, so a reconnect and a first open are the same path.
 *
 * A view that has no live view still works: it just does not refresh. That is the case while the stream reconnects,
 * over a limit (429), and when an open fails. The view route decides whether the person can still see the App. An open
 * that gets no answer in time drops the stream, and the next one opens every view again.
 */

export type LiveHandlers = {
  /** Load the view again through its route, naming `live()`. */
  reload: () => void;
  /** The person lost the App: the kernel ended its live view, or the stream says the session ended. */
  lost: () => void;
};

export type LiveWatch = {
  /** The live view id for the next load, or null while the view has none. */
  live: () => string | null;
  /** The person left the App. */
  stop: () => void;
};

export type LiveDeps = {
  fetch: typeof fetch;
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

type View = LiveHandlers & { appId: string; live: string | null; stopped: boolean };
type Event = { type: string; data: string };

/** How long the stream stays open after the last App leaves, so that going from one App to another keeps it. */
export const lingerMs = 10_000;
/** Retry delays after the stream ends: doubling from the first to the last, and fixed over the limit of streams. */
export const retryMs = { first: 1_000, last: 30_000, limit: 60_000 };
/** How long an open waits for its answer and its body before the stream is dropped. */
export const openTimeoutMs = 10_000;

/** The events of a server-sent stream. A line that starts with a colon is a keepalive. */
export async function* serverEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<Event> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      let type = "message";
      const data: string[] = [];
      for (const line of buffer.slice(0, end).split("\n")) {
        if (line.startsWith("event:")) type = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (data.length) yield { type, data: data.join("\n") };
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
    }
  }
}

function field(data: string, name: string): string | undefined {
  try {
    const value = (JSON.parse(data) as Record<string, unknown>)[name];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function createLiveViews(deps: LiveDeps) {
  const views = new Set<View>();
  let connection: AbortController | null = null;
  let stream: string | null = null;
  let failures = 0;
  let retry: unknown = null;
  let linger: unknown = null;
  /** The opens of each App on each stream, one after another. */
  const queues = new Map<string, Promise<void>>();

  /**
   * Runs an open after the earlier opens of the same App on the same stream. The kernel holds one live view per App on
   * a stream and an open replaces it, so an older open that reached it last would take the place of the newer one.
   * Another stream holds its own live views, so an open stuck on an old stream holds nothing back. A close names its
   * live view, so it needs no place in the queue.
   */
  function serial(on: string | null, appId: string, step: () => Promise<void>) {
    const key = `${on} ${appId}`;
    const before = queues.get(key);
    const run = (before ? before.then(step) : step()).catch(() => {});
    queues.set(key, run);
    void run.finally(() => {
      if (queues.get(key) === run) queues.delete(key);
    });
  }

  function remove(appId: string, live: string) {
    void deps.fetch(`/shell/api/apps/${appId}/live/${live}`, { method: "DELETE", keepalive: true }).catch(() => {});
  }

  function close(view: View) {
    const live = view.live;
    if (!live) return;
    view.live = null;
    remove(view.appId, live);
  }

  function open(view: View) {
    const on = stream;
    serial(on, view.appId, () => opening(view, on));
  }

  /** Sends an open and reads its answer, or answers `timeout` once `openTimeoutMs` passes without its answer or body. */
  async function request(appId: string, on: string | null) {
    const controller = new AbortController();
    // Not `Promise.withResolvers`, which Safari before 17.4 lacks.
    let expire!: (value: "timeout") => void;
    const expired = new Promise<"timeout">((resolve) => {
      expire = resolve;
    });
    const timer = deps.setTimeout(() => {
      // First, so that the timeout wins the race over the failure that the abort causes.
      expire("timeout");
      controller.abort();
    }, openTimeoutMs);
    const exchange = (async () => {
      const response = await deps.fetch(`/shell/api/apps/${appId}/live`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stream: on }),
        signal: controller.signal,
      });
      const id = response.ok ? field(await response.text().catch(() => ""), "live") : undefined;
      return { status: response.status, id };
    })();
    // An exchange that loses the race may still fail later.
    exchange.catch(() => {});
    try {
      return await Promise.race([exchange, expired]);
    } finally {
      deps.clearTimeout(timer);
    }
  }

  async function opening(view: View, on: string | null) {
    // A newer stream opens the view again, and a view that the person left needs none.
    if (on !== stream || view.stopped) return;
    let answer: Awaited<ReturnType<typeof request>>;
    try {
      answer = await request(view.appId, on);
    } catch {
      return;
    }
    if (answer === "timeout") {
      // The open may still reach the kernel and replace a newer live view of the App. The stream goes, and the kernel
      // drops its live views with it. The next stream opens every view again.
      if (on === stream) {
        // At once, so that the opens queued behind this one skip the stream too.
        stream = null;
        connection?.abort();
      }
      return;
    }
    const { status, id } = answer;
    // An open that a newer stream or the person's leaving overtook is dropped. A closed stream took its views along.
    if (on !== stream) return;
    if (view.stopped) {
      if (id) remove(view.appId, id);
      return;
    }
    if (id) {
      view.live = id;
      view.reload();
    } else if (status !== 429) {
      // Over the limit the view keeps working without refresh. Otherwise the view route tells whether access remains.
      view.reload();
    }
  }

  function handle(event: Event) {
    if (event.type === "stream") {
      stream = field(event.data, "id") ?? null;
      failures = 0;
      for (const view of views) open(view);
      return;
    }
    const live = field(event.data, "live");
    const view = live ? [...views].find((candidate) => candidate.live === live) : undefined;
    if (!view) return;
    if (event.type === "stale") view.reload();
    else if (event.type === "ended") {
      view.live = null;
      views.delete(view);
      view.lost();
    }
  }

  async function connect(controller: AbortController) {
    let status = 0;
    try {
      const response = await deps.fetch("/shell/api/live", {
        headers: { Accept: "text/event-stream" },
        cache: "no-store",
        signal: controller.signal,
      });
      status = response.status;
      if (response.ok && response.body) {
        for await (const event of serverEvents(response.body)) handle(event);
      }
    } catch {
      // A network error or an abort ends the stream like a close does.
    }
    if (connection !== controller) return;
    connection = null;
    stream = null;
    // The kernel drops the live views of a closed stream. The views keep their last render until the next stream.
    for (const view of views) view.live = null;
    if (status === 401) {
      // The session ended. Every App of the tab closes, as an `ended` would close it.
      for (const view of [...views]) {
        views.delete(view);
        view.lost();
      }
      return;
    }
    if (!views.size) return;
    const delay = status === 429 ? retryMs.limit : Math.min(retryMs.first * 2 ** failures, retryMs.last);
    failures++;
    retry = deps.setTimeout(() => {
      retry = null;
      start();
    }, delay);
  }

  function start() {
    if (connection || retry !== null || !views.size) return;
    connection = new AbortController();
    void connect(connection);
  }

  function shutdown() {
    linger = null;
    if (views.size) return;
    if (retry !== null) deps.clearTimeout(retry);
    retry = null;
    const current = connection;
    connection = null;
    stream = null;
    current?.abort();
  }

  return {
    watch(appId: string, handlers: LiveHandlers): LiveWatch {
      const view: View = { ...handlers, appId, live: null, stopped: false };
      views.add(view);
      if (linger !== null) deps.clearTimeout(linger);
      linger = null;
      if (stream) open(view);
      else start();
      return {
        live: () => view.live,
        stop: () => {
          if (view.stopped) return;
          view.stopped = true;
          views.delete(view);
          close(view);
          if (!views.size && linger === null) linger = deps.setTimeout(shutdown, lingerMs);
        },
      };
    },
  };
}

export type LoadTimers = Pick<LiveDeps, "setTimeout" | "clearTimeout">;

const globalTimers: LoadTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The live views of this tab. */
export const liveViews = createLiveViews({ fetch: (...args) => fetch(...args), ...globalTimers });

/**
 * How long a reload that the live view asks for waits after a failed load: doubling per failed load in a row, from the
 * first to the last. A view whose render keeps failing would otherwise reload at once for as long as the tab stays
 * open. It still tries again at the last wait, so that a change is shown once the render works.
 */
export const staleWaitMs = { first: 1_000, last: 60_000 };

/**
 * Runs `load` one at a time. A call during a load queues one more, so the last load always follows the last change.
 * `load` shows its own errors and resolves whether it worked. A load that fails still runs the one queued during it.
 * The queue stops once `mounted` says the view is gone.
 *
 * `now` is a load that the person started, and it never waits. `stale` is one that the live view asked for. After a
 * failed load it waits. The change stays pending until a load that starts after it works, so a failed load waits again.
 */
export function serialLoads(load: () => Promise<boolean>, mounted: () => boolean, timers: LoadTimers = globalTimers) {
  let loading = false;
  /** The person asked for a load during one. */
  let again = false;
  /** A change that no load since has shown. */
  let pending = false;
  let failures = 0;
  let wait: unknown = null;

  async function run() {
    // A load that starts now reads the change that the wait was for.
    if (wait !== null) timers.clearTimeout(wait);
    wait = null;
    loading = true;
    do {
      again = false;
      const covers = pending;
      pending = false;
      // A load that fails has shown its error, but not the change it was for.
      const ok = await load().catch(() => false);
      failures = ok ? 0 : failures + 1;
      if (!ok && covers) pending = true;
    } while ((again || (pending && !failures)) && mounted());
    loading = false;
    again = false;
    if (pending && mounted()) later();
  }

  function later() {
    if (wait !== null) return;
    wait = timers.setTimeout(
      () => {
        wait = null;
        if (mounted()) void run();
      },
      Math.min(staleWaitMs.first * 2 ** (failures - 1), staleWaitMs.last),
    );
  }

  return {
    async now() {
      if (loading) again = true;
      else await run();
    },
    stale() {
      pending = true;
      if (loading) return;
      if (failures) later();
      else void run();
    },
  };
}

/**
 * Whether an answer of the view route means the person lost the App: the session ended (401), the App was published (a
 * bare 403), or access ended (404). A 403 that names a refusal is an ordinary failure. Every load of a view follows an
 * access check that let the person in, so a loss closes the view from the first load on, and it is never retried.
 */
export async function lostAccess(response: Response) {
  if (response.status === 401 || response.status === 404) return true;
  if (response.status !== 403) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code !== "string";
}
