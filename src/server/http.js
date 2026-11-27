import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeTokenEqual, validateRequestPath } from "./security.js";

const IS_WIN = process.platform === "win32";
const MAX_SSE_CLIENTS = 3;
const SSE_HEARTBEAT_MS = 20_000;
const DUMMY_TOKEN = "0".repeat(48);

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".eot": "application/vnd.ms-fontobject",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

function getCurrentDir() {
  if (typeof __dirname === "string" && __dirname.length > 0) {
    return __dirname;
  }
  if (typeof import.meta !== "undefined" && import.meta?.url) {
    return path.dirname(fileURLToPath(import.meta.url));
  }
  return process.cwd();
}

function isSamePath(a, b) {
  if (!a || !b) return false;
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function escapeAttr(val) {
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function setSecurityHeaders(res) {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

function sendPlainError(res, status, message) {
  const body = Buffer.from(message, "utf8");
  setSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Length", body.length);
  res.end(body);
}

function shouldRewriteRootUrl(urlPath) {
  if (!urlPath || !urlPath.startsWith("/")) return false;
  if (urlPath.startsWith("//")) return false;
  if (urlPath.startsWith("/s/")) return false;
  if (urlPath.startsWith("/__preview/")) return false;
  return true;
}

/**
 * Rewrites static root-relative `url('/...')` inside CSS text while excluding
 * `//...`, `/s/...`, and `/__preview/...`.
 */
export function rewriteCssRootUrls(cssText, prefix) {
  if (typeof cssText !== "string" || cssText.length === 0) return cssText;
  return cssText.replace(
    /url\(\s*(?:"(\/[^"]*)"|'(\/[^']*)'|(\/[^)'"\s]+))\s*\)/gi,
    (match, dq, sq, bare) => {
      const target = dq ?? sq ?? bare ?? "";
      if (!shouldRewriteRootUrl(target)) return match;
      const rewritten = `${prefix}${target}`;
      if (dq !== undefined) return `url("${rewritten}")`;
      if (sq !== undefined) return `url('${rewritten}')`;
      return `url(${rewritten})`;
    },
  );
}

function findTagCloseIndex(src, start) {
  let quote = 0;
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src.charCodeAt(i);
    if (quote) {
      if (ch === quote) quote = 0;
    } else if (ch === 34 /* '"' */ || ch === 39 /* "'" */) {
      quote = ch;
    } else if (ch === 62 /* '>' */) {
      return i;
    }
  }
  return -1;
}

const REWRITE_URL_ATTRS = new Set(["href", "xlink:href", "src", "poster"]);

/**
 * Quote-aware HTML/SVG opening-tag attribute rewriter.
 * Rewrites ONLY real `href`/`xlink:href`/`src`/`poster` and `style` attributes
 * (never touches `data-src`, `data-style`, or attribute-like strings inside quotes).
 */
