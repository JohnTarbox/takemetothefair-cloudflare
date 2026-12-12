/**
 * OPE-1341 — the snap page's offline queue and image prep (browser only).
 *
 * The IndexedDB layout is shared with the service worker (public/snap-sw.js),
 * which does the uploading: DB "snap-queue" v1, store "shots", keyPath
 * "clientId". Keep the two in sync.
 */

export const SNAP_DB = "snap-queue";
const SNAP_DB_VERSION = 1;
const STORE = "shots";
export const SNAP_SYNC_TAG = "snap-flush";

/** Long edge and quality: the recipe proven 17/17 on 2026-09-12. */
const MAX_EDGE = 2000;
const JPEG_QUALITY = 0.85;
const THUMB_EDGE = 160;

export interface SnapMeta {
  clientId: string;
  capturedAt: string;
  latitude: number | null;
  longitude: number | null;
  accuracyM: number | null;
  takenOnLocalDate: string;
  eventId: string | null;
  eventSlug: string | null;
  /**
   * OPE-1697 — how the fair was chosen: "picked" (tapped), "auto_single" (the
   * only fair close by), "server" ("Let the server decide"), or null (nothing
   * chosen). The server's auto-write guard trusts only "picked" when the
   * location is near more than one fair.
   */
  eventChoice: "picked" | "auto_single" | "server" | null;
  note: string | null;
  /** OPE-1705 slice 3 — "No fair: vendor card only". Optional: absent on a shot queued by an older build. */
  noFair?: boolean;
  /** OPE-1705 slice 3 — the "Add as vendor" box at the shutter. */
  addAsVendor?: boolean;
  /** OPE-1705 slice 3 — "Met them at…" (No fair only); null = none. */
  metAtEventId?: string | null;
}

export interface QueuedShot {
  clientId: string;
  blob: Blob;
  fileName: string;
  meta: SnapMeta;
  thumb: string;
  createdAt: number;
  /** Set by the service worker when the server refused the shot (4xx). */
  rejectedStatus?: number;
  /** OPE-1781 — set by the service worker on a transient failure: why, when, how many tries. */
  lastError?: string;
  lastTryAt?: number;
  tries?: number;
}

/**
 * OPE-1781 — how long the page waits before asking the worker to retry, given
 * how many retries in a row have failed. 30 s, doubling, capped at 5 min, and it
 * never gives up while a shot is still on the phone (Background Sync does: Chrome
 * abandons a sync after a few failed attempts, which is how photos sat for 8 h).
 */
export const RETRY_BASE_MS = 30_000;
export const RETRY_MAX_MS = 5 * 60_000;
export function retryDelayMs(failStreak: number): number {
  const n = Math.max(0, Math.min(20, Math.floor(failStreak)));
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** n);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SNAP_DB, SNAP_DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: "clientId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        t.oncomplete = () => {
          db.close();
          resolve(req ? req.result : undefined);
        };
        t.onerror = () => {
          db.close();
          reject(t.error);
        };
      })
  );
}

export const queue = {
  put: (shot: QueuedShot) => run("readwrite", (s) => s.put(shot)),
  remove: (clientId: string) => run("readwrite", (s) => s.delete(clientId)),
  all: async () => ((await run<QueuedShot[]>("readonly", (s) => s.getAll())) ?? []) as QueuedShot[],
};

/**
 * A v4 UUID from `crypto.getRandomValues` — `crypto.randomUUID()` sits above the
 * declared browser floor (OPE-640), and an above-floor call blanks the page. The
 * server derives the row id from this (`snap-<uuid>`), which is what makes a
 * retried upload idempotent, so it must be a real RFC 4122 v4 value.
 */
export function newClientId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The phone's own wall-clock date — EXIF DateTimeOriginal semantics. */
export function localDate(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Fit (w, h) inside a square of `edge`, never upscaling. */
export function fitWithin(w: number, h: number, edge: number): { width: number; height: number } {
  const scale = Math.min(1, edge / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

function toBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

/**
 * Resize to 2000 px / JPEG q85 with orientation applied to the PIXELS, plus a
 * small thumbnail. Re-encoding drops EXIF (GPS included) — location travels in
 * the meta instead. If the browser cannot decode the file (e.g. HEIC), the
 * original is sent; the server reads its EXIF and strips it before storing.
 */
export async function prepareImage(
  file: File
): Promise<{ blob: Blob; thumb: string; resized: boolean }> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return { blob: file, thumb: "", resized: false };
  }
  const full = fitWithin(bitmap.width, bitmap.height, MAX_EDGE);
  const canvas = document.createElement("canvas");
  canvas.width = full.width;
  canvas.height = full.height;
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, full.width, full.height);
  const blob = await toBlob(canvas, JPEG_QUALITY);

  const t = fitWithin(bitmap.width, bitmap.height, THUMB_EDGE);
  const tc = document.createElement("canvas");
  tc.width = t.width;
  tc.height = t.height;
  tc.getContext("2d")!.drawImage(bitmap, 0, 0, t.width, t.height);
  const thumb = tc.toDataURL("image/jpeg", 0.6);
  bitmap.close();

  return blob ? { blob, thumb, resized: true } : { blob: file, thumb, resized: false };
}
