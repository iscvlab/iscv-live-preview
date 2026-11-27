import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const IS_WIN = process.platform === "win32";
const IS_DARWIN = process.platform === "darwin";

const RESERVED_WIN_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const WORKSPACE_MARKERS = [
  ".git",
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "AGENTS.md",
  "GEMINI.md",
  ".vscode",
  ".antigravity",
];

const MAX_RELATIVE_REF_HOPS = 8;

function stripExtendedPrefix(p) {
  if (typeof p !== "string") return "";
  if (p.startsWith("\\\\?\\UNC\\")) {
    return "\\\\" + p.slice(8);
  }
  if (p.startsWith("\\\\?\\")) {
    return p.slice(4);
  }
  return p;
}

function normalizeForCompare(p) {
  const resolved = path.resolve(stripExtendedPrefix(p));
  const root = path.parse(resolved).root;
  let cleaned = resolved;
  if (cleaned.length > root.length) {
    cleaned = cleaned.replace(/[\\/]+$/, "");
  }
  return IS_WIN ? cleaned.toLowerCase() : cleaned;
}

function safeRealpathNative(p) {
  try {
    return stripExtendedPrefix(fs.realpathSync.native(p));
  } catch (err) {
    if (IS_DARWIN && (err?.code === "ENOENT" || err?.code === "ENOTDIR")) {
      const nfc = p.normalize("NFC");
      if (nfc !== p) {
        try {
          return stripExtendedPrefix(fs.realpathSync.native(nfc));
        } catch {
          // fall through to NFD
        }
      }
      const nfd = p.normalize("NFD");
      if (nfd !== p) {
        try {
          return stripExtendedPrefix(fs.realpathSync.native(nfd));
        } catch {
          // fall through
        }
      }
    }
    throw err;
  }
}