function rewriteTagAttributes(tag, prefix) {
  const nameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(tag);
  if (!nameMatch) return tag;

  const limit = tag.length - 1; // index of '>'
  let i = nameMatch[0].length;
  let out = nameMatch[0];
  let cursor = i;

  while (i < limit) {
    while (i < limit && /\s/.test(tag[i])) i += 1;
    if (i >= limit) break;
    if (tag[i] === "/") {
      i += 1;
      continue;
    }

    const attrStart = i;
    while (i < limit && !/[\s=/>"']/.test(tag[i])) i += 1;
    if (i === attrStart) {
      i += 1;
      continue;
    }
    const lowerName = tag.slice(attrStart, i).toLowerCase();

    let k = i;
    while (k < limit && /\s/.test(tag[k])) k += 1;
    if (k < limit && tag[k] === "=") {
      k += 1;
      while (k < limit && /\s/.test(tag[k])) k += 1;
      if (k < limit && (tag[k] === '"' || tag[k] === "'")) {
        const quote = tag[k];
        const valStart = k + 1;
        let valEnd = valStart;
        while (valEnd < limit && tag[valEnd] !== quote) valEnd += 1;
        const rawVal = tag.slice(valStart, valEnd);
        const attrEnd = valEnd < limit && tag[valEnd] === quote ? valEnd + 1 : valEnd;

        if (REWRITE_URL_ATTRS.has(lowerName) && shouldRewriteRootUrl(rawVal)) {
          out += tag.slice(cursor, valStart) + `${prefix}${rawVal}`;
          cursor = valEnd;
        } else if (lowerName === "style") {
          const rewrittenStyle = rewriteCssRootUrls(rawVal, prefix);
          if (rewrittenStyle !== rawVal) {
            out += tag.slice(cursor, valStart) + rewrittenStyle;
            cursor = valEnd;
          }
        }
        i = attrEnd;
        continue;
      }
      // Unquoted value
      while (k < limit && !/[\s>]/.test(tag[k])) k += 1;
      i = k;
    }
  }

  out += tag.slice(cursor);
  return out;
}

/**
 * Rewrites static root-relative href/src/poster attributes and inline CSS
 * url('/...') in HTML/SVG while never mutating `<script>` bodies or comments,
 * and respecting quoted `>` characters inside attributes.
 */
function rewriteHtmlRootUrls(html, prefix) {
  const lower = html.toLowerCase();
  const len = html.length;
  let out = "";
  let i = 0;

  while (i < len) {
    const lt = lower.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }

    if (lt > i) {
      out += html.slice(i, lt);
    }

    // Preserve HTML comments verbatim
    if (lower.startsWith("<!--", lt)) {
      const end = lower.indexOf("-->", lt + 4);
      const next = end === -1 ? len : end + 3;
      out += html.slice(lt, next);
      i = next;
      continue;
    }

    // Preserve <script>...</script> bodies verbatim (only rewrite script opening tag src="/...")
    if (
      lower.startsWith("<script", lt) &&
      (lt + 7 === len || /[\s/>]/.test(lower[lt + 7]))
    ) {
      const openEnd = findTagCloseIndex(html, lt);
      if (openEnd === -1) {
        out += html.slice(lt);
        break;
      }
      out += rewriteTagAttributes(html.slice(lt, openEnd + 1), prefix);
      if (html[openEnd - 1] === "/") {
        i = openEnd + 1;
        continue;
      }
      const closeIdx = lower.indexOf("</script", openEnd + 1);
      if (closeIdx === -1) {
        out += html.slice(openEnd + 1);
        break;
      }
      const closeEnd = html.indexOf(">", closeIdx + 8);
      const next = closeEnd === -1 ? len : closeEnd + 1;
      out += html.slice(openEnd + 1, next);
      i = next;
      continue;
    }

    // Rewrite <style>...</style> CSS url('/...')
    if (
      lower.startsWith("<style", lt) &&
      (lt + 6 === len || /[\s/>]/.test(lower[lt + 6]))
    ) {
      const openEnd = findTagCloseIndex(html, lt);
      if (openEnd === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, openEnd + 1);
      if (html[openEnd - 1] === "/") {
        i = openEnd + 1;
        continue;
      }
      const closeIdx = lower.indexOf("</style", openEnd + 1);
      if (closeIdx === -1) {
        out += rewriteCssRootUrls(html.slice(openEnd + 1), prefix);
        break;
      }
      out += rewriteCssRootUrls(html.slice(openEnd + 1, closeIdx), prefix);
      const closeEnd = html.indexOf(">", closeIdx + 7);
      const next = closeEnd === -1 ? len : closeEnd + 1;
      out += html.slice(closeIdx, next);
      i = next;
      continue;
    }

    if (!/^<(?:\/?[a-zA-Z]|!|\?)/.test(html.slice(lt, lt + 3))) {
      out += "<";
      i = lt + 1;
      continue;
    }

    const gt = findTagCloseIndex(html, lt);
    if (gt === -1) {
      out += html.slice(lt);
      break;
    }
    out += rewriteTagAttributes(html.slice(lt, gt + 1), prefix);
    i = gt + 1;
  }

  return out;
}

/**
 * Finds the safest bridge `<script>` insertion offset strictly AFTER
 * `<meta charset>`, `<meta http-equiv>`, and `<base>` — at end of `<head>`,
 * or right after `<body>`, or appended for fragments. Never matches tags
 * inside `<script>` bodies, `<style>` bodies, `<!-- -->` comments, or quoted
 * tag attribute values containing `>`.
 */
function findBridgeInsertIndex(html) {
  const lower = html.toLowerCase();
  const len = html.length;
  let i = 0;

  let closeHeadIdx = -1;
  let afterBodyOpenIdx = -1;
  let afterCriticalMetaOrBaseIdx = -1;

  while (i < len) {
    const lt = lower.indexOf("<", i);
    if (lt === -1) break;

    // Skip comments
    if (lower.startsWith("<!--", lt)) {
      const end = lower.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Skip <script>...</script>
    if (
      lower.startsWith("<script", lt) &&
      (lt + 7 === len || /[\s/>]/.test(lower[lt + 7]))
    ) {
      const openEnd = findTagCloseIndex(html, lt);
      if (openEnd === -1) break;
      if (html[openEnd - 1] === "/") {
        i = openEnd + 1;
        continue;
      }
      const closeIdx = lower.indexOf("</script", openEnd + 1);
      if (closeIdx === -1) break;
      const closeEnd = html.indexOf(">", closeIdx + 8);
      i = closeEnd === -1 ? len : closeEnd + 1;
      continue;
    }

    // Skip <style>...</style>
    if (
      lower.startsWith("<style", lt) &&
      (lt + 6 === len || /[\s/>]/.test(lower[lt + 6]))
    ) {
      const openEnd = findTagCloseIndex(html, lt);
      if (openEnd === -1) break;
      if (html[openEnd - 1] === "/") {
        i = openEnd + 1;
        continue;
      }
      const closeIdx = lower.indexOf("</style", openEnd + 1);
      if (closeIdx === -1) break;
      const closeEnd = html.indexOf(">", closeIdx + 7);
      i = closeEnd === -1 ? len : closeEnd + 1;
      continue;
    }

    if (!/^<(?:\/?[a-zA-Z]|!|\?)/.test(html.slice(lt, lt + 3))) {
      i = lt + 1;
      continue;
    }

    const gt = findTagCloseIndex(html, lt);
    if (gt === -1) break;
    const tagLower = lower.slice(lt, gt + 1);

    if (/^<\/head[\s>]/.test(tagLower)) {
      closeHeadIdx = lt;
      break;
    }

    if (afterBodyOpenIdx === -1 && /^<body(?:[\s/>]|$)/.test(tagLower)) {
      afterBodyOpenIdx = gt + 1;
    }

    if (
      /^<base(?:[\s/>]|$)/.test(tagLower) ||
      (/^<meta(?:[\s/>]|$)/.test(tagLower) &&
        (/\bcharset\s*=/.test(tagLower) || /\bhttp-equiv\s*=/.test(tagLower)))
    ) {
      afterCriticalMetaOrBaseIdx = gt + 1;
    }

    i = gt + 1;
  }

  if (closeHeadIdx !== -1) {
    return closeHeadIdx;
  }
  if (afterBodyOpenIdx !== -1) {
    return afterBodyOpenIdx;
  }
  if (afterCriticalMetaOrBaseIdx !== -1) {
    return afterCriticalMetaOrBaseIdx;
  }
  return html.length;
}

export function injectBridgeIntoHtml(rawHtml, { prefix, bridgeNonce, sid, kind = "html" }) {
  const cleanHtml = stripBom(rawHtml);
  const rewritten = rewriteHtmlRootUrls(cleanHtml, prefix);
  const bridgeTag = `<script src="${escapeAttr(prefix)}/__preview/bridge.js" data-hlp-bridge="1" data-hlp-nonce="${escapeAttr(bridgeNonce)}" data-hlp-sid="${escapeAttr(sid)}" data-hlp-sse="${escapeAttr(prefix)}/__preview/events" data-hlp-kind="${escapeAttr(kind)}"></script>`;
  const insertAt = findBridgeInsertIndex(rewritten);
  return rewritten.slice(0, insertAt) + bridgeTag + rewritten.slice(insertAt);
}

function stripLeadingXmlAndDoctype(rawSvgText) {
  let s = stripBom(rawSvgText).trimStart();
  while (s.length > 0) {
    if (/^<\?xml\b/i.test(s)) {
      const end = s.indexOf("?>");
      if (end === -1) break;
      s = s.slice(end + 2).trimStart();
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(s)) {
      let quote = 0;
      let bracketDepth = 0;
      let foundEnd = -1;
      for (let i = 9; i < s.length; i += 1) {
        const ch = s.charCodeAt(i);
        if (quote) {
          if (ch === quote) quote = 0;
        } else if (ch === 34 /* '"' */ || ch === 39 /* "'" */) {
          quote = ch;
        } else if (ch === 91 /* '[' */) {
          bracketDepth += 1;
        } else if (ch === 93 /* ']' */ && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (ch === 62 /* '>' */ && bracketDepth === 0) {
          foundEnd = i + 1;
          break;
        }
      }
      if (foundEnd === -1) break;
      s = s.slice(foundEnd).trimStart();
      continue;
    }
    break;
  }
  return s.trim();
}

function buildStandaloneSvgDocument(rawSvgText, { prefix, bridgeNonce, sid, title }) {
  const svgBody = rewriteHtmlRootUrls(stripLeadingXmlAndDoctype(rawSvgText), prefix);

  const safeTitle = escapeAttr(title || "SVG Preview");
  const bridgeTag = `<script src="${escapeAttr(prefix)}/__preview/bridge.js" data-hlp-bridge="1" data-hlp-nonce="${escapeAttr(bridgeNonce)}" data-hlp-sid="${escapeAttr(sid)}" data-hlp-sse="${escapeAttr(prefix)}/__preview/events" data-hlp-kind="svg"></script>`;

  return [
    "<!DOCTYPE html>",
    '<html lang="en" data-hlp-svg-host="1" data-hlp-svg-bg="checker">',
    "<head>",
    '<meta charset="utf-8" />',
    `<title>${safeTitle}</title>`,
    "<style>",
    "html, body {",
    "  margin: 0;",
    "  padding: 0;",
    "  width: 100%;",
    "  height: 100%;",
    "  min-height: 100vh;",
    "}",
    "body {",
    "  display: flex;",
    "  align-items: center;",
    "  justify-content: center;",
    "  box-sizing: border-box;",
    "  padding: 16px;",
    "  overflow: auto;",
    "}",
    'html[data-hlp-svg-bg="light"] body {',
    "  background: #ffffff;",
    "  background-image: none;",
    "}",
    'html[data-hlp-svg-bg="dark"] body {',
    "  background: #14161a;",
    "  background-image: none;",
    "}",
    'html[data-hlp-svg-bg="checker"] body {',
    "  background-color: #f6f7f9;",
    "  background-image: repeating-conic-gradient(#e4e7ec 0% 25%, #f9fafb 0% 50%);",
    "  background-size: 20px 20px;",
    "}",
    "#hlp-svg-stage {",
    "  display: flex;",
    "  align-items: center;",
    "  justify-content: center;",
    "  max-width: 100%;",
    "  max-height: 100%;",
    "}",
    "#hlp-svg-stage > svg {",
    "  max-width: 100%;",
    "  max-height: calc(100vh - 32px);",
    "  width: auto;",
    "  height: auto;",
    "  display: block;",
    "}",
    "</style>",
    bridgeTag,
    "</head>",
    "<body>",
    `<div id="hlp-svg-stage">${svgBody}</div>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function readPreferredPort(portFilePath) {
  try {
    if (!fs.existsSync(portFilePath)) return 0;
    const parsed = JSON.parse(fs.readFileSync(portFilePath, "utf8"));
    const p = Number(parsed?.port);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) {
      return p;
    }
  } catch {
    // ignore corrupt/missing file
  }
  return 0;
}

function writePortAtomically(dataDir, portFilePath, port) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const payload = JSON.stringify({ port, updatedAt: new Date().toISOString() }, null, 2) + "\n";
    const tmpPath = `${portFilePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, payload, "utf8");
    try {
      fs.renameSync(tmpPath, portFilePath);
    } catch {
      fs.writeFileSync(portFilePath, payload, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  } catch {
    // non-fatal if dataDir is read-only
  }
}

function loadBridgeScript(bridgeScriptSource) {
  if (typeof bridgeScriptSource === "string" && bridgeScriptSource.length > 0) {
    return bridgeScriptSource;
  }
  if (typeof __ISCV_BUNDLED_BRIDGE_JS__ === "string" && __ISCV_BUNDLED_BRIDGE_JS__.length > 0) {
    return __ISCV_BUNDLED_BRIDGE_JS__;
  }

  const candidates = [];
  if (typeof import.meta !== "undefined" && import.meta?.url) {
    try {
      candidates.push(fileURLToPath(new URL("../bridge/bridge.js", import.meta.url)));
    } catch {
      // ignore
    }
  }
  const curDir = getCurrentDir();
  candidates.push(
    path.resolve(curDir, "../bridge/bridge.js"),
    path.resolve(curDir, "../src/bridge/bridge.js"),
    path.resolve(curDir, "../../src/bridge/bridge.js"),
  );

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        return fs.readFileSync(cand, "utf8");
      }
    } catch {
      // try next candidate
    }
  }
  return "/* iscv-live-preview bridge script unavailable */\n";
}

function parseSingleByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string") return { ok: false };
  const trimmed = rangeHeader.trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m) return { ok: false };

  const startStr = m[1];
  const endStr = m[2];
  if (startStr === "" && endStr === "") return { ok: false };
  if (totalSize <= 0) return { ok: false };

  let start;
  let end;

  if (startStr === "") {
    // Suffix byte range: bytes=-N
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? totalSize - 1 : Math.min(Number(endStr), totalSize - 1);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return { ok: false };
    }
  }

  return { ok: true, start, end };
}

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/**
 * Starts the strictly-loopback (`127.0.0.1`) HTTP preview server with
 * Host-header DNS-rebinding defense, per-session capability tokens,
 * bridge injection, standalone SVG wrapper, SSE fanout (capped at 3 clients),
 * and RFC 9110 Range serving for static assets.
 */
