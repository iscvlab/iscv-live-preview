import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const IS_WIN = process.platform === "win32";
const IS_DARWIN = process.platform === "darwin";
const MAX_WATCHED_DIRS = 16;
const MAX_TRACKED_FILES = 256;
const DEBOUNCE_MS = 100;
const RETRY_MS = 150;
const POLL_INTERVAL_MS = 500;

function keyFor(p) {
  let resolved = path.resolve(p);
  if (IS_DARWIN) {
    resolved = resolved.normalize("NFC");
  }
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

/**
 * Targeted non-recursive directory watcher for live preview sessions.
 * - Watches ONLY `entryDir` + dynamically observed `servedDirs` (max 16 LRU).
 * - Releases ALL `fs.watch` handles immediately when 0 SSE subscribers exist
 *   (or paused/closed) to prevent Windows directory lock issues (D-12).
 * - 100 ms per-path trailing debounce, verifies `stat.size > 0`, retries once
 *   after 150 ms on EBUSY/ENOENT/0-byte atomic saves, ignores unchanged
 *   `(mtimeMs, size)`, and auto-falls back to 500 ms polling on ENOSPC/EMFILE.
 */
export function createServedDirWatcher({ onChange }) {
  let entryFile = null;
  let entryDir = null;
  let entryDirKey = null;

  // Map<fileKey, { realPath, dirKey, mtimeMs, size }>
  const servedFiles = new Map();
  // LRU Map<dirKey, dirPath> (max 16)
  const servedDirs = new Map();
  // Active Map<dirKey, fs.FSWatcher>
  const watchers = new Map();

  const debounceTimers = new Map();
  const retryTimers = new Map();
  // Map<fileKey, { hash: string, expiresAt: number }> for self-write echo suppression
  const suppressedWrites = new Map();

  let subscriberCount = 0;
  let paused = false;
  let closed = false;
  let pollMode = false;
  let pollTimer = null;

  function isActive() {
    return !closed && !paused && subscriberCount > 0;
  }

  function clearPendingTimers() {
    for (const t of debounceTimers.values()) clearTimeout(t);
    debounceTimers.clear();
    for (const t of retryTimers.values()) clearTimeout(t);
    retryTimers.clear();
  }

  function stopAllWatchers() {
    for (const w of watchers.values()) {
      try {
        w.close();
      } catch {
        // ignore close errors
      }
    }
    watchers.clear();
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function enablePollFallback() {
    if (pollMode) return;
    pollMode = true;
    stopAllWatchers();
    if (isActive()) {
      startPolling();
    }
  }

  function startPolling() {
    if (pollTimer !== null || !isActive()) return;
    pollTimer = setInterval(() => {
      if (!isActive()) {
        stopPolling();
        return;
      }
      for (const [fKey, rec] of servedFiles.entries()) {
        checkAndEmit(fKey, rec.realPath, false);
      }
    }, POLL_INTERVAL_MS);
    pollTimer.unref?.();
  }

  function checkAndEmit(fKey, filePath, isRetry) {
    if (!isActive()) return;

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      if (!isRetry && (err?.code === "EBUSY" || err?.code === "ENOENT" || err?.code === "EPERM")) {
        scheduleRetry(fKey, filePath);
      }
      return;
    }

    if (!stat.isFile()) return;

    if (stat.size <= 0) {
      if (!isRetry) {
        scheduleRetry(fKey, filePath);
      }
      return;
    }

    const prev = servedFiles.get(fKey);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
      return;
    }

    const dirKey = keyFor(path.dirname(filePath));
    servedFiles.set(fKey, {
      realPath: filePath,
      dirKey,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    });

    const sup = suppressedWrites.get(fKey);
    if (sup) {
      if (Date.now() > sup.expiresAt) {
        suppressedWrites.delete(fKey);
      } else {
        try {
          const curHash = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
          if (curHash === sup.hash) {
            return;
          }
          suppressedWrites.delete(fKey);
        } catch {
          // If unreadable, fall through to normal emit
        }
      }
    }

    try {
      onChange?.({
        filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        ext: path.extname(filePath).toLowerCase(),
      });
    } catch {
      // Never let callback errors break watcher loop
    }
  }

  function scheduleRetry(fKey, filePath) {
    const existing = retryTimers.get(fKey);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      retryTimers.delete(fKey);
      checkAndEmit(fKey, filePath, true);
    }, RETRY_MS);
    t.unref?.();
    retryTimers.set(fKey, t);
  }

  function scheduleDebounce(fKey, filePath) {
    if (!isActive()) return;
    const existing = debounceTimers.get(fKey);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      debounceTimers.delete(fKey);
      checkAndEmit(fKey, filePath, false);
    }, DEBOUNCE_MS);
    t.unref?.();
    debounceTimers.set(fKey, t);
  }

  function handleFsEvent(dirKey, dirPath, filename) {
    if (!isActive()) return;

    if (filename) {
      const nameStr = typeof filename === "string" ? filename : filename.toString("utf8");
      const fullPath = path.join(dirPath, nameStr);
      const fKey = keyFor(fullPath);
      const rec = servedFiles.get(fKey);
      if (rec) {
        scheduleDebounce(fKey, rec.realPath);
        return;
      }
      if (entryFile && fKey === keyFor(entryFile)) {
        scheduleDebounce(fKey, entryFile);
        return;
      }
      return;
    }

    // Fallback when OS omits filename: check all tracked files in this directory
    for (const [fKey, rec] of servedFiles.entries()) {
      if (rec.dirKey === dirKey) {
        scheduleDebounce(fKey, rec.realPath);
      }
    }
  }

  function attachDirWatcher(dirKey, dirPath) {
    if (!isActive() || pollMode || watchers.has(dirKey)) return;
    try {
      const w = fs.watch(dirPath, { persistent: false }, (_eventType, filename) => {
        handleFsEvent(dirKey, dirPath, filename);
      });
      w.on("error", (err) => {
        watchers.delete(dirKey);
        try {
          w.close();
        } catch {
          // ignore
        }
        if (err?.code === "ENOSPC" || err?.code === "EMFILE") {
          enablePollFallback();
        }
      });
      watchers.set(dirKey, w);
    } catch (err) {
      if (err?.code === "ENOSPC" || err?.code === "EMFILE") {
        enablePollFallback();
      }
    }
  }

  function syncWatches() {
    if (!isActive()) {
      stopAllWatchers();
      stopPolling();
      clearPendingTimers();
      return;
    }

    if (pollMode) {
      stopAllWatchers();
      startPolling();
      return;
    }

    stopPolling();

    // Close watchers for directories no longer in servedDirs
    for (const [dirKey, w] of watchers.entries()) {
      if (!servedDirs.has(dirKey)) {
        try {
          w.close();
        } catch {
          // ignore
        }
        watchers.delete(dirKey);
      }
    }

    // Open watchers for all currently tracked servedDirs
    for (const [dirKey, dirPath] of servedDirs.entries()) {
      if (!watchers.has(dirKey)) {
        attachDirWatcher(dirKey, dirPath);
      }
    }
  }

  function touchDir(dirPath) {
    const dirKey = keyFor(dirPath);
    if (servedDirs.has(dirKey)) {
      servedDirs.delete(dirKey);
    }
    servedDirs.set(dirKey, dirPath);

    // Enforce max 16 LRU dirs while keeping entryDir pinned
    while (servedDirs.size > MAX_WATCHED_DIRS) {
      let evictedKey = null;
      for (const k of servedDirs.keys()) {
        if (k !== entryDirKey) {
          evictedKey = k;
          break;
        }
      }
      if (!evictedKey) break;
      servedDirs.delete(evictedKey);
      const w = watchers.get(evictedKey);
      if (w) {
        try {
          w.close();
        } catch {
          // ignore
        }
        watchers.delete(evictedKey);
      }
    }

    if (isActive() && !pollMode && !watchers.has(dirKey)) {
      attachDirWatcher(dirKey, dirPath);
    }
  }

  function recordFileStat(filePath) {
    const resolved = path.resolve(filePath);
    const fKey = keyFor(resolved);
    const dirPath = path.dirname(resolved);
    const dirKey = keyFor(dirPath);

    let mtimeMs = 0;
    let size = 0;
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        mtimeMs = st.mtimeMs;
        size = st.size;
      }
    } catch {
      // ignore stat failure
    }

    if (servedFiles.has(fKey)) {
      servedFiles.delete(fKey);
    }
    servedFiles.set(fKey, { realPath: resolved, dirKey, mtimeMs, size });

    const pinnedEntryKey = entryFile ? keyFor(entryFile) : null;
    while (servedFiles.size > MAX_TRACKED_FILES) {
      let evictedKey = null;
      for (const k of servedFiles.keys()) {
        if (k !== pinnedEntryKey) {
          evictedKey = k;
          break;
        }
      }
      if (!evictedKey) {
        break;
      }
      servedFiles.delete(evictedKey);
    }

    touchDir(dirPath);
  }

  return {
    setEntryFile(filePath) {
      if (closed) return;
      if (!filePath) {
        entryFile = null;
        entryDir = null;
        entryDirKey = null;
        servedFiles.clear();
        servedDirs.clear();
        syncWatches();
        return;
      }

      const resolved = path.resolve(filePath);
      const nextKey = keyFor(resolved);
      const prevKey = entryFile ? keyFor(entryFile) : null;

      if (prevKey !== nextKey) {
        servedFiles.clear();
        servedDirs.clear();
        clearPendingTimers();
      }

      entryFile = resolved;
      entryDir = path.dirname(resolved);
      entryDirKey = keyFor(entryDir);
      recordFileStat(resolved);
      syncWatches();
    },

    trackServedFile(filePath) {
      if (closed || !filePath) return;
      recordFileStat(filePath);
      if (isActive() && pollMode) {
        startPolling();
      }
    },

    setSubscriberCount(n) {
      if (closed) return;
      subscriberCount = Math.max(0, Number(n) || 0);
      syncWatches();
    },

    setPaused(nextPaused) {
      if (closed) return;
      paused = Boolean(nextPaused);
      syncWatches();
    },

    suppressNextChange(filePath, contentHash, ttlMs = 1800) {
      if (closed || !filePath || !contentHash) return;
      const resolved = path.resolve(filePath);
      const fKey = keyFor(resolved);
      suppressedWrites.set(fKey, {
        hash: String(contentHash),
        expiresAt: Date.now() + Math.max(200, Number(ttlMs) || 1800),
      });
      recordFileStat(resolved);
    },

    close() {
      if (closed) return;
      closed = true;
      stopAllWatchers();
      stopPolling();
      clearPendingTimers();
      suppressedWrites.clear();
      servedFiles.clear();
      servedDirs.clear();
    },
  };
}
