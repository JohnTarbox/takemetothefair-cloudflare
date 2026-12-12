/*
 * OPE-1341 — service worker for the snap capture page (/admin/snap).
 *
 * Its one job is the offline queue: shots the page saved to IndexedDB are
 * uploaded here, on a Background Sync event, on an explicit "flush" message from
 * the page (on open, on `online`, on becoming visible, after each shot, on a
 * backoff timer while shots wait, and on "Send now" — OPE-1781), and never deleted until the
 * server has confirmed them. The server is idempotent on `clientId`, so a shot
 * uploaded twice (sync racing the page, a lost response) still makes ONE row.
 *
 * Plain JS on purpose: a service worker is served as a static file and is not
 * bundled. The IndexedDB layout is shared with src/app/admin/snap/snap-queue.ts —
 * keep DB_NAME / STORE / the record shape in sync with it.
 */
const DB_NAME = "snap-queue";
const DB_VERSION = 1;
const STORE = "shots";
const SYNC_TAG = "snap-flush";
const UPLOAD_URL = "/api/admin/snap/upload";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE))
        db.createObjectStore(STORE, { keyPath: "clientId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out && "result" in out ? out.result : undefined);
    t.onerror = () => reject(t.error);
  });
}

async function notify(message) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  for (const c of clients) c.postMessage(message);
}

/** OPE-1781 — an upload that has not answered in this long is treated as failed, so
 *  one hung request can never hold the queue (the old fetch had no timeout). */
const UPLOAD_TIMEOUT_MS = 60000;

/** True for a status the server will never accept for THIS shot (park it, don't retry). */
function isPermanentReject(status) {
  return (
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429 &&
    status !== 401 &&
    status !== 403
  );
}

/**
 * OPE-1781 — one pass over the queue, storage- and network-agnostic so it can be
 * tested without IndexedDB. Oldest first. A shot that fails transiently is
 * marked (`lastError`, `lastTryAt`, `tries`) and the pass MOVES ON: one bad shot
 * no longer blocks the ones behind it (the old loop stopped at the first
 * failure). Only a server-confirmed upload deletes a shot; a permanent 4xx parks
 * it as rejected; 401/403 stops the pass (every shot would fail the same way).
 *
 * io: { list(), put(shot), del(clientId), upload(shot) → {ok,status}, notify(msg), now() }
 * Resolves to { remaining, lastError }.
 */
async function flushCore(io) {
  const shots = ((await io.list()) || []).filter((x) => !x.rejectedStatus);
  shots.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  let remaining = shots.length;
  let lastError = null;
  for (const shot of shots) {
    let res = null;
    let error = null;
    try {
      res = await io.upload(shot);
    } catch (err) {
      error = String((err && err.message) || err);
    }
    if (res && res.ok) {
      // ONLY a confirmed upload leaves the queue.
      await io.del(shot.clientId);
      remaining -= 1;
      await io.notify({ type: "snap-uploaded", clientId: shot.clientId });
      continue;
    }
    if (res && (res.status === 401 || res.status === 403)) {
      lastError = `signed out (HTTP ${res.status})`;
      await io.put({ ...shot, lastError, lastTryAt: io.now(), tries: (shot.tries || 0) + 1 });
      await io.notify({ type: "snap-auth-required" });
      break;
    }
    if (res && isPermanentReject(res.status)) {
      // The server refused THIS shot (bad type, too big). Retrying cannot fix it,
      // and it must not block the rest — but it is NOT deleted: it is parked,
      // shown on the page as rejected, and only a person removes it.
      await io.put({ ...shot, rejectedStatus: res.status });
      remaining -= 1;
      await io.notify({ type: "snap-rejected", clientId: shot.clientId, status: res.status });
      continue;
    }
    // Network error, timeout, 5xx, 408, 429: transient. Mark it and move on.
    lastError = error ? `no connection (${error})` : `HTTP ${res.status}`;
    await io.put({ ...shot, lastError, lastTryAt: io.now(), tries: (shot.tries || 0) + 1 });
    await io.notify({ type: "snap-upload-error", clientId: shot.clientId, error: lastError });
  }
  await io.notify({ type: "snap-queue", remaining, lastError });
  return { remaining, lastError };
}
// Exposed for the unit test, which loads this file in a sandbox.
self.snapFlushCore = flushCore;

async function uploadShot(shot) {
  const form = new FormData();
  form.set("file", shot.blob, shot.fileName || "snap.jpg");
  form.set("meta", JSON.stringify(shot.meta));
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), UPLOAD_TIMEOUT_MS) : null;
  try {
    return await fetch(UPLOAD_URL, {
      method: "POST",
      body: form,
      credentials: "same-origin",
      signal: ctl ? ctl.signal : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let flushing = null;

/** Upload every queued shot, oldest first. Resolves to the number still queued. */
function flush() {
  if (flushing) return flushing;
  flushing = (async () => {
    const db = await openDb();
    try {
      const { remaining } = await flushCore({
        list: () => tx(db, "readonly", (s) => s.getAll()),
        put: (shot) => tx(db, "readwrite", (s) => s.put(shot)),
        del: (id) => tx(db, "readwrite", (s) => s.delete(id)),
        upload: uploadShot,
        notify,
        now: () => Date.now(),
      });
      return remaining;
    } finally {
      db.close();
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

self.addEventListener("sync", (event) => {
  if (event.tag === SYNC_TAG) {
    // A rejection here asks the browser to retry the sync later with backoff.
    event.waitUntil(
      flush().then((remaining) => {
        if (remaining > 0) throw new Error(`${remaining} snaps still queued`);
      })
    );
  }
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "snap-flush") event.waitUntil(flush());
});
