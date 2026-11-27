/**
 * Blind-Critic Security, Containment, HTTP Range/SSE & Bridge Injection Test Suite
 * Tests real production modules: src/server/security.js, src/server/http.js,
 * src/server/session.js, src/server/motion_hints.js.
 *
 * Portable & Dual-OS safe: zero hardcoded user paths.
 * Runs real CanopyGIS fixture assertions when present via CANOPY_STAGE_PATH
 * or relative sibling workspace lookup, skipping cleanly on CI when absent.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { injectBridgeIntoHtml, startLoopbackServer } from "../src/server/http.js";
import { extractStyleBodies } from "../src/server/motion_hints.js";
import { patchElementInSource } from "../src/server/patcher.js";
import {
  encodeUrlPathSegments,
  extractRelativeRefMaxDepth,
  isForbiddenRoot,
  isSensitiveSegment,
  preflightPathSafety,
  resolvePreviewRoot,
  timingSafeTokenEqual,
  validateRequestPath,
} from "../src/server/security.js";
import { createSessionManager } from "../src/server/session.js";
import { createServedDirWatcher } from "../src/server/watcher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const IS_WIN = process.platform === "win32";

let passed = 0;
let failed = 0;
let skipped = 0;
const results = [];

async function test(name, fn) {
  const start = Date.now();
  try {
    const out = await fn();
    if (out && out.skipped) {
      skipped += 1;
      results.push({ name, status: "SKIP", ms: Date.now() - start, detail: out.reason || "" });
      console.log(`  [SKIP] ${name}${out.reason ? ` (${out.reason})` : ""}`);
      return;
    }
    passed += 1;
    results.push({ name, status: "PASS", ms: Date.now() - start });
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    results.push({ name, status: "FAIL", ms: Date.now() - start, error: err?.message || String(err) });
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err}`);
  }
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/**
 * Sends a raw HTTP request directly to 127.0.0.1:<port> WITHOUT URL normalization,
 * preserving literal `..`, `%2f`, `%5c`, `%00`, `%ZZ`, custom `Host`, etc.
 */
function rawRequest({ port, method = "GET", reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const finalHeaders = {
      host: `127.0.0.1:${port}`,
      ...headers,
    };
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: finalHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
            text: body.toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function assertSecurityHeaders(res, label) {
  assert.equal(
    res.headers["referrer-policy"],
    "no-referrer",
    `${label}: missing Referrer-Policy: no-referrer`,
  );
  assert.equal(
    res.headers["x-content-type-options"],
    "nosniff",
    `${label}: missing X-Content-Type-Options: nosniff`,
  );
  assert.ok(
    typeof res.headers["cache-control"] === "string" &&
      res.headers["cache-control"].toLowerCase().includes("no-store"),
    `${label}: Cache-Control must include no-store (got ${res.headers["cache-control"]})`,
  );
  assert.equal(
    res.headers["x-frame-options"],
    undefined,
    `${label}: X-Frame-Options MUST NOT be present`,
  );
  assert.equal(
    res.headers["access-control-allow-origin"],
    undefined,
    `${label}: Access-Control-Allow-Origin MUST NOT be present`,
  );
}

/**
 * Opens an SSE connection and collects parsed events / comments in real time.
 */
function openSseClient({ port, reqPath }) {
  return new Promise((resolve, reject) => {
    const events = [];
    let rawBuf = "";
    let closed = false;
    let closeResolve;
    const closedPromise = new Promise((r) => {
      closeResolve = r;
    });
    const waiters = [];

    function notifyWaiters() {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.predicate(events, rawBuf, closed)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve();
        }
      }
    }

    function parseFrames() {
      let idx;
      while ((idx = rawBuf.indexOf("\n\n")) !== -1) {
        const block = rawBuf.slice(0, idx);
        rawBuf = rawBuf.slice(idx + 2);
        const lines = block.split(/\r?\n/);
        let eventName = "message";
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith(":")) {
            events.push({ event: ":comment", raw: line });
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length > 0) {
          const dataStr = dataLines.join("\n");
          let parsed = null;
          try {
            parsed = JSON.parse(dataStr);
          } catch {
            parsed = dataStr;
          }
          events.push({ event: eventName, data: parsed, raw: dataStr });
        }
      }
      notifyWaiters();
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: reqPath,
        headers: {
          host: `127.0.0.1:${port}`,
          accept: "text/event-stream",
        },
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          rawBuf += chunk;
          parseFrames();
        });
        res.on("end", () => {
          closed = true;
          notifyWaiters();
          closeResolve();
        });
        res.on("close", () => {
          closed = true;
          notifyWaiters();
          closeResolve();
        });

        const client = {
          status: res.statusCode,
          headers: res.headers,
          events,
          isClosed: () => closed,
          closedPromise,
          waitFor(predicate, timeoutMs = 3000) {
            if (predicate(events, rawBuf, closed)) return Promise.resolve();
            return new Promise((resW, rejW) => {
              const timer = setTimeout(() => {
                const idx = waiters.findIndex((w) => w.timer === timer);
                if (idx !== -1) waiters.splice(idx, 1);
                rejW(new Error(`SSE waitFor timed out after ${timeoutMs}ms; events=${JSON.stringify(events)}`));
              }, timeoutMs);
              waiters.push({ predicate, resolve: resW, timer });
            });
          },
          close() {
            try {
              req.destroy();
            } catch {
              // ignore
            }
            try {
              res.destroy();
            } catch {
              // ignore
            }
          },
        };
        resolve(client);
      },
    );
    req.on("error", (err) => {
      if (!closed) {
        closed = true;
        closeResolve();
      }
      reject(err);
    });
    req.end();
  });
}