export async function startLoopbackServer({ dataDir, sessionManager, bridgeScriptSource } = {}) {
  const sseClients = new Set();
  let boundPort = 0;
  let boundOrigin = "";

  const isStaticBridge =
    (typeof bridgeScriptSource === "string" && bridgeScriptSource.length > 0) ||
    (typeof __ISCV_BUNDLED_BRIDGE_JS__ === "string" && __ISCV_BUNDLED_BRIDGE_JS__.length > 0);
  const cachedBridge = isStaticBridge ? loadBridgeScript(bridgeScriptSource) : null;

  function syncActiveSseCount() {
    if (typeof sessionManager?.getActiveSessionId === "function") {
      const activeId = sessionManager.getActiveSessionId();
      if (!activeId) {
        sessionManager?.setSseSubscriberCount?.(0);
        return;
      }
      let activeCount = 0;
      for (const c of sseClients) {
        if (c.sessionId === activeId) activeCount += 1;
      }
      sessionManager?.setSseSubscriberCount?.(activeCount);
      return;
    }
    sessionManager?.setSseSubscriberCount?.(sseClients.size);
  }

  function removeSseClient(client) {
    if (!sseClients.has(client)) return;
    sseClients.delete(client);
    if (client.heartbeatTimer) {
      clearInterval(client.heartbeatTimer);
      client.heartbeatTimer = null;
    }
    syncActiveSseCount();
  }

  function evictOldestSseClient() {
    const oldest = sseClients.values().next().value;
    if (!oldest) return;
    try {
      oldest.res.write('event: hlp-paused\ndata: {"reason":"max-sse-limit"}\n\n');
    } catch {
      // ignore write failure
    }
    removeSseClient(oldest);
    try {
      oldest.res.end();
    } catch {
      // ignore end failure
    }
  }

  function handleSse(req, res, session) {
    if (req.destroyed || res.destroyed || res.writableEnded) {
      return;
    }

    while (sseClients.size >= MAX_SSE_CLIENTS) {
      evictOldestSseClient();
    }

    setSecurityHeaders(res);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const client = {
      sessionId: session.id,
      res,
      heartbeatTimer: null,
    };

    try {
      res.write(": connected\n\n");
    } catch {
      try {
        res.end();
      } catch {
        // ignore
      }
      return;
    }

    if (req.destroyed || res.destroyed || res.writableEnded || res.socket?.destroyed) {
      return;
    }

    client.heartbeatTimer = setInterval(() => {
      if (req.destroyed || res.destroyed || res.writableEnded || res.socket?.destroyed) {
        removeSseClient(client);
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        removeSseClient(client);
      }
    }, SSE_HEARTBEAT_MS);
    client.heartbeatTimer.unref?.();

    sseClients.add(client);
    syncActiveSseCount();

    const cleanup = () => removeSseClient(client);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    if (req.destroyed || res.destroyed || res.writableEnded || res.socket?.destroyed) {
      cleanup();
    }
  }

  const server = http.createServer((req, res) => {
    setSecurityHeaders(res);

    // 1. Strict HTTP method guard
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendPlainError(res, 405, "Method Not Allowed");
      return;
    }

    // 2. Strict loopback peer IP guard
    const remoteAddr = req.socket?.remoteAddress || "";
    if (remoteAddr !== "127.0.0.1" && remoteAddr !== "::ffff:127.0.0.1") {
      sendPlainError(res, 403, "Forbidden");
      return;
    }

    // 3. Strict Host header guard (DNS rebinding defense)
    const expectedHost = `127.0.0.1:${boundPort}`;
    if (req.headers.host !== expectedHost) {
      sendPlainError(res, 403, "Forbidden");
      return;
    }

    // 4. Parse raw pathname BEFORE any URL normalization so '..' is never collapsed
    const rawUrl = req.url || "";
    const hashIdx = rawUrl.indexOf("#");
    const noHash = hashIdx === -1 ? rawUrl : rawUrl.slice(0, hashIdx);
    const qIdx = noHash.indexOf("?");
    const rawPathname = qIdx === -1 ? noHash : noHash.slice(0, qIdx);
    const rawQuery = qIdx === -1 ? "" : noHash.slice(qIdx + 1);

    const routeMatch = /^\/s\/([^/]+)\/([^/]+)\/(.*)$/.exec(rawPathname);
    if (!routeMatch) {
      sendPlainError(res, 404, "Not Found");
      return;
    }

    const sid = routeMatch[1];
    const tok = routeMatch[2];
    const rawRest = routeMatch[3];

    const session = sessionManager?.getSession?.(sid);
    const tokenOk = timingSafeTokenEqual(tok, session ? session.token : DUMMY_TOKEN);
    if (!session) {
      sendPlainError(res, 404, "Not Found");
      return;
    }
    if (!tokenOk) {
      sendPlainError(res, 403, "Forbidden");
      return;
    }

    const prefix = `/s/${sid}/${tok}`;
    const searchParams = new URLSearchParams(rawQuery);
    const isRaw = searchParams.get("raw") === "1";

    // 5. Special endpoints
    if (rawRest === "__preview/bridge.js") {
      const scriptText = cachedBridge ?? loadBridgeScript(bridgeScriptSource);
      const buf = Buffer.from(scriptText, "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
      res.setHeader("Content-Length", buf.length);
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(buf);
      }
      return;
    }

    if (rawRest === "__preview/events") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        sendPlainError(res, 405, "Method Not Allowed");
        return;
      }
      handleSse(req, res, session);
      return;
    }

    const inlineMatch = /^__inline\/([a-zA-Z0-9_-]+)\.html$/.exec(rawRest);
    if (inlineMatch) {
      const inlineId = inlineMatch[1];
      const inlineRec = sessionManager?.getInlineContent?.(session.id, inlineId);
      if (!inlineRec) {
        sendPlainError(res, 404, "Not Found");
        return;
      }
      const htmlOut =
        inlineRec.kind === "svg"
          ? buildStandaloneSvgDocument(inlineRec.html, {
              prefix,
              bridgeNonce: session.bridgeNonce,
              sid: session.id,
              title: inlineRec.title || session.title,
            })
          : injectBridgeIntoHtml(inlineRec.html, {
              prefix,
              bridgeNonce: session.bridgeNonce,
              sid: session.id,
              kind: "html",
            });
      const buf = Buffer.from(htmlOut, "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Length", buf.length);
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(buf);
      }
      return;
    }

    // 6. Workspace file serving under session.realRootDir
    if (!session.realRootDir) {
      sendPlainError(res, 404, "Not Found");
      return;
    }

    const val = validateRequestPath(session.realRootDir, rawRest);
    if (!val.ok) {
      const msg =
        val.status === 404 ? "Not Found" : val.status === 400 ? "Bad Request" : "Forbidden";
      sendPlainError(res, val.status, msg);
      return;
    }

    sessionManager?.trackServedFile?.(session.id, val.realPath);

    const ext = path.extname(val.realPath).toLowerCase();
    const isEntryFile = isSamePath(val.realPath, session.realEntryPath);
    const secFetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();

    // Entry HTML (or navigated document HTML): inject bridge, rewrite root-relative URLs,
    // ignore Range / no Accept-Ranges (D-07), never mutate file on disk.
    if (
      (ext === ".html" || ext === ".htm") &&
      !isRaw &&
      (isEntryFile || secFetchDest === "iframe" || secFetchDest === "document")
    ) {
      let rawHtml;
      try {
        rawHtml = fs.readFileSync(val.realPath, "utf8");
      } catch {
        sendPlainError(res, 404, "Not Found");
        return;
      }
      const injected = injectBridgeIntoHtml(rawHtml, {
        prefix,
        bridgeNonce: session.bridgeNonce,
        sid: session.id,
        kind: "html",
      });
      const buf = Buffer.from(injected, "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Length", buf.length);
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(buf);
      }
      return;
    }

    // Standalone Entry .svg: wrap in inspectable SVG host document + inject bridge
    if (ext === ".svg" && isEntryFile && !isRaw) {
      let rawSvg;
      try {
        rawSvg = fs.readFileSync(val.realPath, "utf8");
      } catch {
        sendPlainError(res, 404, "Not Found");
        return;
      }
      const wrapped = buildStandaloneSvgDocument(rawSvg, {
        prefix,
        bridgeNonce: session.bridgeNonce,
        sid: session.id,
        title: session.title || path.basename(val.realPath),
      });
      const buf = Buffer.from(wrapped, "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Length", buf.length);
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(buf);
      }
      return;
    }

    // Static CSS: rewrite static root-relative url('/...')
    if (ext === ".css" && !isRaw) {
      let rawCss;
      try {
        rawCss = fs.readFileSync(val.realPath, "utf8");
      } catch {
        sendPlainError(res, 404, "Not Found");
        return;
      }
      const rewritten = rewriteCssRootUrls(stripBom(rawCss), prefix);
      const buf = Buffer.from(rewritten, "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      res.setHeader("Content-Length", buf.length);
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(buf);
      }
      return;
    }

    // All other static assets (including sub-resource .svg and ?raw=1) with RFC 9110 Range support
    const mime = MIME_MAP[ext] || "application/octet-stream";
    const totalSize = val.stat.size;
    res.setHeader("Content-Type", mime);
    res.setHeader("Accept-Ranges", "bytes");

    const rangeHeader = req.headers.range;
    if (rangeHeader !== undefined) {
      const parsed = parseSingleByteRange(rangeHeader, totalSize);
      if (!parsed.ok) {
        res.statusCode = 416;
        res.setHeader("Content-Range", `bytes */${totalSize}`);
        res.setHeader("Content-Length", 0);
        res.end();
        return;
      }
      const { start, end } = parsed;
      const chunkLen = end - start + 1;
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
      res.setHeader("Content-Length", chunkLen);
      if (method === "HEAD") {
        res.end();
        return;
      }
      const stream = fs.createReadStream(val.realPath, { start, end });
      res.on("close", () => {
        if (!res.writableFinished) {
          stream.destroy();
        }
      });
      stream.on("error", () => {
        if (!res.headersSent) {
          sendPlainError(res, 404, "Not Found");
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
      return;
    }

    res.statusCode = 200;
    res.setHeader("Content-Length", totalSize);
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(val.realPath);
    res.on("close", () => {
      if (!res.writableFinished) {
        stream.destroy();
      }
    });
    stream.on("error", () => {
      if (!res.headersSent) {
        sendPlainError(res, 404, "Not Found");
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  });

  // Bind strictly to 127.0.0.1 with preferred port reuse and EADDRINUSE/EACCES fallback (D-12)
  const portFilePath = dataDir ? path.join(dataDir, "preview_port.json") : null;
  const preferredPort = portFilePath ? readPreferredPort(portFilePath) : 0;

  if (preferredPort > 0) {
    try {
      await listenOnce(server, preferredPort);
    } catch (err) {
      if (err?.code === "EADDRINUSE" || err?.code === "EACCES") {
        await listenOnce(server, 0);
      } else {
        throw err;
      }
    }
  } else {
    await listenOnce(server, 0);
  }

  const addr = server.address();
  boundPort = typeof addr === "object" && addr ? addr.port : 0;
  boundOrigin = `http://127.0.0.1:${boundPort}`;

  if (dataDir && portFilePath && boundPort > 0) {
    writePortAtomically(dataDir, portFilePath, boundPort);
  }
  sessionManager?.setOrigin?.(boundOrigin);

  function broadcastChange(sessionId, payload, eventName = "change") {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of Array.from(sseClients)) {
      if (sessionId && client.sessionId !== sessionId) continue;
      try {
        client.res.write(serialized);
      } catch {
        removeSseClient(client);
      }
    }
  }

  function getSseCount() {
    return sseClients.size;
  }

  function close() {
    for (const client of Array.from(sseClients)) {
      removeSseClient(client);
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    return new Promise((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      server.close(() => resolve());
    });
  }

  return {
    port: boundPort,
    origin: boundOrigin,
    server,
    broadcastChange,
    getSseCount,
    close,
  };
}
