import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rewriteCssRootUrls } from "./http.js";
import { analyzeMotionHints, extractStyleBodies, stripStyleBodies } from "./motion_hints.js";
import { patchElementInSource } from "./patcher.js";
import {
  encodeUrlPathSegments,
  isForbiddenRoot,
  isSensitiveSegment,
  preflightPathSafety,
  resolvePreviewRoot,
  toPosixRelPath,
} from "./security.js";
import { createServedDirWatcher } from "./watcher.js";

const IS_WIN = process.platform === "win32";
const IS_DARWIN = process.platform === "darwin";

const MAX_SESSIONS = 32;
const MAX_INLINE_BUFFERS = 12;
const MAX_INLINE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_RECENT_FILES = 8;
const MAX_SUGGESTED_FILES = 16;
const MAX_STAGE_OVERRIDES = 64;
const MAX_PAYLOAD_BYTES = 7800; // Strictly < 8 KiB
const MAX_SCAN_DIRS = 2000;

const SUPPORTED_EXTS = new Set([".html", ".htm", ".svg"]);
const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".venv",
  "__pycache__",
  "frames",
]);
const VALID_VIEWPORTS = new Set(["fit", "desktop", "16:9", "9:16", "1:1"]);

function isSamePath(a, b) {
  if (!a || !b) return false;
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function emptyMotionHint() {
  return {
    hasSeekToFrame: false,
    fps: null,
    durationSec: null,
    totalFrames: null,
    supportsAspectParam: false,
    source: "none",
  };
}

function safeRealpathNative(p) {
  try {
    return fs.realpathSync.native(p);
  } catch (err) {
    if (IS_DARWIN && (err?.code === "ENOENT" || err?.code === "ENOTDIR")) {
      for (const form of ["NFC", "NFD"]) {
        const norm = p.normalize(form);
        if (norm !== p) {
          try {
            return fs.realpathSync.native(norm);
          } catch {
            // continue
          }
        }
      }
    }
    throw err;
  }
}

function extractTitleFromHtml(html, fallback) {
  if (typeof html === "string") {
    const m = /<title[^>]*>([^<]{1,140})<\/title>/i.exec(html);
    if (m && m[1]) {
      const cleaned = m[1].replace(/\s+/g, " ").trim();
      if (cleaned) return cleaned;
    }
  }
  return fallback;
}

function detectInlineKind(source) {
  const trimmed = stripBom(source).trimStart();
  if (/^<svg[\s>]/i.test(trimmed)) return "svg";
  if (/^<\?xml[\s\S]*?<svg[\s>]/i.test(trimmed.slice(0, 512))) return "svg";
  return "html";
}

function normalizeViewport(viewport, fallback = "fit") {
  if (typeof viewport === "string" && VALID_VIEWPORTS.has(viewport)) {
    return viewport;
  }
  return fallback;
}

function normalizeAspectParam(aspectParam) {
  if (aspectParam === "16x9" || aspectParam === "9x16") return aspectParam;
  return null;
}

function defaultState() {
  return {
    lastFilePath: null,
    lastRootDir: null,
    recentFiles: [],
    stageOverrides: {},
  };
}

function loadState(stateFilePath) {
  if (!stateFilePath) return defaultState();
  try {
    if (!fs.existsSync(stateFilePath)) return defaultState();
    const raw = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
    return {
      lastFilePath: typeof raw?.lastFilePath === "string" ? raw.lastFilePath : null,
      lastRootDir: typeof raw?.lastRootDir === "string" ? raw.lastRootDir : null,
      recentFiles: Array.isArray(raw?.recentFiles)
        ? raw.recentFiles.slice(0, MAX_RECENT_FILES)
        : [],
      stageOverrides:
        raw?.stageOverrides && typeof raw.stageOverrides === "object" && !Array.isArray(raw.stageOverrides)
          ? raw.stageOverrides
          : {},
    };
  } catch {
    return defaultState();
  }
}

function persistStateAtomically(dataDir, stateFilePath, state) {
  if (!dataDir || !stateFilePath) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const serialized = JSON.stringify(state, null, 2) + "\n";
    const tmpPath = `${stateFilePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, serialized, "utf8");
    try {
      fs.renameSync(tmpPath, stateFilePath);
    } catch {
      fs.writeFileSync(stateFilePath, serialized, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  } catch {
    // non-fatal if dataDir is unwritable
  }
}

function applyMotionOverrides(baseHint, overrides) {
  const hint = { ...(baseHint || emptyMotionHint()) };
  const overrideFps =
    typeof overrides?.fps === "number" && Number.isFinite(overrides.fps) && overrides.fps > 0
      ? overrides.fps
      : null;
  const overrideDur =
    typeof overrides?.durationSec === "number" &&
    Number.isFinite(overrides.durationSec) &&
    overrides.durationSec > 0
      ? overrides.durationSec
      : null;

  if (overrideFps !== null) {
    hint.fps = overrideFps;
    hint.source = "override";
  }
  if (overrideDur !== null) {
    hint.durationSec = Number(overrideDur.toFixed(3));
    hint.source = "override";
  }
  if (hint.fps && hint.durationSec) {
    hint.totalFrames = Math.max(1, Math.round(hint.durationSec * hint.fps));
  } else if (hint.fps && hint.totalFrames && !hint.durationSec) {
    hint.durationSec = Number((hint.totalFrames / hint.fps).toFixed(3));
  }
  return hint;
}

function fitPayloadBudget(payload) {
  let json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") <= MAX_PAYLOAD_BYTES) {
    return payload;
  }

  const copy = {
    ...payload,
    recentFiles: Array.isArray(payload.recentFiles) ? [...payload.recentFiles] : [],
    suggestedFiles: Array.isArray(payload.suggestedFiles) ? [...payload.suggestedFiles] : [],
    ...(Array.isArray(payload.files) ? { files: [...payload.files] } : {}),
  };

  while (
    (copy.suggestedFiles.length > 0 || (Array.isArray(copy.files) && copy.files.length > 0)) &&
    Buffer.byteLength(JSON.stringify(copy), "utf8") > MAX_PAYLOAD_BYTES
  ) {
    if (copy.suggestedFiles.length > 0) copy.suggestedFiles.pop();
    if (Array.isArray(copy.files) && copy.files.length > 0) copy.files.pop();
  }
  while (copy.recentFiles.length > 0 && Buffer.byteLength(JSON.stringify(copy), "utf8") > MAX_PAYLOAD_BYTES) {
    copy.recentFiles.pop();
  }
  return copy;
}

/**
 * Creates the preview session manager, managing active loopback sessions,
 * bounded in-memory inline HTML/SVG buffers, eager atomic state persistence,
 * targeted file watching, and inline `<style>`-only diff classification.
 */
export function createSessionManager({ dataDir, onBroadcast } = {}) {
  const stateFilePath = dataDir ? path.join(dataDir, "state.json") : null;
  const state = loadState(stateFilePath);

  const sessions = new Map(); // LRU Map<sid, session>
  const inlineBuffers = new Map(); // LRU Map<inlineId, { id, html, kind, title, createdAt }>
  let activeSessionId = null;
  let origin = "";

  function saveState() {
    persistStateAtomically(dataDir, stateFilePath, state);
  }

  function trimStageOverrides() {
    const keys = Object.keys(state.stageOverrides);
    if (keys.length <= MAX_STAGE_OVERRIDES) return;
    const excess = keys.length - MAX_STAGE_OVERRIDES;
    for (let i = 0; i < excess; i += 1) {
      delete state.stageOverrides[keys[i]];
    }
  }

  function recordRecentFile({ filePath, relPath, title, kind }) {
    const filtered = state.recentFiles.filter(
      (item) => item && typeof item.filePath === "string" && !isSamePath(item.filePath, filePath),
    );
    filtered.unshift({
      filePath,
      relPath: relPath || path.basename(filePath),
      name: path.basename(filePath),
      title: title || path.basename(filePath),
      kind: kind || "html",
      updatedAt: new Date().toISOString(),
    });
    state.recentFiles = filtered.slice(0, MAX_RECENT_FILES);
  }

  function getExistingRecentFiles() {
    return state.recentFiles
      .filter((item) => {
        if (!item || typeof item.filePath !== "string") return false;
        try {
          return fs.existsSync(item.filePath);
        } catch {
          return false;
        }
      })
      .slice(0, MAX_RECENT_FILES);
  }

  function putSession(session) {
    if (sessions.has(session.id)) {
      sessions.delete(session.id);
    }
    sessions.set(session.id, session);
    while (sessions.size > MAX_SESSIONS) {
      let evictedKey = null;
      for (const k of sessions.keys()) {
        if (k !== activeSessionId) {
          evictedKey = k;
          break;
        }
      }
      if (!evictedKey) break;
      sessions.delete(evictedKey);
    }
  }

  function putInlineBuffer(rec) {
    if (inlineBuffers.has(rec.id)) {
      inlineBuffers.delete(rec.id);
    }
    inlineBuffers.set(rec.id, rec);
    while (inlineBuffers.size > MAX_INLINE_BUFFERS) {
      const oldestId = inlineBuffers.keys().next().value;
      if (!oldestId) break;
      inlineBuffers.delete(oldestId);
    }
  }

  function buildSessionUrl(session) {
    if (!origin || !session.id || !session.token) return null;
    const prefix = `${origin}/s/${session.id}/${session.token}`;
    let url;
    if (session.sourceKind === "inline" && session.inlineId) {
      url = `${prefix}/__inline/${session.inlineId}.html`;
    } else if (session.sourceKind === "file" && session.relPosixPath) {
      url = `${prefix}/${encodeUrlPathSegments(session.relPosixPath)}`;
    } else {
      return null;
    }
    if (session.aspectParam) {
      url += `?aspect=${encodeURIComponent(session.aspectParam)}`;
    }
    return url;
  }

  function toPayload(session, { forceReload = false, suggestedFiles = [] } = {}) {
    return fitPayloadBudget({
      mode: "preview",
      sessionId: session.id,
      revision: session.revision,
      origin,
      url: buildSessionUrl(session),
      bridgeNonce: session.bridgeNonce,
      filePath: session.realEntryPath,
      fileUri: session.realEntryPath ? pathToFileURL(session.realEntryPath).href : null,
      relPath: session.relPosixPath,
      rootDir: session.realRootDir,
      kind: session.kind,
      title: session.title,
      viewport: session.viewport,
      aspectParam: session.aspectParam,
      inspect: session.inspect,
      initialFrame: session.initialFrame,
      frame: session.initialFrame,
      forceReload: Boolean(forceReload),
      watchEnabled: session.watchEnabled,
      liveReload: session.watchEnabled,
      height: session.height,
      inlineHeight: session.height,
      motionHint: session.motionHint,
      recentFiles: getExistingRecentFiles(),
      suggestedFiles: suggestedFiles.slice(0, MAX_SUGGESTED_FILES),
    });
  }

  function handleWatchedChange({ filePath, ext }) {
    const active = activeSessionId ? sessions.get(activeSessionId) : null;
    if (!active || active.sourceKind !== "file" || !active.realRootDir || !active.watchEnabled) {
      return;
    }

    const relPosix = toPosixRelPath(active.realRootDir, filePath);
    const prefix = `/s/${active.id}/${active.token}`;
    const encodedRel = encodeUrlPathSegments(relPosix);
    const now = Date.now();
    active.revision += 1;

    // 1. External CSS hot-swap
    if (ext === ".css") {
      onBroadcast?.(active.id, {
        type: "css",
        kind: "css",
        relPath: relPosix,
        path: relPosix,
        url: `${prefix}/${encodedRel}`,
        revision: active.revision,
        changedAt: now,
        ts: now,
      });
      return;
    }

    // 2. Entry HTML/HTM: check inline <style>-only diff (D-13)
    if (
      isSamePath(filePath, active.realEntryPath) &&
      (ext === ".html" || ext === ".htm")
    ) {
      let nextHtml;
      try {
        nextHtml = stripBom(fs.readFileSync(filePath, "utf8"));
      } catch {
        return;
      }

      const prevHtml = active.lastEntryHtml;
      active.lastEntryHtml = nextHtml;

      if (
        typeof prevHtml === "string" &&
        stripStyleBodies(prevHtml) === stripStyleBodies(nextHtml)
      ) {
        onBroadcast?.(active.id, {
          type: "style-inline",
          kind: "style-inline",
          relPath: relPosix,
          path: relPosix,
          styles: extractStyleBodies(nextHtml).map((css) => rewriteCssRootUrls(css, prefix)),
          revision: active.revision,
          changedAt: now,
          ts: now,
        });
        return;
      }

      const freshHint = analyzeMotionHints(nextHtml);
      const savedOverride = state.stageOverrides[active.realEntryPath];
      active.motionHint = applyMotionOverrides(freshHint, savedOverride);
      onBroadcast?.(active.id, {
        type: "html",
        kind: "html",
        relPath: relPosix,
        path: relPosix,
        motionHint: active.motionHint,
        revision: active.revision,
        changedAt: now,
        ts: now,
      });
      return;
    }

    // 3. Entry standalone SVG reload
    if (isSamePath(filePath, active.realEntryPath) && ext === ".svg") {
      onBroadcast?.(active.id, {
        type: "svg",
        kind: "svg",
        relPath: relPosix,
        path: relPosix,
        revision: active.revision,
        changedAt: now,
        ts: now,
      });
      return;
    }

    // 4. Other served assets (JS, JSON, images, fonts, sub-SVGs)
    onBroadcast?.(active.id, {
      type: "html",
      kind: "html",
      relPath: relPosix,
      path: relPosix,
      revision: active.revision,
      changedAt: now,
      ts: now,
    });
  }

  const watcher = createServedDirWatcher({ onChange: handleWatchedChange });

  function resolveInputFilePath(rawFilePath, mcpRoots) {
    let candidate = rawFilePath.trim();
    if (candidate.startsWith("file://")) {
      candidate = fileURLToPath(candidate);
    }

    const pre = preflightPathSafety(candidate);
    if (!pre.ok) {
      throw new Error(`Unsafe filePath rejected: ${pre.reason}`);
    }

    if (!path.isAbsolute(candidate)) {
      const base =
        Array.isArray(mcpRoots) && mcpRoots.length > 0 && typeof mcpRoots[0] === "string"
          ? mcpRoots[0]
          : process.cwd();
      candidate = path.resolve(base, candidate);
    }

    const postPre = preflightPathSafety(candidate);
    if (!postPre.ok) {
      throw new Error(`Unsafe filePath rejected: ${postPre.reason}`);
    }

    let realFilePath;
    try {
      realFilePath = safeRealpathNative(candidate);
    } catch {
      throw new Error("Target file does not exist");
    }

    const stat = fs.statSync(realFilePath);
    if (!stat.isFile()) {
      throw new Error("Target path is not a regular file");
    }

    const pathSegments = realFilePath.split(/[\\/]+/).filter(Boolean);
    for (const seg of pathSegments) {
      if (isSensitiveSegment(seg)) {
        throw new Error("Sensitive files or directories cannot be previewed");
      }
    }

    const ext = path.extname(realFilePath).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) {
      throw new Error("Only .html, .htm, and .svg files can be previewed");
    }

    return { realFilePath, ext };
  }

  function listWorkspaceFiles({ dir, mcpRoots, query, maxDepth = 5, limit = 50 } = {}) {
    const safeMaxDepth = Math.max(1, Math.min(8, Number(maxDepth) || 5));
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
    const q = typeof query === "string" ? query.trim().toLowerCase() : "";

    const searchRoots = [];
    const pushRoot = (r) => {
      if (typeof r !== "string" || !r.trim()) return;
      if (!preflightPathSafety(r).ok) return;
      let real;
      try {
        real = safeRealpathNative(r);
        if (!fs.statSync(real).isDirectory()) return;
      } catch {
        return;
      }
      if (isForbiddenRoot(real)) return;
      if (!searchRoots.some((existing) => isSamePath(existing, real))) {
        searchRoots.push(real);
      }
    };

    if (dir) {
      const pre = preflightPathSafety(dir);
      if (!pre.ok) {
        throw new Error(`Unsafe dir rejected: ${pre.reason}`);
      }
      const realDir = safeRealpathNative(dir);
      if (isForbiddenRoot(realDir)) {
        throw new Error("Refusing to scan forbidden root directory");
      }
      pushRoot(realDir);
    } else {
      if (Array.isArray(mcpRoots)) {
        for (const r of mcpRoots) pushRoot(r);
      }
      if (searchRoots.length === 0 && state.lastRootDir) {
        pushRoot(state.lastRootDir);
      }
      if (searchRoots.length === 0) {
        pushRoot(process.cwd());
      }
    }

    const files = [];
    let dirsVisited = 0;
    let truncated = false;

    for (const rootDir of searchRoots) {
      const queue = [{ curDir: rootDir, depth: 0 }];
      while (queue.length > 0) {
        if (dirsVisited >= MAX_SCAN_DIRS) {
          truncated = true;
          break;
        }
        const { curDir, depth } = queue.shift();
        dirsVisited += 1;

        let entries;
        try {
          entries = fs.readdirSync(curDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const name = entry.name;
          if (!name) continue;

          if (entry.isDirectory()) {
            if (depth >= safeMaxDepth) continue;
            if (SKIP_SCAN_DIRS.has(name) || isSensitiveSegment(name)) continue;
            queue.push({ curDir: path.join(curDir, name), depth: depth + 1 });
            continue;
          }

          if (!entry.isFile()) continue;
          if (isSensitiveSegment(name)) continue;

          const ext = path.extname(name).toLowerCase();
          if (!SUPPORTED_EXTS.has(ext)) continue;

          const fullPath = path.join(curDir, name);
          const relPath = toPosixRelPath(rootDir, fullPath);
          if (q && !relPath.toLowerCase().includes(q) && !name.toLowerCase().includes(q)) {
            continue;
          }

          let size = 0;
          let mtimeMs = 0;
          try {
            const st = fs.statSync(fullPath);
            size = st.size;
            mtimeMs = st.mtimeMs;
          } catch {
            continue;
          }

          files.push({
            filePath: fullPath,
            relPath,
            name,
            kind: ext === ".svg" ? "svg" : "html",
            ext,
            size,
            mtimeMs,
            depth,
          });

          if (files.length >= safeLimit * 3) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }
    }

    files.sort((a, b) => a.depth - b.depth || b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));

    const trimmed = files.slice(0, safeLimit).map(({ depth: _d, ...rest }) => rest);
    return {
      rootDirs: searchRoots,
      files: trimmed,
      truncated: truncated || files.length > safeLimit,
    };
  }

  function openPreview({
    filePath,
    html,
    rootDir,
    mcpRoots = [],
    viewport,
    aspectParam,
    inspect,
    frame,
    fps,
    durationSec,
    title,
    forceReload = false,
    height,
    watchEnabled = true,
  } = {}) {
    const resolvedInspect = typeof inspect === "boolean" ? inspect : null;
    const safeHeight =
      typeof height === "number" && Number.isFinite(height)
        ? Math.max(180, Math.min(660, Math.round(height)))
        : null;
    const safeFrame =
      typeof frame === "number" && Number.isFinite(frame) && frame >= 0
        ? Math.round(frame)
        : null;
    const safeAspect = normalizeAspectParam(aspectParam);

    // Mode 1: Inline raw HTML or SVG snippet
    if (typeof html === "string" && html.length > 0) {
      const byteLen = Buffer.byteLength(html, "utf8");
      if (byteLen > MAX_INLINE_BYTES) {
        throw new Error(`Inline HTML exceeds 2 MiB limit (${byteLen} bytes)`);
      }

      const kind = detectInlineKind(html);
      const inlineId = crypto.randomBytes(12).toString("hex");
      const resolvedTitle =
        title || (kind === "svg" ? "Inline SVG Preview" : extractTitleFromHtml(html, "Inline HTML Preview"));

      putInlineBuffer({
        id: inlineId,
        html,
        kind,
        title: resolvedTitle,
        createdAt: Date.now(),
      });

      const baseHint = kind === "html" ? analyzeMotionHints(html) : emptyMotionHint();
      const motionHint = applyMotionOverrides(baseHint, { fps, durationSec });

      const session = {
        id: crypto.randomBytes(16).toString("hex"),
        token: crypto.randomBytes(24).toString("hex"),
        bridgeNonce: crypto.randomBytes(16).toString("hex"),
        mode: "preview",
        sourceKind: "inline",
        revision: 1,
        realEntryPath: null,
        realRootDir: null,
        relPosixPath: null,
        inlineId,
        kind,
        title: resolvedTitle,
        viewport: normalizeViewport(viewport, "fit"),
        aspectParam: safeAspect,
        inspect: resolvedInspect,
        initialFrame: safeFrame,
        watchEnabled: false,
        height: safeHeight,
        motionHint,
        lastEntryHtml: null,
      };

      putSession(session);
      return toPayload(session, { forceReload: Boolean(forceReload) });
    }

    // Mode 2: File preview (explicit filePath or persisted lastFilePath on empty launch)
    let targetFilePath = typeof filePath === "string" && filePath.trim().length > 0 ? filePath.trim() : null;
    let targetRootDir = typeof rootDir === "string" && rootDir.trim().length > 0 ? rootDir.trim() : null;

    if (!targetFilePath && state.lastFilePath) {
      let lastFileInvalid = false;
      try {
        if (fs.existsSync(state.lastFilePath) && fs.statSync(state.lastFilePath).isFile()) {
          const { realFilePath: verifiedLast } = resolveInputFilePath(state.lastFilePath, mcpRoots);
          let candidateRoot = null;
          if (!targetRootDir && state.lastRootDir) {
            try {
              const realSavedRoot = safeRealpathNative(state.lastRootDir);
              if (!isForbiddenRoot(realSavedRoot)) {
                candidateRoot = realSavedRoot;
              }
            } catch {
              candidateRoot = null;
            }
          }
          try {
            resolvePreviewRoot({
              filePath: verifiedLast,
              explicitRootDir: targetRootDir || candidateRoot || undefined,
              mcpRoots,
            });
            targetFilePath = verifiedLast;
            if (!targetRootDir && candidateRoot) {
              targetRootDir = candidateRoot;
            }
          } catch {
            // Do not clobber persisted lastFilePath when caller explicitly asked
            // to browse a different rootDir; fall through to picker mode instead.
            if (!targetRootDir) {
              lastFileInvalid = true;
            }
            targetFilePath = null;
          }
        } else {
          lastFileInvalid = true;
        }
      } catch {
        lastFileInvalid = true;
        targetFilePath = null;
      }
      if (lastFileInvalid) {
        state.lastFilePath = null;
        state.lastRootDir = null;
        saveState();
      }
    }

    // Mode 3: Picker mode when no filePath and no valid lastFilePath
    if (!targetFilePath) {
      const scan = listWorkspaceFiles({ dir: targetRootDir || undefined, mcpRoots, limit: MAX_SUGGESTED_FILES });
      const suggested = scan.files.slice(0, MAX_SUGGESTED_FILES).map((f) => ({
        filePath: f.filePath,
        relPath: f.relPath,
        name: f.name,
        kind: f.kind,
      }));
      return fitPayloadBudget({
        mode: "picker",
        sessionId: null,
        revision: 0,
        origin,
        url: null,
        bridgeNonce: null,
        filePath: null,
        fileUri: null,
        relPath: null,
        rootDir: scan.rootDirs[0] || null,
        kind: "picker",
        title: title || "ISCV Live Preview",
        viewport: normalizeViewport(viewport, "fit"),
        aspectParam: safeAspect,
        inspect: resolvedInspect,
        initialFrame: safeFrame,
        frame: safeFrame,
        forceReload: false,
        watchEnabled: Boolean(watchEnabled),
        liveReload: Boolean(watchEnabled),
        height: safeHeight,
        inlineHeight: safeHeight,
        motionHint: emptyMotionHint(),
        recentFiles: getExistingRecentFiles(),
        suggestedFiles: suggested,
        files: suggested,
      });
    }

    const { realFilePath, ext } = resolveInputFilePath(targetFilePath, mcpRoots);
    const kind = ext === ".svg" ? "svg" : "html";

    let rawText = "";
    try {
      rawText = stripBom(fs.readFileSync(realFilePath, "utf8"));
    } catch {
      throw new Error("Unable to read target file");
    }

    const realRootDir = resolvePreviewRoot({
      filePath: realFilePath,
      explicitRootDir: targetRootDir,
      mcpRoots,
      htmlSource: kind === "html" ? rawText : "",
    });

    const relPosixPath = toPosixRelPath(realRootDir, realFilePath);
    const resolvedTitle =
      title || (kind === "html" ? extractTitleFromHtml(rawText, path.basename(realFilePath)) : path.basename(realFilePath));

    // Merge stageOverrides (caller overrides take precedence and are eagerly persisted)
    const existingOverride = state.stageOverrides[realFilePath] || {};
    const nextOverride = { ...existingOverride };
    let overrideChanged = false;
    if (typeof fps === "number" && Number.isFinite(fps) && fps > 0) {
      nextOverride.fps = fps;
      overrideChanged = true;
    }
    if (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0) {
      nextOverride.durationSec = Number(durationSec.toFixed(3));
      overrideChanged = true;
    }
    if (overrideChanged) {
      state.stageOverrides[realFilePath] = nextOverride;
      trimStageOverrides();
    }

    const effectiveViewport = normalizeViewport(viewport, "fit");
    const baseHint = kind === "html" ? analyzeMotionHints(rawText) : emptyMotionHint();
    const motionHint = applyMotionOverrides(baseHint, nextOverride);

    const prevActive = activeSessionId ? sessions.get(activeSessionId) : null;
    const reuseSession =
      prevActive &&
      prevActive.sourceKind === "file" &&
      isSamePath(prevActive.realEntryPath, realFilePath) &&
      isSamePath(prevActive.realRootDir, realRootDir);

    let session;
    if (reuseSession) {
      session = prevActive;
      session.revision += 1;
      session.title = resolvedTitle;
      session.viewport = effectiveViewport;
      session.aspectParam = safeAspect;
      session.inspect = resolvedInspect;
      session.initialFrame = safeFrame;
      session.watchEnabled = Boolean(watchEnabled);
      session.height = safeHeight;
      session.motionHint = motionHint;
      session.lastEntryHtml = kind === "html" ? rawText : null;
      putSession(session);
    } else {
      session = {
        id: crypto.randomBytes(16).toString("hex"),
        token: crypto.randomBytes(24).toString("hex"),
        bridgeNonce: crypto.randomBytes(16).toString("hex"),
        mode: "preview",
        sourceKind: "file",
        revision: 1,
        realEntryPath: realFilePath,
        realRootDir,
        relPosixPath,
        inlineId: null,
        kind,
        title: resolvedTitle,
        viewport: effectiveViewport,
        aspectParam: safeAspect,
        inspect: resolvedInspect,
        initialFrame: safeFrame,
        watchEnabled: Boolean(watchEnabled),
        height: safeHeight,
        motionHint,
        lastEntryHtml: kind === "html" ? rawText : null,
      };
      putSession(session);
    }

    activeSessionId = session.id;
    watcher.setPaused(!session.watchEnabled);
    watcher.setEntryFile(realFilePath);

    state.lastFilePath = realFilePath;
    state.lastRootDir = realRootDir;
    recordRecentFile({
      filePath: realFilePath,
      relPath: relPosixPath,
      title: resolvedTitle,
      kind,
    });
    saveState();

    return toPayload(session, { forceReload: Boolean(forceReload) });
  }

  function control(args = {}) {
    const {
      action,
      filePath,
      rootDir,
      dir,
      mcpRoots,
      query,
      maxDepth,
      limit,
      watchPaused,
      fps,
      durationSec,
      viewport,
    } = args || {};
    const active = activeSessionId ? sessions.get(activeSessionId) : null;
    const normAction = typeof action === "string" ? action.replace(/_/g, "-") : "";

    if (normAction === "list-files") {
      const scan = listWorkspaceFiles({
        dir: dir || rootDir || undefined,
        mcpRoots,
        query,
        maxDepth,
        limit,
      });
      return {
        ok: true,
        action: action || "list-files",
        rootDir: scan.rootDirs[0] || null,
        rootDirs: scan.rootDirs,
        files: scan.files,
        truncated: scan.truncated,
        sessionId: active?.id ?? null,
      };
    }

    if (normAction === "check-patch" || normAction === "patch-element") {
      const targetSess =
        typeof args.sessionId === "string" && args.sessionId
          ? sessions.get(args.sessionId) || null
          : active;
      if (!targetSess || targetSess.sourceKind !== "file" || !targetSess.realEntryPath) {
        return {
          ok: false,
          matched: false,
          action: normAction,
          reason: "inline-buffer-only",
          message: "Direct file sync is only available for local .html / .svg files.",
        };
      }
      const targetReal = targetSess.realEntryPath;
      if (typeof filePath === "string" && filePath.trim()) {
        const { realFilePath: verifiedTarget } = resolveInputFilePath(filePath.trim(), mcpRoots);
        if (!isSamePath(verifiedTarget, targetReal)) {
          throw new Error("Patch target must match the active previewed file");
        }
      }

      const rawBytes = fs.readFileSync(targetReal);
      const hasBom = rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf;
      const sourceText = stripBom(rawBytes.toString("utf8"));

      const patchResult = patchElementInSource(sourceText, {
        id: args.elementId || args.id || "",
        origOuterHtml: args.origOuterHtml || "",
        newOuterHtml: args.newOuterHtml ?? null,
        stylePatch: args.stylePatch ?? null,
        textPatch: args.textPatch,
        isSvg: targetSess.kind === "svg",
        mode: normAction === "check-patch" ? "check" : "apply",
      });

      if (!patchResult.ok || !patchResult.matched) {
        return {
          ok: false,
          matched: false,
          action: normAction,
          reason: patchResult.reason || "dynamic-dom",
          message:
            patchResult.message ||
            "Element is dynamically generated or non-unique in source — use Apply via Agent.",
        };
      }

      if (normAction === "check-patch") {
        return {
          ok: true,
          matched: true,
          action: "check-patch",
          strategy: patchResult.strategy,
        };
      }

      if (patchResult.changed) {
        const finalText = hasBom ? `\uFEFF${patchResult.nextSource}` : patchResult.nextSource;
        const nextBuf = Buffer.from(finalText, "utf8");
        const nextHash = crypto.createHash("sha256").update(nextBuf).digest("hex");
        // Arm self-write echo suppression BEFORE touching disk (0 ms race window)
        if (targetSess.id === activeSessionId) {
          watcher.suppressNextChange(targetReal, nextHash, 1800);
        }
        const tmpPath = `${targetReal}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.hlptmp`;
        let renamed = false;
        try {
          fs.writeFileSync(tmpPath, nextBuf);
          try {
            fs.renameSync(tmpPath, targetReal);
            renamed = true;
          } catch {
            fs.writeFileSync(targetReal, nextBuf);
          }
        } finally {
          if (!renamed) {
            try {
              if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
            } catch {
              // ignore cleanup failure
            }
          }
        }
        if (targetSess.id === activeSessionId) {
          watcher.trackServedFile(targetReal);
        }
        targetSess.lastEntryHtml = patchResult.nextSource;
      }

      const origOut = patchResult.originalOuterHtml || null;
      const replOut = patchResult.replacedOuterHtml || null;
      const outerHtmlTruncated =
        Boolean(patchResult.outerHtmlTruncated) ||
        (origOut !== null && Buffer.byteLength(origOut, "utf8") > 65536) ||
        (replOut !== null && Buffer.byteLength(replOut, "utf8") > 65536);

      return {
        ok: true,
        matched: true,
        changed: Boolean(patchResult.changed),
        action: "patch-element",
        strategy: patchResult.strategy,
        originalOuterHtml: outerHtmlTruncated ? null : origOut,
        replacedOuterHtml: outerHtmlTruncated ? null : replOut,
        ...(outerHtmlTruncated ? { outerHtmlTruncated: true } : {}),
        filePath: targetReal,
      };
    }

    if (
      normAction === "pause-watch" ||
      normAction === "resume-watch" ||
      normAction === "toggle-watch" ||
      typeof watchPaused === "boolean"
    ) {
      let nextPaused;
      if (normAction === "pause-watch") nextPaused = true;
      else if (normAction === "resume-watch") nextPaused = false;
      else if (typeof watchPaused === "boolean") nextPaused = watchPaused;
      else nextPaused = active ? active.watchEnabled : false;

      watcher.setPaused(nextPaused);
      if (active) {
        active.watchEnabled = !nextPaused;
      }
      return {
        ok: true,
        action: action || (nextPaused ? "pause-watch" : "resume-watch"),
        watchEnabled: !nextPaused,
        sessionId: active?.id ?? null,
      };
    }

    if (normAction === "reload") {
      if (!active) {
        return { ok: false, action: "reload", reason: "no-active-session" };
      }
      active.revision += 1;
      if (active.sourceKind === "file" && active.realEntryPath && active.kind === "html") {
        try {
          const fresh = stripBom(fs.readFileSync(active.realEntryPath, "utf8"));
          active.lastEntryHtml = fresh;
          active.motionHint = applyMotionOverrides(
            analyzeMotionHints(fresh),
            state.stageOverrides[active.realEntryPath],
          );
        } catch {
          // ignore read error
        }
      }
      const now = Date.now();
      onBroadcast?.(active.id, {
        type: "html",
        kind: "html",
        relPath: active.relPosixPath || "",
        path: active.relPosixPath || "",
        revision: active.revision,
        changedAt: now,
        ts: now,
      });
      return {
        ok: true,
        action: "reload",
        revision: active.revision,
        sessionId: active.id,
      };
    }

    // Save / update stage overrides (fps, durationSec, viewport)
    let targetPath = active?.realEntryPath || null;
    if (typeof filePath === "string" && filePath.trim()) {
      const pre = preflightPathSafety(filePath.trim());
      if (pre.ok) {
        try {
          targetPath = safeRealpathNative(filePath.trim());
        } catch {
          targetPath = filePath.trim();
        }
      }
    }

    const updatedOverride = targetPath ? { ...(state.stageOverrides[targetPath] || {}) } : {};
    if (typeof fps === "number" && Number.isFinite(fps) && fps > 0) {
      updatedOverride.fps = fps;
    }
    if (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0) {
      updatedOverride.durationSec = Number(durationSec.toFixed(3));
    }
    if (typeof viewport === "string" && VALID_VIEWPORTS.has(viewport)) {
      updatedOverride.viewport = viewport;
    }

    if (targetPath && Object.keys(updatedOverride).length > 0) {
      state.stageOverrides[targetPath] = updatedOverride;
      trimStageOverrides();
      saveState();
    }

    if (active && (!targetPath || isSamePath(active.realEntryPath, targetPath))) {
      if (updatedOverride.viewport) active.viewport = updatedOverride.viewport;
      active.motionHint = applyMotionOverrides(active.motionHint, updatedOverride);
    }

    return {
      ok: true,
      action: action || "save-stage-override",
      sessionId: active?.id ?? null,
      watchEnabled: active?.watchEnabled ?? true,
      stageOverride: updatedOverride,
      motionHint: active?.motionHint ?? null,
    };
  }

  return {
    openPreview,
    getSession(sid) {
      return typeof sid === "string" ? sessions.get(sid) || null : null;
    },
    getActiveSessionId() {
      return activeSessionId;
    },
    getInlineContent(sid, inlineId) {
      const session = typeof sid === "string" ? sessions.get(sid) : null;
      if (!session || session.sourceKind !== "inline" || session.inlineId !== inlineId) {
        return null;
      }
      return inlineBuffers.get(inlineId) || null;
    },
    listWorkspaceFiles,
    control,
    trackServedFile(sid, realPath) {
      const session = sessions.get(sid);
      if (!session || session.sourceKind !== "file" || !session.realRootDir || !realPath) {
        return;
      }
      if (sid === activeSessionId) {
        watcher.trackServedFile(realPath);
      }
    },
    setSseSubscriberCount(count) {
      watcher.setSubscriberCount(count);
    },
    setOrigin(nextOrigin) {
      if (typeof nextOrigin === "string") {
        origin = nextOrigin;
      }
    },
    close() {
      watcher.close();
      sessions.clear();
      inlineBuffers.clear();
    },
  };
}