function isContainedIn(rootDir, targetPath, { allowEqual = false } = {}) {
  const normRoot = normalizeForCompare(rootDir);
  const normTarget = normalizeForCompare(targetPath);
  const rel = path.relative(normRoot, normTarget);
  if (rel === "") return allowEqual;
  if (
    rel === ".." ||
    rel.startsWith(".." + path.sep) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

function buildForbiddenSets() {
  const exactSet = new Set();
  const prefixSet = new Set();

  const addExact = (p) => {
    if (!p) return;
    exactSet.add(normalizeForCompare(p));
    try {
      exactSet.add(normalizeForCompare(safeRealpathNative(p)));
    } catch {
      // path may not exist on this OS
    }
  };

  const addPrefix = (p) => {
    if (!p) return;
    prefixSet.add(normalizeForCompare(p));
    try {
      prefixSet.add(normalizeForCompare(safeRealpathNative(p)));
    } catch {
      // ignore
    }
  };

  // Home directory and every ancestor up to filesystem root
  const home = os.homedir();
  if (home) {
    let cur = path.resolve(home);
    while (true) {
      addExact(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    // Broad user folders directly under homedir
    for (const sub of [
      "Desktop",
      "Documents",
      "Downloads",
      "AppData",
      path.join("AppData", "Local"),
      path.join("AppData", "Roaming"),
      path.join("AppData", "LocalLow"),
      "Library",
    ]) {
      addExact(path.join(home, sub));
    }
  }

  // Temp root itself is forbidden (subdirs inside tmpdir are allowed)
  const tmp = os.tmpdir();
  if (tmp) {
    addExact(tmp);
  }

  if (IS_WIN) {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    addPrefix(sysRoot);
    const progFiles = process.env.ProgramFiles || "C:\\Program Files";
    const progFiles86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const progData = process.env.ProgramData || "C:\\ProgramData";
    addPrefix(progFiles);
    addPrefix(progFiles86);
    addPrefix(progData);
    addExact("C:\\Users");
    addExact("C:\\");
  } else {
    for (const sysDir of [
      "/etc",
      "/usr",
      "/bin",
      "/sbin",
      "/lib",
      "/lib64",
      "/proc",
      "/sys",
      "/dev",
      "/root",
      "/System",
      "/private/etc",
    ]) {
      addPrefix(sysDir);
    }
    for (const broad of ["/", "/tmp", "/private/tmp", "/var", "/private/var", "/opt", "/Users", "/home", "/Library"]) {
      addExact(broad);
    }
  }

  return { exactSet, prefixSet };
}

const FORBIDDEN_SETS = buildForbiddenSets();

/**
 * Case-insensitive sensitive-file / credential segment denylist.
 */
export function isSensitiveSegment(seg) {
  if (typeof seg !== "string" || seg.length === 0) return false;
  const lower = seg.trim().toLowerCase();
  if (!lower) return false;
  if (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === ".git" ||
    lower === ".ssh" ||
    lower === ".aws" ||
    lower === ".gnupg" ||
    lower === ".npmrc" ||
    lower === ".pypirc" ||
    lower === ".netrc" ||
    lower === "credentials.json" ||
    lower.startsWith("id_rsa") ||
    lower.startsWith("id_ed25519") ||
    lower.startsWith("secrets.") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx")
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true if dirPath is a forbidden preview root (drive root, homedir or
 * its ancestors, Desktop/Documents/Downloads/AppData, /etc, /usr, Windows, etc.).
 */
export function isForbiddenRoot(dirPath) {
  if (typeof dirPath !== "string" || dirPath.trim().length === 0) return true;

  // Cross-platform lexical check before path.resolve (e.g. "/etc" on win32)
  const rawPosix = stripExtendedPrefix(dirPath.trim())
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (
    rawPosix === "" ||
    rawPosix === "/etc" ||
    rawPosix.startsWith("/etc/") ||
    rawPosix === "/usr" ||
    rawPosix.startsWith("/usr/") ||
    rawPosix === "/bin" ||
    rawPosix.startsWith("/bin/") ||
    rawPosix === "/sbin" ||
    rawPosix.startsWith("/sbin/") ||
    rawPosix === "/proc" ||
    rawPosix.startsWith("/proc/") ||
    rawPosix === "/sys" ||
    rawPosix.startsWith("/sys/") ||
    rawPosix === "/dev" ||
    rawPosix.startsWith("/dev/") ||
    rawPosix === "/root" ||
    rawPosix.startsWith("/root/") ||
    rawPosix === "/system" ||
    rawPosix.startsWith("/system/") ||
    /^[a-z]:$/.test(rawPosix) ||
    /^[a-z]:\/windows(\/|$)/.test(rawPosix)
  ) {
    return true;
  }

  for (const seg of rawPosix.split("/").filter(Boolean)) {
    if (isSensitiveSegment(seg)) return true;
  }

  let resolved;
  try {
    resolved = path.resolve(stripExtendedPrefix(dirPath));
  } catch {
    return true;
  }

  const parsed = path.parse(resolved);
  if (normalizeForCompare(resolved) === normalizeForCompare(parsed.root)) {
    return true;
  }

  // Also check canonical realpath if it exists
  const candidates = [resolved];
  try {
    const real = safeRealpathNative(resolved);
    if (real !== resolved) candidates.push(real);
  } catch {
    // Non-existent dir still checked lexically
  }

  for (const cand of candidates) {
    const norm = normalizeForCompare(cand);
    const candRoot = normalizeForCompare(path.parse(cand).root);
    if (norm === candRoot) return true;
    if (FORBIDDEN_SETS.exactSet.has(norm)) return true;

    for (const pref of FORBIDDEN_SETS.prefixSet) {
      if (norm === pref || norm.startsWith(pref + path.sep)) {
        return true;
      }
    }

    // Check platform-agnostic Windows / POSIX system names even across OS tests
    const posixLower = cand.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (
      posixLower === "/etc" ||
      posixLower.startsWith("/etc/") ||
      posixLower === "/usr" ||
      posixLower.startsWith("/usr/") ||
      posixLower === "/proc" ||
      posixLower.startsWith("/proc/") ||
      posixLower === "/sys" ||
      posixLower.startsWith("/sys/") ||
      posixLower === "/dev" ||
      posixLower.startsWith("/dev/") ||
      posixLower === "/root" ||
      posixLower.startsWith("/root/") ||
      /^[a-z]:\/windows(\/|$)/.test(posixLower)
    ) {
      return true;
    }

    const candSegments = cand.split(/[\\/]+/).filter(Boolean);
    for (const seg of candSegments) {
      if (isSensitiveSegment(seg)) return true;
    }
  }

  return false;
}

/**
 * Pre-fs lexical safety validation for raw file or request paths.
 * Rejects NUL bytes, optional malformed percent-encoding (when `decodePercent: true`),
 * UNC/extended paths, Windows drive-relative paths, NTFS ADS colons, and
 * Windows reserved device names.
 */
export function preflightPathSafety(rawPath, { decodePercent = false } = {}) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { ok: false, status: 400, reason: "empty-path" };
  }

  // 1. NUL byte check
  if (rawPath.includes("\0")) {
    return { ok: false, status: 400, reason: "nul-byte" };
  }

  // 2. Percent-encoding check (opt-in for URL-encoded paths; local OS paths may contain literal '%')
  if (decodePercent && rawPath.includes("%")) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      return { ok: false, status: 400, reason: "malformed-percent-encoding" };
    }
    if (decoded.includes("\0")) {
      return { ok: false, status: 400, reason: "encoded-nul-byte" };
    }
  }

  // 3. UNC or extended-length paths (\\server\share, \\?\..., //server/share)
  if (/^(\\\\|\/\/)/.test(rawPath)) {
    return { ok: false, status: 403, reason: "unc-or-extended-path" };
  }

  // 4. Windows drive-relative paths (e.g. C:foo.html, C:..\bar, C:)
  if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
    return { ok: false, status: 403, reason: "windows-drive-relative" };
  }

  // 5. NTFS Alternate Data Streams (any ':' after valid drive index 1, or any ':' without drive prefix)
  const hasDrivePrefix = /^[a-zA-Z]:[\\/]/.test(rawPath);
  if (hasDrivePrefix) {
    if (rawPath.indexOf(":", 2) !== -1) {
      return { ok: false, status: 403, reason: "ntfs-ads-disallowed" };
    }
  } else if (rawPath.includes(":")) {
    return { ok: false, status: 403, reason: "ntfs-ads-disallowed" };
  }

  // 6. Windows reserved device names in any segment
  const body = hasDrivePrefix ? rawPath.slice(3) : rawPath;
  const segments = body.split(/[\\/]/);
  for (const seg of segments) {
    if (!seg) continue;
    const trimmed = seg.replace(/\s+$/, "");
    if (RESERVED_WIN_DEVICE_RE.test(trimmed)) {
      return { ok: false, status: 403, reason: "windows-reserved-device" };
    }
  }

  return { ok: true };
}

/**
 * Validates an incoming HTTP relative request path strictly inside realRootDir.
 * Runs lexical rejection, segment-by-segment decoding, realpath canonicalization
 * (with macOS NFC/NFD fallback), canonical containment, stat.isFile(), and
 * sensitive-segment denylist checks on BOTH requested and canonical segments.
 */
export function validateRequestPath(realRootDir, rawRelPath) {
  if (typeof realRootDir !== "string" || realRootDir.length === 0) {
    return { ok: false, status: 403, reason: "invalid-root" };
  }
  if (typeof rawRelPath !== "string" || rawRelPath.length === 0) {
    return { ok: false, status: 400, reason: "empty-path" };
  }

  // Pre-decode strict checks: raw NUL, raw backslash, encoded backslash, encoded NUL, UNC/leading slash
  if (rawRelPath.includes("\0") || /%00/i.test(rawRelPath)) {
    return { ok: false, status: 400, reason: "nul-byte" };
  }
  if (rawRelPath.includes("\\") || /%5c/i.test(rawRelPath)) {
    return { ok: false, status: 400, reason: "backslash-disallowed" };
  }
  if (/^(\\\\|\/\/)/.test(rawRelPath)) {
    return { ok: false, status: 403, reason: "unc-or-extended-path" };
  }
  if (rawRelPath.startsWith("/") || /^[a-zA-Z]:/.test(rawRelPath)) {
    return { ok: false, status: 403, reason: "absolute-path-disallowed" };
  }

  // Decode segment-by-segment so encoded '/' (%2f) and '..' cannot smuggle across segments
  const rawSegments = rawRelPath.split("/");
  const decodedSegments = [];

  for (const rawSeg of rawSegments) {
    if (rawSeg.length === 0) {
      return { ok: false, status: 400, reason: "empty-segment" };
    }
    let decoded;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { ok: false, status: 400, reason: "malformed-percent-encoding" };
    }

    if (
      decoded.length === 0 ||
      decoded.includes("\0") ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return { ok: false, status: 400, reason: "illegal-segment-character" };
    }

    if (decoded === "..") {
      return { ok: false, status: 403, reason: "path-traversal" };
    }

    if (decoded.includes(":")) {
      return { ok: false, status: 403, reason: "ntfs-ads-disallowed" };
    }

    const trimmed = decoded.replace(/\s+$/, "");
    if (RESERVED_WIN_DEVICE_RE.test(trimmed)) {
      return { ok: false, status: 403, reason: "windows-reserved-device" };
    }

    if (isSensitiveSegment(decoded)) {
      return { ok: false, status: 403, reason: "sensitive-file-denied" };
    }

    if (decoded !== ".") {
      decodedSegments.push(decoded);
    }
  }

  if (decodedSegments.length === 0) {
    return { ok: false, status: 403, reason: "empty-target" };
  }

  // Canonicalize root dir
  let canonRoot;
  try {
    canonRoot = safeRealpathNative(realRootDir);
  } catch {
    return { ok: false, status: 403, reason: "invalid-root" };
  }

  // Lexical resolution & containment check
  const joinedRel = decodedSegments.join(path.sep);
  if (path.isAbsolute(joinedRel) || /^[a-zA-Z]:/.test(joinedRel)) {
    return { ok: false, status: 403, reason: "absolute-path-disallowed" };
  }

  const candidate = path.resolve(canonRoot, ...decodedSegments);
  if (!isContainedIn(canonRoot, candidate, { allowEqual: false })) {
    return { ok: false, status: 403, reason: "lexical-escape" };
  }

  // Canonical realpath resolution (catches symlinks / junctions)
  let realTarget;
  try {
    realTarget = safeRealpathNative(candidate);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { ok: false, status: 404, reason: "not-found" };
    }
    if (err?.code === "EACCES" || err?.code === "EPERM") {
      return { ok: false, status: 403, reason: "access-denied" };
    }
    return { ok: false, status: 404, reason: "not-found" };
  }

  // Canonical containment check (case-folded on win32)
  if (!isContainedIn(canonRoot, realTarget, { allowEqual: false })) {
    return { ok: false, status: 403, reason: "symlink-escape" };
  }

  // Sensitive-segment denylist check against resolved canonical segments
  const relCanon = path.relative(canonRoot, realTarget);
  const canonSegments = relCanon.split(/[\\/]/).filter(Boolean);
  for (const seg of canonSegments) {
    if (isSensitiveSegment(seg)) {
      return { ok: false, status: 403, reason: "sensitive-file-denied" };
    }
    const trimmed = seg.replace(/\s+$/, "");
    if (RESERVED_WIN_DEVICE_RE.test(trimmed)) {
      return { ok: false, status: 403, reason: "windows-reserved-device" };
    }
  }

  // Require regular file
  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { ok: false, status: 404, reason: "not-found" };
    }
    return { ok: false, status: 403, reason: "stat-failed" };
  }

  if (!stat.isFile()) {
    return { ok: false, status: 403, reason: "not-a-file" };
  }

  return {
    ok: true,
    status: 200,
    realPath: realTarget,
    relPosixPath: toPosixRelPath(canonRoot, realTarget),
    stat,
  };
}