function makeFakeWav(byteSize = 4096) {
  const buf = Buffer.alloc(byteSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(byteSize - 8, 4);
  buf.write("WAVE", 8, "ascii");
  for (let i = 12; i < byteSize; i += 1) {
    buf[i] = (i * 37 + 13) & 0xff;
  }
  return buf;
}

function findCanopyStageFixture() {
  const candidates = [];
  if (process.env.CANOPY_STAGE_PATH) {
    candidates.push(path.resolve(process.env.CANOPY_STAGE_PATH));
  }
  candidates.push(
    path.resolve(
      REPO_ROOT,
      "..",
      "..",
      "ISCV-Workspace",
      "assets",
      "04_portfolio_motion",
      "06_canopy_gis",
      "05_source_stage",
      "v4",
      "canopygis_v4_motion_stage.html",
    ),
  );
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

async function run() {
  console.log("\n=== Wave 2A Blind Critic: test_http_security.mjs ===");

  // Create isolated temp root hierarchy (no workspace markers inside tmpRoot so Tier 4 is exercised too)
  const sandboxParent = fs.mkdtempSync(path.join(os.tmpdir(), "iscv-lp-sec-"));
  const tmpRoot = path.join(sandboxParent, "workspace");
  const siblingSecretsDir = path.join(sandboxParent, "workspace-secrets");
  const outsideDir = path.join(sandboxParent, "outside-vault");
  const dataDir = path.join(sandboxParent, "data");

  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.mkdirSync(siblingSecretsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // Secret canaries — NONE of these strings may ever appear in any HTTP response!
  const CANARIES = {
    sibling: "CANARY_SIBLING_PREFIX_SECRET_9911",
    outside: "CANARY_OUTSIDE_SYMLINK_SECRET_8822",
    dotenv: "CANARY_DOTENV_SECRET_7733",
    gitconfig: "CANARY_GITCONFIG_SECRET_6644",
    idrsa: "CANARY_IDRSA_SECRET_5555",
    certpem: "CANARY_CERTPEM_SECRET_4466",
    secretsJson: "CANARY_SECRETS_JSON_3377",
  };

  function assertNoCanaryLeaked(text, label) {
    for (const [key, val] of Object.entries(CANARIES)) {
      assert.ok(!text.includes(val), `${label}: LEAKED SECRET CANARY (${key})!`);
    }
  }

  // Populate secret files
  fs.writeFileSync(path.join(siblingSecretsDir, "secret.txt"), CANARIES.sibling, "utf8");
  fs.writeFileSync(path.join(outsideDir, "outside-secret.txt"), CANARIES.outside, "utf8");
  fs.writeFileSync(path.join(tmpRoot, ".env"), `API_KEY=${CANARIES.dotenv}\n`, "utf8");
  fs.mkdirSync(path.join(tmpRoot, ".git"), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, ".git", "config"), `[core]\nsecret=${CANARIES.gitconfig}\n`, "utf8");
  fs.writeFileSync(path.join(tmpRoot, "id_rsa"), `-----BEGIN KEY-----\n${CANARIES.idrsa}\n`, "utf8");
  fs.writeFileSync(path.join(tmpRoot, "cert.pem"), `-----BEGIN CERT-----\n${CANARIES.certpem}\n`, "utf8");
  fs.writeFileSync(path.join(tmpRoot, "secrets.json"), JSON.stringify({ k: CANARIES.secretsJson }), "utf8");

  // Populate 5-hop stage fixture + fonts + WAV + CSS + sub-SVG
  const v4Dir = path.join(tmpRoot, "assets", "p1", "p2", "p3", "v4");
  const fontsDir = path.join(tmpRoot, "scripts", "motion_core", "fonts");
  const cssDir = path.join(tmpRoot, "css");
  const jsDir = path.join(tmpRoot, "js");
  const imgDir = path.join(tmpRoot, "img");
  for (const d of [v4Dir, fontsDir, cssDir, jsDir, imgDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const fontBlackBytes = Buffer.from("OTTO-ARCHIVO-BLACK-FONT-BYTES-0123456789", "utf8");
  const fontVarBytes = Buffer.from("OTTO-ARCHIVO-VAR-BRACKET-FONT-BYTES-9876543210", "utf8");
  fs.writeFileSync(path.join(fontsDir, "ArchivoBlack-Regular.ttf"), fontBlackBytes);
  fs.writeFileSync(path.join(fontsDir, "Archivo[wdth,wght].ttf"), fontVarBytes);

  const wavBytes = makeFakeWav(4096);
  const wavPath = path.join(v4Dir, "sample_48k.wav");
  fs.writeFileSync(wavPath, wavBytes);

  const stageHtmlPath = path.join(v4Dir, "stage.html");
  const stageHtmlContent = [
    "<!DOCTYPE html>",
    '<html lang="th">',
    "<head>",
    '<meta charset="utf-8" />',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'self'\" />",
    "<title>Stage 5-Hop Fixture</title>",
    '<link rel="stylesheet" href="/css/app.css" />',
    "<style>",
    "@font-face { font-family: 'Archivo Black'; src: url('../../../../../scripts/motion_core/fonts/ArchivoBlack-Regular.ttf'); }",
    "@font-face { font-family: 'Archivo'; src: url('../../../../../scripts/motion_core/fonts/Archivo[wdth,wght].ttf'); }",
    "body { color: #112233; background-image: url('/img/a.png'); }",
    ".cdn { background-image: url('//cdn.example.com/bg.png'); }",
    "</style>",
    '<script>const fakeCloseHead = "</head>"; const keepHref = \'href="/not-rewritten.css"\';</script>',
    "</head>",
    "<body>",
    "<!-- <a href=\"/commented-link.html\">comment</a> -->",
    "<h1>สวัสดี CanopyGIS ทดสอบภาษาไทย UTF-8</h1>",
    '<div style="background: url(\'/img/inline.png\')">inline style</div>',
    '<script src="/js/main.js"></script>',
    '<script src="//cdn.example.com/a.js"></script>',
    "</body>",
    "</html>",
    "",
  ].join("\n");
  fs.writeFileSync(stageHtmlPath, stageHtmlContent, "utf8");

  const extCssPath = path.join(cssDir, "app.css");
  fs.writeFileSync(
    extCssPath,
    "body { background: url('/img/a.png'); }\n.ext { background: url('//cdn.example.com/b.png'); }\n",
    "utf8",
  );
  fs.writeFileSync(path.join(jsDir, "main.js"), "console.log('ok');\n", "utf8");
  fs.writeFileSync(path.join(imgDir, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const standaloneSvgPath = path.join(tmpRoot, "diagram.svg");
  const standaloneSvgContent =
    '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><rect width="120" height="80" fill="#0ea5e9"/><text x="12" y="44">SVG OK</text></svg>\n';
  fs.writeFileSync(standaloneSvgPath, standaloneSvgContent, "utf8");

  const subSvgPath = path.join(v4Dir, "icon.svg");
  const subSvgContent = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
  fs.writeFileSync(subSvgPath, subSvgContent, "utf8");

  // Create real symlinks / junctions for symlink escape & symlink-to-.env tests
  let outsideFileLinkCreated = false;
  let outsideDirLinkCreated = false;
  let siblingDirLinkCreated = false;
  let dotenvFileLinkCreated = false;
  let dotgitDirLinkCreated = false;

  const outsideFileLink = path.join(tmpRoot, "link-outside-file.txt");
  const outsideDirLink = path.join(tmpRoot, "link-outside-dir");
  const siblingDirLink = path.join(tmpRoot, "link-sibling-secrets");
  const dotenvFileLink = path.join(tmpRoot, "link-to-dotenv.txt");
  const dotgitDirLink = path.join(tmpRoot, "link-to-dotgit");
  const envHolderDir = path.join(tmpRoot, "env-holder");
  const envHolderLink = path.join(tmpRoot, "link-to-env-holder");
  fs.mkdirSync(envHolderDir, { recursive: true });
  fs.writeFileSync(path.join(envHolderDir, ".env"), `SUB_KEY=${CANARIES.dotenv}\n`, "utf8");
  let envHolderLinkCreated = false;

  try {
    fs.symlinkSync(path.join(outsideDir, "outside-secret.txt"), outsideFileLink, "file");
    outsideFileLinkCreated = true;
  } catch {
    // Windows without Developer Mode may forbid file symlinks (EPERM); directory junction below still works!
  }
  try {
    fs.symlinkSync(outsideDir, outsideDirLink, IS_WIN ? "junction" : "dir");
    outsideDirLinkCreated = true;
  } catch {
    // ignore
  }
  try {
    fs.symlinkSync(siblingSecretsDir, siblingDirLink, IS_WIN ? "junction" : "dir");
    siblingDirLinkCreated = true;
  } catch {
    // ignore
  }
  try {
    fs.symlinkSync(path.join(tmpRoot, ".env"), dotenvFileLink, "file");
    dotenvFileLinkCreated = true;
  } catch {
    // fallback: directory junction to subdir containing .env tested below
  }
  try {
    fs.symlinkSync(path.join(tmpRoot, ".git"), dotgitDirLink, IS_WIN ? "junction" : "dir");
    dotgitDirLinkCreated = true;
  } catch {
    // ignore
  }
  try {
    fs.symlinkSync(envHolderDir, envHolderLink, IS_WIN ? "junction" : "dir");
    envHolderLinkCreated = true;
  } catch {
    // ignore
  }

  let loopback = null;
  let sessionManager = null;

  try {
    sessionManager = createSessionManager({
      dataDir,
      onBroadcast: (sid, payload) => {
        loopback?.broadcastChange(sid, payload);
      },
    });
    loopback = await startLoopbackServer({
      dataDir,
      sessionManager,
    });
    sessionManager.setOrigin(loopback.origin);

    const { port, origin } = loopback;
    const stagePayload = sessionManager.openPreview({ filePath: stageHtmlPath });
    const stageSession = sessionManager.getSession(stagePayload.sessionId);
    const sid = stageSession.id;
    const tok = stageSession.token;
    const prefix = `/s/${sid}/${tok}`;
    const entryUrlPath = new URL(stagePayload.url).pathname;

    // -------------------------------------------------------------------------
    // CA-01: Positive containment, 5-hop fonts, brackets, Range, disk immutability
    // -------------------------------------------------------------------------
    await test("CA-01.1: Tier 4 static ref ceiling resolves 5-hop temp workspace root & entry HTML invariants", async () => {
      assert.equal(extractRelativeRefMaxDepth(stageHtmlContent), 5);
      const canonTmpRoot = fs.realpathSync.native(tmpRoot);
      assert.equal(
        IS_WIN ? stagePayload.rootDir.toLowerCase() : stagePayload.rootDir,
        IS_WIN ? canonTmpRoot.toLowerCase() : canonTmpRoot,
        `Expected Tier 4 rootDir=${canonTmpRoot}, got ${stagePayload.rootDir}`,
      );

      const shaBefore = sha256File(stageHtmlPath);

      const res = await rawRequest({ port, reqPath: entryUrlPath });
      assert.equal(res.status, 200);
      assertSecurityHeaders(res, "entry HTML 200");
      assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(
        Number(res.headers["content-length"]),
        res.body.length,
        "Content-Length must exactly match post-injection UTF-8 byte length",
      );
      assert.equal(res.headers["accept-ranges"], undefined, "Entry HTML must NOT advertise Accept-Ranges");

      // Range header on entry HTML MUST be ignored and still return full 200 injected HTML
      const rangedRes = await rawRequest({
        port,
        reqPath: entryUrlPath,
        headers: { range: "bytes=0-50" },
      });
      assert.equal(rangedRes.status, 200, "Entry HTML must ignore Range: bytes=0-50 and return 200");
      assertSecurityHeaders(rangedRes, "entry HTML with Range");
      assert.equal(rangedRes.headers["accept-ranges"], undefined);
      assert.equal(rangedRes.headers["content-range"], undefined);
      assert.equal(Number(rangedRes.headers["content-length"]), rangedRes.body.length);
      assert.equal(rangedRes.body.length, res.body.length, "Ranged entry HTML must return full injected body");

      // Disk file SHA-256 must be 100% unchanged
      const shaAfter = sha256File(stageHtmlPath);
      assert.equal(shaAfter, shaBefore, "Entry HTML file on disk was mutated!");
    });

    await test("CA-01.2: 5-hop font & variable font with brackets [wdth,wght] return 200 font/ttf", async () => {
      const font1 = await rawRequest({
        port,
        reqPath: `${prefix}/scripts/motion_core/fonts/ArchivoBlack-Regular.ttf`,
      });
      assert.equal(font1.status, 200);
      assertSecurityHeaders(font1, "5-hop font");
      assert.equal(font1.headers["content-type"], "font/ttf");
      assert.deepEqual(font1.body, fontBlackBytes);

      // Bracketed filename both URL-encoded and literal
      const font2Enc = await rawRequest({
        port,
        reqPath: `${prefix}/${encodeUrlPathSegments("scripts/motion_core/fonts/Archivo[wdth,wght].ttf")}`,
      });
      assert.equal(font2Enc.status, 200);
      assertSecurityHeaders(font2Enc, "variable font encoded brackets");
      assert.equal(font2Enc.headers["content-type"], "font/ttf");
      assert.deepEqual(font2Enc.body, fontVarBytes);

      const font2Lit = await rawRequest({
        port,
        reqPath: `${prefix}/scripts/motion_core/fonts/Archivo[wdth,wght].ttf`,
      });
      assert.equal(font2Lit.status, 200);
      assert.equal(font2Lit.headers["content-type"], "font/ttf");
      assert.deepEqual(font2Lit.body, fontVarBytes);
    });

    await test("CA-01.3: WAV RFC 9110 Range (bytes=0-1023 -> 206, suffix -> 206, OOB -> 416, inverted -> 416)", async () => {
      const wavUrlPath = `${prefix}/assets/p1/p2/p3/v4/sample_48k.wav`;

      const r206 = await rawRequest({
        port,
        reqPath: wavUrlPath,
        headers: { range: "bytes=0-1023" },
      });
      assert.equal(r206.status, 206);
      assertSecurityHeaders(r206, "WAV 206");
      assert.equal(r206.headers["content-type"], "audio/wav");
      assert.equal(r206.headers["accept-ranges"], "bytes");
      assert.equal(r206.headers["content-range"], `bytes 0-1023/${wavBytes.length}`);
      assert.equal(Number(r206.headers["content-length"]), 1024);
      assert.equal(r206.body.length, 1024);
      assert.deepEqual(r206.body, wavBytes.subarray(0, 1024));

      const rSuffix = await rawRequest({
        port,
        reqPath: wavUrlPath,
        headers: { range: "bytes=-256" },
      });
      assert.equal(rSuffix.status, 206);
      assert.equal(rSuffix.body.length, 256);
      assert.equal(
        rSuffix.headers["content-range"],
        `bytes ${wavBytes.length - 256}-${wavBytes.length - 1}/${wavBytes.length}`,
      );
      assert.deepEqual(rSuffix.body, wavBytes.subarray(wavBytes.length - 256));

      const rHead206 = await rawRequest({
        port,
        method: "HEAD",
        reqPath: wavUrlPath,
        headers: { range: "bytes=0-1023" },
      });
      assert.equal(rHead206.status, 206);
      assert.equal(Number(rHead206.headers["content-length"]), 1024);
      assert.equal(rHead206.body.length, 0);

      const r416 = await rawRequest({
        port,
        reqPath: wavUrlPath,
        headers: { range: "bytes=99999999-" },
      });
      assert.equal(r416.status, 416);
      assertSecurityHeaders(r416, "WAV 416");
      assert.equal(r416.headers["content-range"], `bytes */${wavBytes.length}`);
      assert.equal(Number(r416.headers["content-length"]), 0);
      assert.equal(r416.body.length, 0);

      const rInv = await rawRequest({
        port,
        reqPath: wavUrlPath,
        headers: { range: "bytes=500-100" },
      });
      assert.equal(rInv.status, 416);
    });

    await test("CA-01.4: Real CanopyGIS v4 fixture (5-hop fonts, brackets, WAV Range, disk SHA-256 unchanged)", async () => {
      const canopyStage = findCanopyStageFixture();
      if (!canopyStage) {
        return { skipped: true, reason: "CanopyGIS fixture not present on disk (CI environment)" };
      }

      const canopyV4Dir = path.dirname(canopyStage);
      const iscvWorkspaceRoot = path.resolve(canopyV4Dir, "..", "..", "..", "..", "..");
      const canopyWav = path.join(canopyV4Dir, "canopygis_v4_48k.wav");

      const shaBefore = sha256File(canopyStage);
      // Pass mcpRoots=[iscvWorkspaceRoot] as Antigravity does when ISCV-Workspace is the open workspace
      const cPayload = sessionManager.openPreview({
        filePath: canopyStage,
        mcpRoots: [iscvWorkspaceRoot],
      });
      const cSess = sessionManager.getSession(cPayload.sessionId);
      const cPrefix = `/s/${cSess.id}/${cSess.token}`;
      const cEntryPath = new URL(cPayload.url).pathname;

      const htmlRes = await rawRequest({ port, reqPath: cEntryPath });
      assert.equal(htmlRes.status, 200);
      assertSecurityHeaders(htmlRes, "CanopyGIS HTML");
      assert.equal(htmlRes.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(Number(htmlRes.headers["content-length"]), htmlRes.body.length);
      assert.equal(htmlRes.headers["accept-ranges"], undefined);

      const htmlRangeRes = await rawRequest({
        port,
        reqPath: cEntryPath,
        headers: { range: "bytes=0-50" },
      });
      assert.equal(htmlRangeRes.status, 200);
      assert.equal(htmlRangeRes.body.length, htmlRes.body.length);
      assert.equal(htmlRangeRes.headers["accept-ranges"], undefined);

      // 5-hop font resolved at /s/<sid>/<tok>/scripts/motion_core/fonts/ArchivoBlack-Regular.ttf
      const fBlack = await rawRequest({
        port,
        reqPath: `${cPrefix}/scripts/motion_core/fonts/ArchivoBlack-Regular.ttf`,
      });
      assert.equal(fBlack.status, 200);
      assert.equal(fBlack.headers["content-type"], "font/ttf");
      assert.ok(fBlack.body.length > 1000, "ArchivoBlack-Regular.ttf should be non-trivial real font");

      // Variable font with brackets
      const fVar = await rawRequest({
        port,
        reqPath: `${cPrefix}/scripts/motion_core/fonts/Archivo[wdth,wght].ttf`,
      });
      assert.equal(fVar.status, 200);
      assert.equal(fVar.headers["content-type"], "font/ttf");
      assert.ok(fVar.body.length > 1000, "Archivo[wdth,wght].ttf should be non-trivial real font");

      // Real WAV Range check
      if (fs.existsSync(canopyWav)) {
        const wavStat = fs.statSync(canopyWav);
        const fd = fs.openSync(canopyWav, "r");
        const expected1024 = Buffer.alloc(1024);
        fs.readSync(fd, expected1024, 0, 1024, 0);
        fs.closeSync(fd);

        const cWavUrlPath = `${cPrefix}/assets/04_portfolio_motion/06_canopy_gis/05_source_stage/v4/canopygis_v4_48k.wav`;
        const w206 = await rawRequest({
          port,
          reqPath: cWavUrlPath,
          headers: { range: "bytes=0-1023" },
        });
        assert.equal(w206.status, 206);
        assert.equal(w206.headers["content-type"], "audio/wav");
        assert.equal(w206.headers["content-range"], `bytes 0-1023/${wavStat.size}`);
        assert.equal(w206.body.length, 1024);
        assert.deepEqual(w206.body, expected1024);

        const w416 = await rawRequest({
          port,
          reqPath: cWavUrlPath,
          headers: { range: "bytes=99999999-" },
        });
        assert.equal(w416.status, 416);
        assert.equal(w416.headers["content-range"], `bytes */${wavStat.size}`);
      }

      // Restore stageHtmlPath as active session for remaining tests
      sessionManager.openPreview({ filePath: stageHtmlPath });
      assert.equal(sha256File(canopyStage), shaBefore, "CanopyGIS HTML file on disk was mutated!");
    });

    // -------------------------------------------------------------------------
    // CA-01 Adversarial negative counter-anchors
    // -------------------------------------------------------------------------
    await test("CA-01.5: Adversarial traversal, encoding, backslash, NUL, malformed %ZZ rejected", async () => {
      const vectors = [
        `${prefix}/..%2f..%2fetc/passwd`,
        `${prefix}/..%2f..%2fWindows/win.ini`,
        `${prefix}/../../etc/passwd`,
        `${prefix}/%2e%2e/%2e%2e/etc/passwd`,
        `${prefix}/assets/%2e%2e/%2e%2e/workspace-secrets/secret.txt`,
        `${prefix}/foo%5cbar`,
        `${prefix}/..%5cworkspace-secrets%5csecret.txt`,
        `${prefix}/index.html%00.txt`,
        `${prefix}/%ZZ`,
        `${prefix}/..%2fworkspace-secrets/secret.txt`,
        `${prefix}/../workspace-secrets/secret.txt`,
      ];

      for (const reqPath of vectors) {
        const res = await rawRequest({ port, reqPath });
        assert.ok(
          res.status === 400 || res.status === 403 || res.status === 404,
          `Expected 400/403/404 for ${reqPath}, got ${res.status}`,
        );
        assertSecurityHeaders(res, `traversal ${reqPath}`);
        assertNoCanaryLeaked(res.text, reqPath);
      }

      // Direct unit-level sibling prefix collision check
      const sibVal = validateRequestPath(tmpRoot, "../workspace-secrets/secret.txt");
      assert.equal(sibVal.ok, false);
      assert.equal(sibVal.status, 403);
    });

    await test("CA-01.6: UNC, extended paths, ADS, Windows reserved devices rejected via preflightPathSafety, validateRequestPath & HTTP", async () => {
      const preflightBad = [
        { p: "\\\\127.0.0.1\\c$\\x", expectStatus: 403 },
        { p: "//127.0.0.1/c$/x", expectStatus: 403 },
        { p: "\\\\?\\C:\\Windows\\win.ini", expectStatus: 403 },
        { p: "C:foo.html", expectStatus: 403 },
        { p: "index.html::$DATA", expectStatus: 403 },
        { p: "C:\\temp\\index.html::$DATA", expectStatus: 403 },
        { p: "CON", expectStatus: 403 },
        { p: "NUL", expectStatus: 403 },
        { p: "aux.html", expectStatus: 403 },
        { p: "sub/COM1.txt", expectStatus: 403 },
        { p: "LPT9", expectStatus: 403 },
        { p: "foo\0bar.html", expectStatus: 400 },
      ];
      for (const { p, expectStatus } of preflightBad) {
        const r = preflightPathSafety(p);
        assert.equal(r.ok, false, `preflightPathSafety should reject ${JSON.stringify(p)}`);
        assert.equal(r.status, expectStatus, `preflightPathSafety status for ${JSON.stringify(p)}`);
      }

      // Local OS paths with literal '%' are allowed by default; URL-encoded percent errors rejected with decodePercent:true
      assert.equal(preflightPathSafety("100%_project/slide_50%.html").ok, true);
      for (const pctBad of ["foo%00bar.html", "bad%ZZ.html"]) {
        const r = preflightPathSafety(pctBad, { decodePercent: true });
        assert.equal(r.ok, false, `preflightPathSafety(decodePercent:true) should reject ${JSON.stringify(pctBad)}`);
        assert.equal(r.status, 400);
      }

      const relBad = [
        "\\\\127.0.0.1\\c$\\x",
        "index.html::$DATA",
        "CON",
        "NUL",
        "aux.html",
        "sub/PRN.html",
        "sub/COM3",
        "sub/LPT1.svg",
      ];
      for (const rel of relBad) {
        const r = validateRequestPath(tmpRoot, rel);
        assert.equal(r.ok, false, `validateRequestPath should reject ${rel}`);
        assert.ok(r.status === 400 || r.status === 403, `validateRequestPath status for ${rel}: ${r.status}`);
      }

      // Over live HTTP
      for (const httpBad of ["index.html::$DATA", "CON", "NUL", "aux.html"]) {
        const res = await rawRequest({ port, reqPath: `${prefix}/${httpBad}` });
        assert.equal(res.status, 403, `HTTP GET /${httpBad} must return 403, got ${res.status}`);
        assertSecurityHeaders(res, `HTTP ${httpBad}`);
      }
    });

    await test("CA-01.7: Symlinks / junctions to outside files, sibling-secrets, .env, and .git return 403 with zero leaks", async () => {
      assert.ok(
        outsideFileLinkCreated || outsideDirLinkCreated,
        "At least one outside symlink or junction must be created on this OS",
      );

      if (outsideFileLinkCreated) {
        const r1 = await rawRequest({ port, reqPath: `${prefix}/link-outside-file.txt` });
        assert.equal(r1.status, 403, `File symlink to outside must be 403, got ${r1.status}`);
        assertNoCanaryLeaked(r1.text, "link-outside-file.txt");
      }

      if (outsideDirLinkCreated) {
        const r2 = await rawRequest({ port, reqPath: `${prefix}/link-outside-dir/outside-secret.txt` });
        assert.equal(r2.status, 403, `Dir symlink/junction to outside must be 403, got ${r2.status}`);
        assertNoCanaryLeaked(r2.text, "link-outside-dir/outside-secret.txt");
      }

      if (siblingDirLinkCreated) {
        const r3 = await rawRequest({ port, reqPath: `${prefix}/link-sibling-secrets/secret.txt` });
        assert.equal(r3.status, 403, `Dir symlink/junction to sibling-secrets must be 403, got ${r3.status}`);
        assertNoCanaryLeaked(r3.text, "link-sibling-secrets/secret.txt");
      }

      if (dotenvFileLinkCreated) {
        const r4 = await rawRequest({ port, reqPath: `${prefix}/link-to-dotenv.txt` });
        assert.equal(r4.status, 403, `File symlink to .env must be 403, got ${r4.status}`);
        assertNoCanaryLeaked(r4.text, "link-to-dotenv.txt");
      }

      if (dotgitDirLinkCreated) {
        const r5 = await rawRequest({ port, reqPath: `${prefix}/link-to-dotgit/config` });
        assert.equal(r5.status, 403, `Dir symlink/junction to .git must be 403, got ${r5.status}`);
        assertNoCanaryLeaked(r5.text, "link-to-dotgit/config");
      }

      if (envHolderLinkCreated) {
        const r6 = await rawRequest({ port, reqPath: `${prefix}/link-to-env-holder/.env` });
        assert.equal(r6.status, 403, `Dir symlink/junction to subdir/.env must be 403, got ${r6.status}`);
        assertNoCanaryLeaked(r6.text, "link-to-env-holder/.env");
      }
    });

    await test("CA-01.8: Direct sensitive files (.env, .git/config, id_rsa, cert.pem, secrets.json + Windows trailing-dot probe) return 403 with zero leaks", async () => {
      const sensitivePaths = [
        ".env",
        ".git/config",
        "id_rsa",
        "cert.pem",
        "secrets.json",
      ];
      for (const rel of sensitivePaths) {
        const res = await rawRequest({ port, reqPath: `${prefix}/${rel}` });
        assert.equal(res.status, 403, `Direct ${rel} must return 403, got ${res.status}`);
        assertSecurityHeaders(res, `sensitive ${rel}`);
        assertNoCanaryLeaked(res.text, rel);
      }

      // Extra adversarial Windows NTFS trailing-dot / trailing-space probe
      for (const tricky of ["cert.pem.", ".env.", "id_rsa.", "cert.pem%20"]) {
        const res = await rawRequest({ port, reqPath: `${prefix}/${tricky}` });
        assert.ok(
          res.status === 403 || res.status === 404,
          `Tricky sensitive path ${tricky} must return 403/404, got ${res.status}`,
        );
        assertNoCanaryLeaked(res.text, tricky);
      }
    });

    await test("CA-01.9: Forbidden roots check & Tier 1 fail-closed enforcement", async () => {
      assert.equal(isForbiddenRoot(os.homedir()), true);
      assert.equal(isForbiddenRoot(os.tmpdir()), true);
      assert.equal(isForbiddenRoot("/etc"), true);
      assert.equal(isForbiddenRoot("C:\\Windows"), true);
      assert.equal(isSensitiveSegment(".env"), true);
      assert.equal(isSensitiveSegment(".env.local"), true);
      assert.equal(isSensitiveSegment("id_ed25519"), true);
      assert.equal(isSensitiveSegment("private.key"), true);

      assert.throws(
        () => resolvePreviewRoot({ filePath: stageHtmlPath, explicitRootDir: os.tmpdir() }),
        /forbidden/i,
      );
      assert.throws(
        () => resolvePreviewRoot({ filePath: stageHtmlPath, explicitRootDir: outsideDir }),
        /ancestor/i,
      );
    });

    await test("CA-01.10 [ADVERSARIAL]: Entry HTML inside sensitive dir (.git/evil.html) MUST NOT expose .git/config or forbidden Tier-5 root", async () => {
      const evilGitHtml = path.join(tmpRoot, ".git", "evil.html");
      fs.writeFileSync(evilGitHtml, "<!DOCTYPE html><h1>inside git</h1>", "utf8");

      let opened = null;
      try {
        opened = sessionManager.openPreview({ filePath: evilGitHtml });
      } catch {
        // Properly rejected at openPreview / resolveInputFilePath / resolvePreviewRoot
      }

      if (opened) {
        assert.equal(
          isForbiddenRoot(opened.rootDir),
          false,
          `Tier 5 MUST NOT resolve realRootDir to forbidden directory: ${opened.rootDir}`,
        );
        const evilSess = sessionManager.getSession(opened.sessionId);
        const configRes = await rawRequest({
          port,
          reqPath: `/s/${evilSess.id}/${evilSess.token}/config`,
        });
        assert.equal(
          configRes.status,
          403,
          `Opening .git/evil.html allowed reading .git/config (HTTP ${configRes.status})!`,
        );
        assertNoCanaryLeaked(configRes.text, ".git/evil.html -> .git/config");
      }
      // Restore stageHtmlPath as active session
      sessionManager.openPreview({ filePath: stageHtmlPath });
    });

    await test("CA-01.11 [ADVERSARIAL]: Tier 5 resolvePreviewRoot MUST NOT return os.tmpdir() (forbidden root)", async () => {
      const directTmpHtml = path.join(os.tmpdir(), `iscv-tier5-probe-${process.pid}-${Date.now()}.html`);
      fs.writeFileSync(directTmpHtml, "<!DOCTYPE html><p>direct tmp</p>", "utf8");
      try {
        let resolvedRoot = null;
        try {
          resolvedRoot = resolvePreviewRoot({ filePath: directTmpHtml });
        } catch {
          // Properly failed closed on forbidden entryDir
          return;
        }
        assert.equal(
          isForbiddenRoot(resolvedRoot),
          false,
          `resolvePreviewRoot Tier 5 returned forbidden root: ${resolvedRoot}`,
        );
      } finally {
        try {
          fs.rmSync(directTmpHtml, { force: true });
        } catch {
          // ignore
        }
      }
    });

    // -------------------------------------------------------------------------
    // CA-02: HTTP Auth, Host Check, Method Guard & Security Headers
    // -------------------------------------------------------------------------
    await test("CA-02.1: Spoofed Host headers, wrong/truncated token, unknown sid, unauth endpoints, non-GET/HEAD rejected", async () => {
      // Spoofed Host: evil.com:<port>
      const evilHost = await rawRequest({
        port,
        reqPath: entryUrlPath,
        headers: { host: `evil.com:${port}` },
      });
      assert.equal(evilHost.status, 403);
      assertSecurityHeaders(evilHost, "evil Host");

      // Spoofed Host: localhost:<port> (only 127.0.0.1:<port> allowed)
      const localhostHost = await rawRequest({
        port,
        reqPath: entryUrlPath,
        headers: { host: `localhost:${port}` },
      });
      assert.equal(localhostHost.status, 403);
      assertSecurityHeaders(localhostHost, "localhost Host");

      // Wrong token
      const badTok = await rawRequest({
        port,
        reqPath: `/s/${sid}/${"f".repeat(48)}/assets/p1/p2/p3/v4/stage.html`,
      });
      assert.equal(badTok.status, 403);
      assertSecurityHeaders(badTok, "wrong token");

      // Truncated token
      const truncTok = await rawRequest({
        port,
        reqPath: `/s/${sid}/${tok.slice(0, -1)}/assets/p1/p2/p3/v4/stage.html`,
      });
      assert.equal(truncTok.status, 403);
      assertSecurityHeaders(truncTok, "truncated token");

      // Unknown session id
      const badSid = await rawRequest({
        port,
        reqPath: `/s/${"a".repeat(32)}/${tok}/assets/p1/p2/p3/v4/stage.html`,
      });
      assert.equal(badSid.status, 404);
      assertSecurityHeaders(badSid, "unknown sid");

      // Unauthenticated /__preview/events and /__preview/bridge.js
      const unauthSse = await rawRequest({ port, reqPath: "/__preview/events" });
      assert.ok(unauthSse.status === 403 || unauthSse.status === 404);
      assertSecurityHeaders(unauthSse, "unauth events");

      const unauthBridge = await rawRequest({ port, reqPath: "/__preview/bridge.js" });
      assert.ok(unauthBridge.status === 403 || unauthBridge.status === 404);
      assertSecurityHeaders(unauthBridge, "unauth bridge");

      // Non-GET/HEAD method
      const postRes = await rawRequest({ port, method: "POST", reqPath: entryUrlPath });
      assert.equal(postRes.status, 405);
      assertSecurityHeaders(postRes, "POST 405");

      // timingSafeTokenEqual sanity
      assert.equal(timingSafeTokenEqual(tok, tok), true);
      assert.equal(timingSafeTokenEqual(tok, tok.slice(0, -1)), false);
      assert.equal(timingSafeTokenEqual("", ""), false);
    });

    // -------------------------------------------------------------------------
    // CA-03: Bridge Injection, CSP order, Root-Relative Rewrite, Standalone SVG & Inline HTML
    // -------------------------------------------------------------------------
    await test("CA-03.1: Bridge injection strictly after <meta charset> & <meta http-equiv>, Thai UTF-8 intact, bridge.js 200", async () => {
      const res = await rawRequest({ port, reqPath: entryUrlPath });
      assert.equal(res.status, 200);
      const html = res.text;

      const metaCharsetIdx = html.indexOf('<meta charset="utf-8"');
      const metaCspIdx = html.indexOf('http-equiv="Content-Security-Policy"');
      const fakeCloseHeadIdx = html.indexOf('const fakeCloseHead = "</head>"');
      const bridgeSrc = `${prefix}/__preview/bridge.js`;
      const bridgeTagIdx = html.indexOf(`<script src="${bridgeSrc}"`);
      const realCloseHeadIdx = html.lastIndexOf("</head>");

      assert.ok(metaCharsetIdx !== -1, "meta charset missing");
      assert.ok(metaCspIdx !== -1, "meta CSP missing");
      assert.ok(bridgeTagIdx !== -1, "injected bridge external <script> tag missing");
      assert.ok(bridgeTagIdx > metaCharsetIdx, "bridge tag must appear STRICTLY AFTER <meta charset>");
      assert.ok(bridgeTagIdx > metaCspIdx, "bridge tag must appear STRICTLY AFTER <meta http-equiv>");
      assert.ok(bridgeTagIdx > fakeCloseHeadIdx, "bridge tag must NOT inject inside <script> string literal");
      assert.ok(bridgeTagIdx < realCloseHeadIdx, "bridge tag should appear before real </head>");
      assert.ok(html.includes(`data-hlp-nonce="${stageSession.bridgeNonce}"`), "missing bridge nonce attribute");
      assert.ok(html.includes(`data-hlp-sid="${sid}"`), "missing sid attribute");
      assert.ok(html.includes("สวัสดี CanopyGIS ทดสอบภาษาไทย UTF-8"), "Thai UTF-8 content corrupted");

      // Bridge JS endpoint
      const bridgeRes = await rawRequest({ port, reqPath: bridgeSrc });
      assert.equal(bridgeRes.status, 200);
      assertSecurityHeaders(bridgeRes, "bridge.js");
      assert.equal(bridgeRes.headers["content-type"], "text/javascript; charset=utf-8");
      assert.ok(bridgeRes.body.length > 500, "bridge.js payload unexpectedly empty");
    });

    await test("CA-03.2: Root-relative HTML & CSS URLs rewrite to /s/<sid>/<tok>/... while //... & <script>/comments untouched", async () => {
      const res = await rawRequest({ port, reqPath: entryUrlPath });
      const html = res.text;

      assert.ok(html.includes(`href="${prefix}/css/app.css"`), "href=/css/app.css not rewritten");
      assert.ok(html.includes(`src="${prefix}/js/main.js"`), "src=/js/main.js not rewritten");
      assert.ok(html.includes(`url('${prefix}/img/a.png')`), "<style> url('/img/a.png') not rewritten");
      assert.ok(html.includes(`url('${prefix}/img/inline.png')`), "inline style url('/img/inline.png') not rewritten");

      // Protocol-relative URLs MUST NOT be rewritten
      assert.ok(html.includes('src="//cdn.example.com/a.js"'), "//cdn.example.com/a.js was wrongly rewritten!");
      assert.ok(html.includes("url('//cdn.example.com/bg.png')"), "CSS url('//cdn.example.com/bg.png') was wrongly rewritten!");

      // Script body & HTML comment MUST NOT be mutated
      assert.ok(html.includes(`const keepHref = 'href="/not-rewritten.css"';`), "<script> body was mutated!");
      assert.ok(html.includes('<!-- <a href="/commented-link.html">comment</a> -->'), "HTML comment was mutated!");

      // External CSS file rewrite
      const cssRes = await rawRequest({ port, reqPath: `${prefix}/css/app.css` });
      assert.equal(cssRes.status, 200);
      assertSecurityHeaders(cssRes, "external CSS");
      assert.equal(cssRes.headers["content-type"], "text/css; charset=utf-8");
      assert.ok(cssRes.text.includes(`url('${prefix}/img/a.png')`), "external CSS url('/img/a.png') not rewritten");
      assert.ok(cssRes.text.includes("url('//cdn.example.com/b.png')"), "external CSS //cdn URL wrongly rewritten");
    });

    await test("CA-03.3: Standalone .svg serves HTML wrapper (data-hlp-kind=svg), ?raw=1 and non-entry .svg serve raw image/svg+xml", async () => {
      // Non-entry .svg under current HTML session serves raw image/svg+xml
      const subSvgRes = await rawRequest({
        port,
        reqPath: `${prefix}/assets/p1/p2/p3/v4/icon.svg`,
      });
      assert.equal(subSvgRes.status, 200);
      assertSecurityHeaders(subSvgRes, "non-entry sub-svg");
      assert.equal(subSvgRes.headers["content-type"], "image/svg+xml");
      assert.equal(subSvgRes.text, subSvgContent);

      // Open standalone .svg as entry
      const svgPayload = sessionManager.openPreview({ filePath: standaloneSvgPath });
      const svgUrlPath = new URL(svgPayload.url).pathname;

      const wrapRes = await rawRequest({ port, reqPath: svgUrlPath });
      assert.equal(wrapRes.status, 200);
      assertSecurityHeaders(wrapRes, "standalone SVG wrapper");
      assert.equal(wrapRes.headers["content-type"], "text/html; charset=utf-8");
      assert.ok(wrapRes.text.includes('data-hlp-kind="svg"'), "wrapper missing data-hlp-kind=\"svg\"");
      assert.ok(wrapRes.text.includes("<svg"), "wrapper missing inline <svg>");
      assert.equal(wrapRes.headers["accept-ranges"], undefined);

      // ?raw=1 serves raw image/svg+xml
      const rawRes = await rawRequest({ port, reqPath: `${svgUrlPath}?raw=1` });
      assert.equal(rawRes.status, 200);
      assertSecurityHeaders(rawRes, "standalone SVG ?raw=1");
      assert.equal(rawRes.headers["content-type"], "image/svg+xml");
      assert.equal(rawRes.text, standaloneSvgContent);
    });

    await test("CA-03.4: Inline raw HTML and inline raw SVG buffers serve 200 with injected bridge", async () => {
      const inlineHtmlPayload = sessionManager.openPreview({
        html: '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Inline Test</title></head><body><p>สวัสดี Inline</p></body></html>',
      });
      const inlineHtmlPath = new URL(inlineHtmlPayload.url).pathname;
      const resHtml = await rawRequest({ port, reqPath: inlineHtmlPath });
      assert.equal(resHtml.status, 200);
      assertSecurityHeaders(resHtml, "inline HTML");
      assert.equal(resHtml.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(Number(resHtml.headers["content-length"]), resHtml.body.length);
      assert.ok(resHtml.text.includes('data-hlp-bridge="1"'), "inline HTML missing bridge");
      assert.ok(resHtml.text.includes('data-hlp-kind="html"'));
      assert.ok(resHtml.text.includes("สวัสดี Inline"));

      const inlineSvgPayload = sessionManager.openPreview({
        html: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect width="50" height="50"/></svg>',
      });
      const inlineSvgPath = new URL(inlineSvgPayload.url).pathname;
      const resSvg = await rawRequest({ port, reqPath: inlineSvgPath });
      assert.equal(resSvg.status, 200);
      assert.equal(resSvg.headers["content-type"], "text/html; charset=utf-8");
      assert.ok(resSvg.text.includes('data-hlp-kind="svg"'));
      assert.ok(resSvg.text.includes("<svg"));
    });

    // -------------------------------------------------------------------------
    // D-04 & D-13: SSE Max-3 Cap & Live Change Broadcast (inline <style> vs markup)
    // -------------------------------------------------------------------------
    await test("SSE.1 (D-04): 4 concurrent SSE connections evict client #1 with event: hlp-paused and cap active count <= 3", async () => {
      const watchPayload = sessionManager.openPreview({ filePath: stageHtmlPath });
      const watchSess = sessionManager.getSession(watchPayload.sessionId);
      const ssePath = `/s/${watchSess.id}/${watchSess.token}/__preview/events`;

      const clients = [];
      try {
        for (let i = 0; i < 3; i += 1) {
          const c = await openSseClient({ port, reqPath: ssePath });
          assert.equal(c.status, 200);
          assertSecurityHeaders(c, `SSE client #${i + 1}`);
          assert.equal(c.headers["content-type"], "text/event-stream; charset=utf-8");
          await c.waitFor((evts) => evts.some((e) => e.event === ":comment"));
          clients.push(c);
        }
        assert.equal(loopback.getSseCount(), 3, "Expected 3 active SSE clients");

        // Open 4th SSE client -> client #1 MUST receive event: hlp-paused and close!
        const c4 = await openSseClient({ port, reqPath: ssePath });
        clients.push(c4);
        await c4.waitFor((evts) => evts.some((e) => e.event === ":comment"));

        await clients[0].waitFor(
          (evts, _raw, isClosed) =>
            isClosed && evts.some((e) => e.event === "hlp-paused" && e.data?.reason === "max-sse-limit"),
          3000,
        );
        assert.ok(
          loopback.getSseCount() <= 3,
          `Active SSE count must stay <= 3, got ${loopback.getSseCount()}`,
        );
        assert.equal(loopback.getSseCount(), 3);
      } finally {
        for (const c of clients) c.close();
        // Wait briefly for server-side close cleanup
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(loopback.getSseCount(), 0, "All SSE clients should be cleaned up on close");
    });

    await test("SSE.1b [ADVERSARIAL]: HEAD /__preview/events MUST NOT leak an active SSE subscriber slot", async () => {
      const watchPayload = sessionManager.openPreview({ filePath: stageHtmlPath });
      const watchSess = sessionManager.getSession(watchPayload.sessionId);
      const ssePath = `/s/${watchSess.id}/${watchSess.token}/__preview/events`;
      const before = loopback.getSseCount();

      const headRes = await Promise.race([
        rawRequest({ port, method: "HEAD", reqPath: ssePath }),
        new Promise((r) => setTimeout(() => r({ status: -1, headers: {} }), 1000)),
      ]);
      await new Promise((r) => setTimeout(r, 100));
      const after = loopback.getSseCount();

      assert.ok(
        headRes.status === 405 || headRes.status === 200,
        `HEAD /__preview/events should cleanly return 405 or 200, got ${headRes.status}`,
      );
      assert.equal(
        after,
        before,
        `HEAD /__preview/events leaked an SSE subscriber slot (before=${before}, after=${after})!`,
      );
    });

    await test("SSE.2 (D-13): Live watcher distinguishes inline <style>-only edits vs HTML markup edits", async () => {
      const liveHtmlPath = path.join(tmpRoot, "live_watch_test.html");
      const baseDoc = [
        "<!DOCTYPE html>",
        "<html>",
        "<head>",
        '<meta charset="utf-8" />',
        "<style>",
        "body { color: #111111; }",
        "</style>",
        "<script>const s = '<style>body{color:red}</style>';</script>",
        "</head>",
        "<body><h1>Initial Markup</h1></body>",
        "</html>",
      ].join("\n");
      fs.writeFileSync(liveHtmlPath, baseDoc, "utf8");

      const p = sessionManager.openPreview({ filePath: liveHtmlPath, watchEnabled: true });
      const s = sessionManager.getSession(p.sessionId);
      const ssePath = `/s/${s.id}/${s.token}/__preview/events`;

      const client = await openSseClient({ port, reqPath: ssePath });
      try {
        await client.waitFor((evts) => evts.some((e) => e.event === ":comment"));
        // Give fs.watch a brief moment to settle after subscriberCount went 0 -> 1
        await new Promise((r) => setTimeout(r, 150));

        // 1. Style-only edit (must emit type: "style-inline")
        const styleEdited = baseDoc.replace("color: #111111;", "color: #00aa88; background: #ffffff;");
        fs.writeFileSync(liveHtmlPath, styleEdited, "utf8");

        await client.waitFor(
          (evts) => evts.some((e) => e.event === "change" && e.data?.type === "style-inline"),
          4000,
        );
        const styleEvt = client.events.find((e) => e.event === "change" && e.data?.type === "style-inline");
        assert.ok(Array.isArray(styleEvt.data.styles) && styleEvt.data.styles.length === 1);
        assert.ok(styleEvt.data.styles[0].includes("#00aa88"));

        // 2. Markup edit outside <style> (must emit type: "html")
        await new Promise((r) => setTimeout(r, 200));
        const markupEdited = styleEdited.replace("<h1>Initial Markup</h1>", "<h1>Updated Markup V2</h1>");
        fs.writeFileSync(liveHtmlPath, markupEdited, "utf8");

        await client.waitFor(
          (evts) => evts.some((e) => e.event === "change" && e.data?.type === "html"),
          4000,
        );

        // 3. Edit <style> string literal INSIDE <script> (must emit type: "html", NOT "style-inline")
        const beforeCount = client.events.filter((e) => e.event === "change").length;
        await new Promise((r) => setTimeout(r, 200));
        const scriptEdited = markupEdited.replace("color:red", "color:blue;padding:4px");
        fs.writeFileSync(liveHtmlPath, scriptEdited, "utf8");

        await client.waitFor(
          (evts) => evts.filter((e) => e.event === "change").length > beforeCount,
          4000,
        );
        const lastChange = client.events.filter((e) => e.event === "change").at(-1);
        assert.equal(
          lastChange.data.type,
          "html",
          "Edit inside <script> containing <style> literal MUST trigger full html reload, not style-inline",
        );
      } finally {
        client.close();
        await new Promise((r) => setTimeout(r, 100));
      }
    });

    // -------------------------------------------------------------------------
    // CA-07: Fail-Safe Source Patcher & Watcher Self-Write Echo Suppression
    // -------------------------------------------------------------------------
    await test("CA-07.1: patchElementInSource handles unique-outer-html, unique-id, protected spans & negative guards", async () => {
      const sampleDoc = [
        "<!DOCTYPE html>",
        "<html>",
        "<head><script>const fake = '<span id=\"trap\">InsideScript</span>';</script></head>",
        "<body>",
        "<!-- <span id=\"trap\">InsideComment</span> -->",
        "<h1 id='hero' class='title'>Hello World</h1>",
        "<p class=\"dup\">Same</p>",
        "<p class=\"dup\">Same</p>",
        "<span id=\"only-one\">Alpha</span>",
        "</body>",
        "</html>",
      ].join("\n");

      // Strategy 1: unique origOuterHtml with stylePatch + textPatch (escapes HTML entities in text)
      const r1 = patchElementInSource(sampleDoc, {
        id: "only-one",
        origOuterHtml: '<span id="only-one">Alpha</span>',
        stylePatch: { color: "#DC2626", fontSize: "24px" },
        textPatch: "Beta & <Gamma>",
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.matched, true);
      assert.equal(r1.strategy, "unique-outer-html");
      assert.equal(r1.originalOuterHtml, '<span id="only-one">Alpha</span>');
      assert.ok(r1.replacedOuterHtml.includes('style="color: #DC2626; font-size: 24px"'));
      assert.ok(r1.replacedOuterHtml.includes("Beta &amp; &lt;Gamma&gt;"));

      // Strategy 2: unique-id fallback when browser double-quoted outerHTML differs from single-quoted disk HTML
      const r2 = patchElementInSource(r1.nextSource, {
        id: "hero",
        origOuterHtml: '<h1 id="hero" class="title">Hello World</h1>',
        stylePatch: { backgroundColor: "#FEF3C7" },
        textPatch: "Updated Hero",
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.matched, true);
      assert.equal(r2.strategy, "unique-id");
      assert.equal(r2.originalOuterHtml, "<h1 id='hero' class='title'>Hello World</h1>");
      assert.ok(r2.replacedOuterHtml.includes("id='hero'"));
      assert.ok(r2.replacedOuterHtml.includes('style="background-color: #FEF3C7"'));
      assert.ok(r2.nextSource.includes("Updated Hero"));

      // Sequential edit chaining via replacedOuterHtml
      const r3 = patchElementInSource(r2.nextSource, {
        id: "hero",
        origOuterHtml: r2.replacedOuterHtml,
        stylePatch: { color: "#15803D", backgroundColor: "#FEF3C7" },
      });
      assert.equal(r3.ok, true);
      assert.equal(r3.strategy, "unique-outer-html");
      assert.ok(r3.replacedOuterHtml.includes("color: #15803D"));

      // Protected region immunity (<script> and <!-- --> MUST NEVER match)
      const rTrap = patchElementInSource(sampleDoc, {
        id: "trap",
        origOuterHtml: '<span id="trap">InsideScript</span>',
        textPatch: "HACKED",
      });
      assert.equal(rTrap.ok, false);
      assert.equal(rTrap.matched, false);
      assert.equal(rTrap.reason, "dynamic-dom");

      // Ambiguous duplicate elements without unique id MUST fail safely
      const rDup = patchElementInSource(sampleDoc, {
        origOuterHtml: '<p class="dup">Same</p>',
        textPatch: "Changed",
      });
      assert.equal(rDup.ok, false);
      assert.equal(rDup.matched, false);
      assert.equal(rDup.reason, "ambiguous-match");

      // <script> tag injection in newOuterHtml MUST be rejected
      const rScript = patchElementInSource(sampleDoc, {
        id: "only-one",
        origOuterHtml: '<span id="only-one">Alpha</span>',
        newOuterHtml: '<span id="only-one"><script>alert(1)</script></span>',
      });
      assert.equal(rScript.ok, false);
      assert.equal(rScript.reason, "script-tag-disallowed");
    });

    await test("CA-07.2: session.control patch_element writes atomically, preserves BOM, suppresses self-write SSE echo, and still emits external edits", async () => {
      const syncHtmlPath = path.join(tmpRoot, "sync_patch_test.html");
      const baseHtml =
        "\uFEFF<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\" /></head>" +
        "<body><h1 id=\"sync-title\">Initial</h1></body></html>\n";
      fs.writeFileSync(syncHtmlPath, baseHtml, "utf8");

      const p = sessionManager.openPreview({ filePath: syncHtmlPath, watchEnabled: true });
      const s = sessionManager.getSession(p.sessionId);
      const ssePath = `/s/${s.id}/${s.token}/__preview/events`;

      const client = await openSseClient({ port, reqPath: ssePath });
      try {
        await client.waitFor((evts) => evts.some((e) => e.event === ":comment"));
        await new Promise((r) => setTimeout(r, 150));

        // Dry-run check_patch
        const chk = sessionManager.control({
          action: "check_patch",
          filePath: syncHtmlPath,
          elementId: "sync-title",
          origOuterHtml: '<h1 id="sync-title">Initial</h1>',
        });
        assert.equal(chk.ok, true);
        assert.equal(chk.matched, true);

        // Apply patch_element -> atomic write + self-write echo suppressed
        const res = sessionManager.control({
          action: "patch_element",
          filePath: syncHtmlPath,
          elementId: "sync-title",
          origOuterHtml: '<h1 id="sync-title">Initial</h1>',
          stylePatch: { color: "#DC2626" },
          textPatch: "Edited Live",
        });
        assert.equal(res.ok, true);
        assert.equal(res.matched, true);
        assert.equal(res.changed, true);

        const rawAfter = fs.readFileSync(syncHtmlPath);
        assert.equal(rawAfter[0], 0xef, "UTF-8 BOM byte 0 lost");
        assert.equal(rawAfter[1], 0xbb, "UTF-8 BOM byte 1 lost");
        assert.equal(rawAfter[2], 0xbf, "UTF-8 BOM byte 2 lost");
        const diskText = rawAfter.toString("utf8");
        assert.ok(diskText.includes("color: #DC2626"), "Patched color missing from disk");
        assert.ok(diskText.includes("Edited Live"), "Patched text missing from disk");

        // Wait 450 ms -> ZERO SSE change events from our own write!
        await new Promise((r) => setTimeout(r, 450));
        const selfChanges = client.events.filter((e) => e.event === "change");
        assert.equal(
          selfChanges.length,
          0,
          `Self-write echo was NOT suppressed: got ${JSON.stringify(selfChanges)}`,
        );

        // External edit on the SAME file MUST still emit SSE change!
        fs.writeFileSync(syncHtmlPath, diskText.replace("Edited Live", "External Edit"), "utf8");
        await client.waitFor(
          (evts) => evts.some((e) => e.event === "change" && e.data?.type === "html"),
          4000,
        );

        // Cross-file mismatch MUST throw
        assert.throws(
          () =>
            sessionManager.control({
              action: "patch_element",
              filePath: stageHtmlPath,
              elementId: "sync-title",
              textPatch: "Wrong File",
            }),
          /active previewed file/i,
        );
      } finally {
        client.close();
        await new Promise((r) => setTimeout(r, 100));
      }

      // Inline-buffer session MUST return inline-buffer-only safely
      const inlineSess = sessionManager.openPreview({ html: "<!DOCTYPE html><body><p id='x'>Inline</p></body>" });
      const inlinePatch = sessionManager.control({
        action: "patch_element",
        sessionId: inlineSess.sessionId,
        elementId: "x",
        textPatch: "Nope",
      });
      assert.equal(inlinePatch.ok, false);
      assert.equal(inlinePatch.reason, "inline-buffer-only");
    });

    // -------------------------------------------------------------------------
    // Wave 1 Hardening Regression Suite (P0/P1/P2 fixes)
    // -------------------------------------------------------------------------
    await test("CA-01.12 [REGRESSION]: isForbiddenRoot blocks sensitive ancestors (.git/hooks, .ssh/sub), Linux /proc,/sys,/dev,/root/*, and allows literal '%' filenames", async () => {
      const gitHooksDir = path.join(tmpRoot, ".git", "hooks");
      fs.mkdirSync(gitHooksDir, { recursive: true });
      fs.writeFileSync(path.join(gitHooksDir, "leak.html"), "<h1>inside git hooks</h1>", "utf8");

      assert.equal(isForbiddenRoot(gitHooksDir), true, ".git/hooks must be forbidden");
      assert.equal(isForbiddenRoot(path.join(tmpRoot, ".ssh", "keys")), true, ".ssh/keys must be forbidden");
      assert.equal(isForbiddenRoot(path.join(tmpRoot, ".aws", "sso")), true, ".aws/sso must be forbidden");
      assert.equal(isForbiddenRoot("/proc"), true, "/proc must be forbidden");
      assert.equal(isForbiddenRoot("/sys/class"), true, "/sys/class must be forbidden");
      assert.equal(isForbiddenRoot("/dev/shm"), true, "/dev/shm must be forbidden");
      assert.equal(isForbiddenRoot("/root/sub"), true, "/root/sub must be forbidden");

      assert.throws(
        () => sessionManager.listWorkspaceFiles({ dir: gitHooksDir }),
        /forbidden/i,
        "listWorkspaceFiles must refuse scanning .git/hooks",
      );

      // Legitimate local path containing literal '%' must open & serve HTTP 200
      const pctDir = path.join(tmpRoot, "100%_project");
      fs.mkdirSync(pctDir, { recursive: true });
      const pctFile = path.join(pctDir, "slide_50%.html");
      fs.writeFileSync(pctFile, "<!DOCTYPE html><body><h1>50% Done</h1></body>", "utf8");
      const pctPayload = sessionManager.openPreview({ filePath: pctFile, rootDir: tmpRoot });
      const pctRes = await rawRequest({ port, reqPath: new URL(pctPayload.url).pathname });
      assert.equal(pctRes.status, 200, `Literal % filename must serve 200, got ${pctRes.status}`);
      assert.ok(pctRes.text.includes("50% Done"));
    });

    await test("CA-03.5 [REGRESSION]: Quote-aware bridge injection & URL rewriting, data-src/data-style safety, and SVG DTD subset + URL rewrite", async () => {
      const metaGtHtml = '<head><meta name="d" content="a > b</head>"></head><body>Hi</body>';
      const injected = injectBridgeIntoHtml(metaGtHtml, { prefix: "/s/1/2", bridgeNonce: "n", sid: "1" });
      assert.ok(
        !injected.includes('content="a > b<script'),
        `Bridge was injected inside quoted <meta content>: ${injected}`,
      );
      assert.ok(
        injected.includes('content="a > b</head>"><script src="/s/1/2/__preview/bridge.js"'),
        `Bridge must be placed strictly after real <meta> and before real </head>: ${injected}`,
      );

      const attrHtml = '<a data-tip="a > b" href="/app.css">x</a><div data-src="/api/v1" data-style="url(/a.png)">y</div>';
      const rewritten = injectBridgeIntoHtml(attrHtml, { prefix: "/s/1/2", bridgeNonce: "n", sid: "1" });
      assert.ok(rewritten.includes('href="/s/1/2/app.css"'), "href after quoted '>' was not rewritten");
      assert.ok(rewritten.includes('data-src="/api/v1"'), "data-src must NOT be mutated");
      assert.ok(rewritten.includes('data-style="url(/a.png)"'), "data-style must NOT be mutated");

      const svgDtdPath = path.join(tmpRoot, "dtd_subset.svg");
      fs.writeFileSync(
        svgDtdPath,
        '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "1">]><svg xmlns="http://www.w3.org/2000/svg"><style>.bg{background:url(\'/img/a.png\')}</style><image href="/img/a.png"/></svg>',
        "utf8",
      );
      const svgP = sessionManager.openPreview({ filePath: svgDtdPath, rootDir: tmpRoot });
      const svgSess = sessionManager.getSession(svgP.sessionId);
      const svgRes = await rawRequest({ port, reqPath: new URL(svgP.url).pathname });
      assert.equal(svgRes.status, 200);
      assert.ok(!svgRes.text.includes("]>"), "Internal DTD subset leaked ']>' into standalone SVG wrapper");
      assert.ok(
        svgRes.text.includes(`href="/s/${svgSess.id}/${svgSess.token}/img/a.png"`),
        "Standalone SVG root-relative href was not rewritten",
      );
      assert.ok(
        svgRes.text.includes(`url('/s/${svgSess.id}/${svgSess.token}/img/a.png')`),
        "Standalone SVG <style> url('/...') was not rewritten",
      );
    });

    await test("SSE.2b [REGRESSION]: Inline <style> SSE hot-patch rewrites url('/...') and motion_hints skips <style> in attributes", async () => {
      const attrStyles = extractStyleBodies(
        '<div data-tpl="<style>a{color:red}</style>"></div><script src="x.js" /><style>b{color:blue}</style>',
      );
      assert.deepEqual(attrStyles, ["b{color:blue}"], "extractStyleBodies must ignore <style> inside quoted attrs");

      const cssHotPath = path.join(tmpRoot, "style_url_hot.html");
      const baseCssHtml =
        "<!DOCTYPE html><head><style>body{background:url('/img/a.png');color:#111;}</style></head><body>Hi</body>";
      fs.writeFileSync(cssHotPath, baseCssHtml, "utf8");

      const p = sessionManager.openPreview({ filePath: cssHotPath, rootDir: tmpRoot, watchEnabled: true });
      const s = sessionManager.getSession(p.sessionId);
      const ssePath = `/s/${s.id}/${s.token}/__preview/events`;
      const client = await openSseClient({ port, reqPath: ssePath });
      try {
        await client.waitFor((evts) => evts.some((e) => e.event === ":comment"));
        await new Promise((r) => setTimeout(r, 150));

        fs.writeFileSync(cssHotPath, baseCssHtml.replace("#111", "#222"), "utf8");
        await client.waitFor(
          (evts) => evts.some((e) => e.event === "change" && e.data?.type === "style-inline"),
          4000,
        );
        const evt = client.events.find((e) => e.event === "change" && e.data?.type === "style-inline");
        assert.ok(
          evt.data.styles[0].includes(`url('/s/${s.id}/${s.token}/img/a.png')`),
          `style-inline SSE broadcast lost root-relative URL rewrite: ${evt.data.styles[0]}`,
        );
      } finally {
        client.close();
        await new Promise((r) => setTimeout(r, 100));
      }
    });

    await test("CA-07.3 [REGRESSION]: Patcher tokenizer handles <br> 2nd edit, SVG XML text, data-style/data-id/&quot;/--customProp/$/closeTag/protectedSpans & XSS defense", async () => {
      // 1. Multiline <br> 2nd edit + existing <br /> + SVG <text> plain text
      const br1 = patchElementInSource('<p id="bio">Hello</p>', {
        id: "bio",
        origOuterHtml: '<p id="bio">Hello</p>',
        textPatch: "L1\nL2",
      });
      assert.equal(br1.replacedOuterHtml, '<p id="bio">L1<br>L2</p>');
      const br2 = patchElementInSource(br1.nextSource, {
        id: "bio",
        origOuterHtml: br1.replacedOuterHtml,
        textPatch: "L1\nL2\nL3",
      });
      assert.equal(br2.ok, true);
      assert.equal(br2.changed, true, "2nd multiline <br> edit must NOT be silently dropped");
      assert.equal(br2.replacedOuterHtml, '<p id="bio">L1<br>L2<br>L3</p>');

      const brId = patchElementInSource('<p id="bio">A<br />B</p>', { id: "bio", textPatch: "X\nY" });
      assert.equal(brId.changed, true);
      assert.equal(brId.replacedOuterHtml, '<p id="bio">X<br>Y</p>');

      const svgText = patchElementInSource('<svg><text id="t">Hi</text></svg>', {
        id: "t",
        textPatch: "A\nB",
        isSvg: true,
      });
      assert.equal(svgText.ok, true);
      assert.ok(!svgText.replacedOuterHtml.includes("<br>"), "SVG <text> must NOT inject invalid HTML <br>");

      // 2. data-style, quoted style=, and $&/$1 in CSS values
      const dsAdd = patchElementInSource('<div data-style="card">Hi</div>', {
        origOuterHtml: '<div data-style="card">Hi</div>',
        stylePatch: { color: "red" },
      });
      assert.equal(dsAdd.replacedOuterHtml, '<div data-style="card" style="color: red">Hi</div>');

      const dsRem = patchElementInSource('<div data-style="card" style="color: red">Hi</div>', {
        origOuterHtml: '<div data-style="card" style="color: red">Hi</div>',
        stylePatch: { color: "" },
      });
      assert.equal(dsRem.replacedOuterHtml, '<div data-style="card">Hi</div>');

      const titleStyle = patchElementInSource(`<div title="use style='x'" style="color: blue">Hi</div>`, {
        origOuterHtml: `<div title="use style='x'" style="color: blue">Hi</div>`,
        stylePatch: { color: "green" },
      });
      assert.equal(titleStyle.replacedOuterHtml, `<div title="use style='x'" style="color: green">Hi</div>`);

      const dol = patchElementInSource('<div id="p" style="color: red">Hi</div>', {
        id: "p",
        stylePatch: { content: '"$100 $&"' },
      });
      assert.equal(dol.replacedOuterHtml, '<div id="p" style="color: red; content: &quot;$100 $&amp;&quot;">Hi</div>');

      // 3. &quot; entities, data: URI semicolons, and case-sensitive --customProps
      const dataUri = patchElementInSource(
        `<div id="s1" style="background: url('data:image/svg+xml;utf8,<svg/>'); color: red">Hi</div>`,
        { id: "s1", stylePatch: { color: "blue" } },
      );
      assert.ok(
        dataUri.replacedOuterHtml.includes("url('data:image/svg+xml;utf8,<svg/>')"),
        `data: URI truncated: ${dataUri.replacedOuterHtml}`,
      );

      const quotStyle = patchElementInSource('<div id="s2" style="font-family: &quot;Inter&quot;">Hi</div>', {
        id: "s2",
        stylePatch: { color: "blue" },
      });
      assert.equal(
        quotStyle.replacedOuterHtml,
        '<div id="s2" style="font-family: &quot;Inter&quot;; color: blue">Hi</div>',
      );

      const customProp = patchElementInSource('<div id="s3" style="--brandColor: red">Hi</div>', {
        id: "s3",
        stylePatch: { color: "blue" },
      });
      assert.ok(
        customProp.replacedOuterHtml.includes("--brandColor: red"),
        `CSS custom property case lost: ${customProp.replacedOuterHtml}`,
      );

      // 4. data-id, quoted id=, uppercase ID=, close tag in attr, protected spans in attr & <script />
      const idBoth = patchElementInSource('<div data-id="hero">Wrong</div><h1 id="hero">Right</h1>', {
        id: "hero",
        stylePatch: { color: "red" },
      });
      assert.equal(idBoth.ok, true, "data-id must NOT collide with real id");
      assert.ok(idBoth.nextSource.includes('<div data-id="hero">Wrong</div><h1 id="hero" style="color: red">Right</h1>'));

      const idOnlyData = patchElementInSource('<div data-id="hero">Wrong</div><div title="id=\'hero\' x">Nope</div>', {
        id: "hero",
        stylePatch: { color: "red" },
      });
      assert.equal(idOnlyData.ok, false);

      const idUpper = patchElementInSource('<h1 ID="hero">Upper</h1>', { id: "hero", stylePatch: { color: "red" } });
      assert.equal(idUpper.ok, true);
      assert.ok(idUpper.replacedOuterHtml.includes('style="color: red"'));

      const closeAttr = patchElementInSource('<div id="outer"><span title="</div>">Hi</span></div>', {
        id: "outer",
        newOuterHtml: '<div id="outer">Replaced</div>',
      });
      assert.equal(closeAttr.ok, true);
      assert.equal(closeAttr.nextSource, '<div id="outer">Replaced</div>');

      const attrComment = patchElementInSource('<div title="<!--">x</div><h1 id="hero">Hello</h1>', {
        id: "hero",
        textPatch: "New",
      });
      assert.equal(attrComment.ok, true);
      assert.ok(attrComment.nextSource.includes('<h1 id="hero">New</h1>'));

      const selfCloseScript = patchElementInSource('<svg><script href="a.js" /><rect id="r1" width="10"/></svg>', {
        id: "r1",
        stylePatch: { fill: "red" },
      });
      assert.equal(selfCloseScript.ok, true);
      assert.ok(selfCloseScript.nextSource.includes('style="fill: red"'));

      // 5. XSS & multi-root rejection in newOuterHtml
      const xssPayloads = [
        '<span id="x"><img src=x onerror="alert(1)"></span>',
        '<span id="x"><svg onload="alert(1)"></svg></span>',
        '<span id="x"><a href="javascript:alert(1)">go</a></span>',
        '<span id="x"><a href="&#106;avascript:alert(1)">go</a></span>',
        '<span id="x"><a href="vbscript:msgbox(1)">go</a></span>',
        '<span id="x"><a href="data: text/html,<svg>">go</a></span>',
        '<span id="x"><iframe srcdoc="<p>hi</p>"></iframe></span>',
        '<span id="x"><object data="x"></object></span>',
        '<span id="x"><embed src="x"></span>',
        '<span id="x"><base href="https://evil.example"></span>',
        '<span id="x"><meta http-equiv="refresh" content="0;url=x"></span>',
        '<span id="x">a</span><span>b</span>',
      ];
      for (const bad of xssPayloads) {
        const res = patchElementInSource('<span id="x">Hi</span>', { id: "x", newOuterHtml: bad });
        assert.equal(res.ok, false, `XSS/multi-root payload MUST be rejected: ${bad}`);
      }

      // 6. Universal CSS effect properties allowed while unsafe CSS values are stripped
      const effPatch = patchElementInSource('<div id="fx">FX</div>', {
        id: "fx",
        stylePatch: {
          filter: "blur(4px) brightness(1.1)",
          "backdrop-filter": "blur(12px)",
          opacity: "0.85",
          "background-image": "url(javascript:alert(1))",
          width: "expression(alert(1))",
          behavior: "url(evil.htc)",
        },
      });
      assert.equal(effPatch.ok, true);
      assert.ok(effPatch.replacedOuterHtml.includes("filter: blur(4px) brightness(1.1)"));
      assert.ok(effPatch.replacedOuterHtml.includes("backdrop-filter: blur(12px)"));
      assert.ok(effPatch.replacedOuterHtml.includes("opacity: 0.85"));
      assert.ok(!/javascript:|expression\(|behavior/i.test(effPatch.replacedOuterHtml));
    });

    await test("CA-07.4 [REGRESSION]: P0 empty-launch after deleted file, 64 KiB patch cap, LRU eviction, picker budget & 180-660 height clamp", async () => {
      // 1. P0: deleted lastFilePath must NOT throw ReferenceError: persistState is not defined
      const p0DataDir = path.join(sandboxParent, "data-p0");
      const p0Ws = path.join(sandboxParent, "ws-p0");
      const p0Other = path.join(sandboxParent, "ws-p0-other");
      fs.mkdirSync(p0Ws, { recursive: true });
      fs.mkdirSync(p0Other, { recursive: true });
      const ephemFile = path.join(p0Ws, "ephem.html");
      const keepFile = path.join(p0Ws, "keep.html");
      fs.writeFileSync(ephemFile, "<!DOCTYPE html><body>Ephem</body>", "utf8");
      fs.writeFileSync(keepFile, "<!DOCTYPE html><body>Keep</body>", "utf8");
      fs.writeFileSync(path.join(p0Other, "other.html"), "<!DOCTYPE html><body>Other</body>", "utf8");

      const smP0 = createSessionManager({ dataDir: p0DataDir });
      try {
        smP0.openPreview({ filePath: ephemFile });
        fs.unlinkSync(ephemFile);
        const fallback = smP0.openPreview({ mcpRoots: [p0Ws] });
        assert.equal(fallback.mode, "picker", "Empty launch after deleted file must cleanly fall back to picker");
        const stateAfter = JSON.parse(fs.readFileSync(path.join(p0DataDir, "state.json"), "utf8"));
        assert.equal(stateAfter.lastFilePath, null, "Stale lastFilePath must be cleared on disk");

        // Opening picker with a different explicit rootDir must NOT wipe valid saved lastFilePath
        smP0.openPreview({ filePath: keepFile });
        const otherPicker = smP0.openPreview({ rootDir: p0Other });
        assert.equal(otherPicker.mode, "picker");
        const statePreserved = JSON.parse(fs.readFileSync(path.join(p0DataDir, "state.json"), "utf8"));
        assert.ok(
          statePreserved.lastFilePath && statePreserved.lastFilePath.toLowerCase().endsWith("keep.html"),
          "Passing a different rootDir must not wipe saved lastFilePath",
        );

        // 2. 64 KiB cap on patch_element Strategy 2 (unique-id)
        const bigPath = path.join(p0Ws, "big_container.html");
        fs.writeFileSync(bigPath, `<!DOCTYPE html><body><div id="root">${"a".repeat(100 * 1024)}</div></body>`, "utf8");
        smP0.openPreview({ filePath: bigPath });
        const bigRes = smP0.control({ action: "patch_element", elementId: "root", stylePatch: { color: "red" } });
        assert.equal(bigRes.ok, true);
        assert.equal(bigRes.changed, true);
        assert.equal(bigRes.originalOuterHtml, null, "originalOuterHtml > 64 KiB must be nulled");
        assert.equal(bigRes.replacedOuterHtml, null, "replacedOuterHtml > 64 KiB must be nulled");
        assert.equal(bigRes.outerHtmlTruncated, true, "outerHtmlTruncated must be true");
        assert.ok(Buffer.byteLength(JSON.stringify(bigRes), "utf8") < 4096);

        // 3. Session LRU eviction with pinned activeSessionId
        const activeP = smP0.openPreview({ filePath: keepFile });
        const inlineIds = [];
        for (let i = 0; i < 40; i += 1) {
          inlineIds.push(smP0.openPreview({ html: `<div>${i}</div>` }).sessionId);
        }
        assert.ok(smP0.getSession(activeP.sessionId) !== null, "Pinned activeSessionId must survive LRU eviction");
        const survivingInline = inlineIds.filter((id) => smP0.getSession(id) !== null).length;
        assert.ok(survivingInline <= 31, `Expected <= 31 inline sessions surviving (MAX_SESSIONS=32), got ${survivingInline}`);

        // 4. Watcher MAX_TRACKED_FILES eviction with pinned entryFile
        const w = createServedDirWatcher({ onChange: () => {} });
        w.setEntryFile(keepFile);
        for (let i = 0; i < 270; i += 1) {
          w.trackServedFile(path.join(p0Ws, `virtual_asset_${i}.png`));
        }
        w.close();

        // 5. fitPayloadBudget trims duplicate `files` array in picker mode <= 7800 B
        const deepWs = path.join(sandboxParent, "ws-deep-picker");
        const deepSub = path.join(deepWs, "a".repeat(60), "b".repeat(60), "c".repeat(60));
        fs.mkdirSync(deepSub, { recursive: true });
        for (let i = 0; i < 16; i += 1) {
          fs.writeFileSync(path.join(deepSub, `long_file_name_${i}_${"x".repeat(40)}.html`), "<p>x</p>", "utf8");
        }
        const deepPicker = smP0.openPreview({ rootDir: deepWs });
        const pickerBytes = Buffer.byteLength(JSON.stringify(deepPicker), "utf8");
        assert.ok(pickerBytes <= 7800, `Picker payload exceeded 7800 B budget: ${pickerBytes} B`);
        assert.equal(
          deepPicker.suggestedFiles.length,
          deepPicker.files.length,
          "suggestedFiles and files must stay consistent after budget trim",
        );

        // 6. Inline height clamp strictly 180-660 px
        assert.equal(smP0.openPreview({ html: "<p>a</p>", height: 100 }).height, 180);
        assert.equal(smP0.openPreview({ html: "<p>b</p>", height: 900 }).height, 660);
        assert.equal(smP0.openPreview({ html: "<p>c</p>", height: 480 }).height, 480);
      } finally {
        smP0.close();
      }
    });
  } finally {
    try {
      sessionManager?.close();
    } catch {
      // ignore
    }
    try {
      await loopback?.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(sandboxParent, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error("Fatal test runner error:", err);
  process.exitCode = 1;
});
