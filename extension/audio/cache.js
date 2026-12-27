// Saved translations, so a video is only processed once per language. Videos are
// saved part by part (start..end in seconds); parts not reached yet are missing.
// IndexedDB in the extension's own storage (stays on this computer).
//   transcripts:  "<video key>|<speech model>" -> { language, parts: [{ start, end, segments: [{ start, end, text }] }] }
//   translations: "<video key>|<speech model>|<target>" -> { parts: [{ start, end, cues: [{ start, end, text }] }] }
// Entries from earlier versions have segments/cues directly, for the whole video.
const DB_NAME = "fol-cache";
const DB_VERSION = 1;
const MAX_VIDEOS = 300; // oldest transcripts (and their translations) are removed beyond this

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore("transcripts").createIndex("savedAt", "savedAt");
      d.createObjectStore("translations");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function run(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  }));
}

export const cacheGet = (store, key) => run(store, "readonly", (s) => s.get(key)).catch(() => null);
export const cachePut = (store, key, value) =>
  run(store, "readwrite", (s) => s.put({ ...value, savedAt: Date.now() }, key)).catch(() => {});

export async function cachePrune() {
  try {
    const keys = await run("transcripts", "readonly", (s) => s.index("savedAt").getAllKeys());
    const old = keys.slice(0, Math.max(0, keys.length - MAX_VIDEOS));
    if (!old.length) return;
    await run("transcripts", "readwrite", (s) => old.forEach((k) => s.delete(k)));
    await run("translations", "readwrite", (s) => old.forEach((k) => s.delete(IDBKeyRange.bound(k + "|", k + "|￿"))));
  } catch {}
}