function countUpwardHops(rawRef) {
  if (typeof rawRef !== "string") return 0;
  let ref = rawRef.trim();
  if (!ref) return 0;
  // Strip query and fragment
  const q = ref.indexOf("?");
  if (q !== -1) ref = ref.slice(0, q);
  const h = ref.indexOf("#");
  if (h !== -1) ref = ref.slice(0, h);
  ref = ref.trim();
  if (!ref) return 0;

  // Exclude absolute URLs, protocols, protocol-relative, and root-relative paths
  if (
    ref.startsWith("/") ||
    ref.startsWith("//") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)
  ) {
    return 0;
  }

  const normalized = ref.replace(/\\/g, "/");
  const parts = normalized.split("/");
  let depth = 0;
  let maxUp = 0;

  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      depth -= 1;
      if (-depth > maxUp) {
        maxUp = -depth;
      }
    } else {
      depth += 1;
    }
  }

  return Math.min(maxUp, MAX_RELATIVE_REF_HOPS);
}

/**
 * Parses HTML/CSS/JS relative references (src=, href=, poster=, srcset=,
 * CSS url(...), JS import) and returns the maximum upward `../` hop depth
 * (clamped to 0..8).
 */
export function extractRelativeRefMaxDepth(htmlSource) {
  if (typeof htmlSource !== "string" || htmlSource.length === 0) return 0;

  let maxHops = 0;
  const consider = (ref) => {
    const hops = countUpwardHops(ref);
    if (hops > maxHops) maxHops = hops;
  };

  // HTML attributes: src, href, poster, data
  const attrRe = /\b(?:src|href|poster|data)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi;
  let m;
  while ((m = attrRe.exec(htmlSource)) !== null) {
    consider(m[1] ?? m[2] ?? m[3] ?? "");
  }

  // HTML srcset attribute (comma-separated candidates)
  const srcsetRe = /\bsrcset\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  while ((m = srcsetRe.exec(htmlSource)) !== null) {
    const val = m[1] ?? m[2] ?? "";
    for (const item of val.split(",")) {
      const urlPart = item.trim().split(/\s+/)[0];
      if (urlPart) consider(urlPart);
    }
  }

  // CSS url(...)
  const cssUrlRe = /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi;
  while ((m = cssUrlRe.exec(htmlSource)) !== null) {
    consider(m[1] ?? m[2] ?? m[3] ?? "");
  }

  // JS static & dynamic import / export from
  const jsImportRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?(?:"([^"]+)"|'([^']+)')/g;
  while ((m = jsImportRe.exec(htmlSource)) !== null) {
    consider(m[1] ?? m[2] ?? "");
  }

  const jsDynamicImportRe = /\bimport\s*\(\s*(?:"([^"]+)"|'([^']+)')\s*\)/g;
  while ((m = jsDynamicImportRe.exec(htmlSource)) !== null) {
    consider(m[1] ?? m[2] ?? "");
  }

  return Math.min(maxHops, MAX_RELATIVE_REF_HOPS);
}

/**
 * 5-tier preview root resolution cascade:
 *  Tier 1: explicitRootDir (must be real ancestor of realFilePath and NOT forbidden)
 *  Tier 2: deepest mcpRoots entry that is an ancestor of realFilePath and NOT forbidden
 *  Tier 3: nearest ancestor with a workspace marker, stopping strictly below forbidden roots
 *  Tier 4: static relative-ref ceiling (up to 8 `../` hops), strictly clamped below forbidden roots
 *  Tier 5: path.dirname(realFilePath)
 */
export function resolvePreviewRoot({ filePath, explicitRootDir, mcpRoots, htmlSource }) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("filePath is required to resolve preview root");
  }

  const pre = preflightPathSafety(filePath);
  if (!pre.ok) {
    throw new Error(`Unsafe filePath: ${pre.reason}`);
  }

  const realFilePath = safeRealpathNative(filePath);
  const entryDir = path.dirname(realFilePath);

  // Tier 1: explicitRootDir (fail closed if unsafe, forbidden, or not an ancestor)
  if (explicitRootDir !== undefined && explicitRootDir !== null && explicitRootDir !== "") {
    const rootPre = preflightPathSafety(explicitRootDir);
    if (!rootPre.ok) {
      throw new Error(`Unsafe explicitRootDir: ${rootPre.reason}`);
    }
    let realExplicit;
    try {
      realExplicit = safeRealpathNative(explicitRootDir);
    } catch {
      throw new Error("explicitRootDir does not exist");
    }
    const st = fs.statSync(realExplicit);
    if (!st.isDirectory()) {
      throw new Error("explicitRootDir must be a directory");
    }
    if (isForbiddenRoot(realExplicit)) {
      throw new Error("explicitRootDir is a forbidden preview root");
    }
    if (!isContainedIn(realExplicit, realFilePath, { allowEqual: false })) {
      throw new Error("explicitRootDir must be an ancestor of filePath");
    }
    return realExplicit;
  }

  // Tier 2: deepest mcpRoots entry that is an ancestor of realFilePath and not forbidden
  if (Array.isArray(mcpRoots) && mcpRoots.length > 0) {
    let deepest = null;
    for (const candidateRoot of mcpRoots) {
      if (typeof candidateRoot !== "string" || !candidateRoot.trim()) continue;
      if (!preflightPathSafety(candidateRoot).ok) continue;
      let realRoot;
      try {
        realRoot = safeRealpathNative(candidateRoot);
        if (!fs.statSync(realRoot).isDirectory()) continue;
      } catch {
        continue;
      }
      if (isForbiddenRoot(realRoot)) continue;
      if (!isContainedIn(realRoot, realFilePath, { allowEqual: false })) continue;
      if (!deepest || realRoot.length > deepest.length) {
        deepest = realRoot;
      }
    }
    if (deepest) return deepest;
  }

  // Tier 3: walk up from entryDir for workspace markers, stopping strictly below forbidden roots
  {
    let cur = entryDir;
    while (cur && !isForbiddenRoot(cur)) {
      for (const marker of WORKSPACE_MARKERS) {
        try {
          if (fs.existsSync(path.join(cur, marker))) {
            return cur;
          }
        } catch {
          // ignore unreadable marker checks
        }
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  // Tier 4: Static Relative-Ref Ceiling (max 8 hops, strictly clamped below forbidden roots)
  {
    let source = htmlSource;
    if (typeof source !== "string") {
      const ext = path.extname(realFilePath).toLowerCase();
      if (ext === ".html" || ext === ".htm") {
        try {
          const st = fs.statSync(realFilePath);
          if (st.size > 0 && st.size <= 4 * 1024 * 1024) {
            source = fs.readFileSync(realFilePath, "utf8");
          }
        } catch {
          source = "";
        }
      }
    }

    const maxHops = extractRelativeRefMaxDepth(source || "");
    if (maxHops > 0 && !isForbiddenRoot(entryDir)) {
      let cur = entryDir;
      for (let i = 0; i < maxHops; i += 1) {
        const parent = path.dirname(cur);
        if (parent === cur || isForbiddenRoot(parent)) {
          break;
        }
        cur = parent;
      }
      if (cur !== entryDir) {
        return cur;
      }
    }
  }

  // Tier 5: entry directory fallback (fail closed on forbidden system/profile roots)
  if (isForbiddenRoot(entryDir)) {
    throw new Error("Preview root cannot be a forbidden system or profile directory");
  }
  return entryDir;
}

/**
 * Constant-time token equality check using SHA-256 + timingSafeEqual.
 */
export function timingSafeTokenEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufB.length === 0) return false;
  const hashA = crypto.createHash("sha256").update(bufA).digest();
  const hashB = crypto.createHash("sha256").update(bufB).digest();
  return crypto.timingSafeEqual(hashA, hashB) && bufA.length === bufB.length;
}

/**
 * Converts a canonical file path under realRootDir to a POSIX relative path.
 */
export function toPosixRelPath(realRootDir, realFilePath) {
  const rel = path.relative(stripExtendedPrefix(realRootDir), stripExtendedPrefix(realFilePath));
  return rel.split(path.sep).join("/").replace(/\\/g, "/");
}

/**
 * Encodes each path segment via encodeURIComponent while preserving `/`.
 */
export function encodeUrlPathSegments(posixRelPath) {
  if (typeof posixRelPath !== "string" || posixRelPath.length === 0) return "";
  return posixRelPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}
