/**
 * Blind-Critic Gate 2 Live Stdio MCP Integration Test Suite
 * Spawns the REAL bundled `bin/server.cjs` over real stdio (newline-delimited JSON-RPC 2.0)
 * and verifies tools/list, resources/list, resources/read, SEP-1865 CSP metadata,
 * empty entrypoint launch, real HTML + CanopyGIS preview, all app-only tools,
 * inline preview, and clean zero-zombie shutdown on stdin EOF (D-12).
 *
 * Portable & Dual-OS safe: zero hardcoded user paths.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_CJS = path.join(REPO_ROOT, "bin", "server.cjs");

const PANE_URI = "ui://iscv-live-preview/pane.html";
const INLINE_URI = "ui://iscv-live-preview/inline.html";
const EXPECTED_MIME = "text/html;profile=mcp-app";
const ONE_MIB = 1024 * 1024;
const TEN_MIB = 10 * 1024 * 1024;
const EIGHT_KIB = 8 * 1024;

let passed = 0;
let failed = 0;
let skipped = 0;

async function test(name, fn) {
  try {
    const out = await fn();
    if (out && out.skipped) {
      skipped += 1;
      console.log(`  [SKIP] ${name}${out.reason ? ` (${out.reason})` : ""}`);
      return;
    }
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err}`);
  }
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

function httpGetUrl(urlStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: "GET",
        headers: { host: `${u.hostname}:${u.port}` },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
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

function createJsonRpcClient(child) {
  let nextId = 1;
  let stdoutBuf = "";
  const stderrChunks = [];
  const pending = new Map();
  const strayStdoutLines = [];

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrChunks.push(chunk);
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        strayStdoutLines.push(line);
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`JSON-RPC error (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  });

  child.on("exit", (code, signal) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(
        new Error(
          `Child exited unexpectedly (code=${code}, signal=${signal}); stderr=${stderrChunks.join("")}`,
        ),
      );
    }
    pending.clear();
  });

  return {
    request(method, params = {}, timeoutMs = 8000) {
      const id = nextId++;
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(
            new Error(
              `JSON-RPC request "${method}" (id=${id}) timed out after ${timeoutMs}ms; stderr=${stderrChunks.join("")}`,
            ),
          );
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(payload);
      });
    },
    notify(method, params = {}) {
      const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
      child.stdin.write(payload);
    },
    getStderr: () => stderrChunks.join(""),
    getStrayStdoutLines: () => [...strayStdoutLines],
  };
}

function assertExactCsp(csp, expectedOrigin, label) {
  assert.ok(csp && typeof csp === "object", `${label}: missing csp object`);
  assert.deepEqual(csp.frameDomains, [expectedOrigin], `${label}: frameDomains must be exact [${expectedOrigin}]`);
  assert.deepEqual(csp.connectDomains, [], `${label}: connectDomains must be []`);
  assert.deepEqual(csp.resourceDomains, [], `${label}: resourceDomains must be []`);
  assert.deepEqual(csp.baseUriDomains, [], `${label}: baseUriDomains must be []`);
}

async function run() {
  console.log("\n=== Wave 2A Blind Critic: test_mcp_stdio.mjs ===");

  assert.ok(fs.existsSync(SERVER_CJS), `Bundled server not found at ${SERVER_CJS}`);

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "iscv-lp-stdio-"));
  const tmpDataDir = path.join(tmpBase, "data");
  const tmpWorkspace = path.join(tmpBase, "workspace");
  fs.mkdirSync(tmpDataDir, { recursive: true });
  fs.mkdirSync(tmpWorkspace, { recursive: true });

  const sampleHtml1 = path.join(tmpWorkspace, "demo_one.html");
  fs.writeFileSync(
    sampleHtml1,
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Demo One</title></head><body><h1>Hello Stdio</h1></body></html>\n',
    "utf8",
  );
  const sampleHtml2 = path.join(tmpWorkspace, "demo_two.html");
  fs.writeFileSync(
    sampleHtml2,
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Demo Two</title></head><body><h2>Selected File Two</h2></body></html>\n',
    "utf8",
  );
  fs.writeFileSync(path.join(tmpWorkspace, ".env"), "TOP_SECRET=SHOULD_NOT_OPEN\n", "utf8");

  const child = spawn(process.execPath, [SERVER_CJS, "--data-dir", tmpDataDir], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rpc = createJsonRpcClient(child);
  let liveOrigin = null;

  try {
    await test("STDIO.1: initialize -> notifications/initialized succeeds over live bin/server.cjs", async () => {
      const initRes = await rpc.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "blind-critic-stdio", version: "1.0.0" },
      });
      assert.equal(initRes.serverInfo?.name, "iscv-live-preview");
      assert.ok(initRes.capabilities?.tools, "server must advertise tools capability");
      assert.ok(initRes.capabilities?.resources, "server must advertise resources capability");

      rpc.notify("notifications/initialized", {});
      assert.deepEqual(rpc.getStrayStdoutLines(), [], "stdout must contain pure JSON-RPC only");
    });

    await test("STDIO.2: tools/list verifies SEP-1865 _meta, entrypoints, visibility=['app'], and zero required inputs", async () => {
      const res = await rpc.request("tools/list", {});
      assert.ok(Array.isArray(res.tools), "tools/list must return tools array");
      const byName = new Map(res.tools.map((t) => [t.name, t]));

      const expectedNames = [
        "iscv_preview_open",
        "iscv_preview_inline",
        "iscv_preview_list_files",
        "iscv_preview_select_file",
        "iscv_preview_control",
      ];
      for (const n of expectedNames) {
        assert.ok(byName.has(n), `Missing expected tool: ${n}`);
      }

      // iscv_preview_open: pane URI + aux_pane & global entrypoints
      const openTool = byName.get("iscv_preview_open");
      assert.equal(openTool._meta?.ui?.resourceUri, PANE_URI);
      const entrypoints = openTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
      assert.ok(Array.isArray(entrypoints), "iscv_preview_open must declare com.google.antigravity/ui entrypoints");
      const epTypes = entrypoints.map((e) => e.type);
      assert.ok(epTypes.includes("aux_pane"), `entrypoints missing aux_pane: ${JSON.stringify(epTypes)}`);
      assert.ok(epTypes.includes("global"), `entrypoints missing global: ${JSON.stringify(epTypes)}`);

      // iscv_preview_inline: inline URI + STRICTLY NO entrypoints
      const inlineTool = byName.get("iscv_preview_inline");
      assert.equal(inlineTool._meta?.ui?.resourceUri, INLINE_URI);
      assert.equal(
        inlineTool._meta?.["com.google.antigravity/ui"]?.entrypoints,
        undefined,
        "iscv_preview_inline MUST NOT declare com.google.antigravity/ui.entrypoints",
      );
      assert.equal(
        inlineTool._meta?.ui?.entrypoints,
        undefined,
        "iscv_preview_inline MUST NOT declare ui.entrypoints",
      );

      // App-only tools: visibility === ["app"]
      for (const appOnlyName of [
        "iscv_preview_list_files",
        "iscv_preview_select_file",
        "iscv_preview_control",
      ]) {
        const t = byName.get(appOnlyName);
        assert.deepEqual(
          t._meta?.ui?.visibility,
          ["app"],
          `${appOnlyName} must declare _meta.ui.visibility === ["app"]`,
        );
      }

      // ToolAnnotations on all 5 tools + inline height bounds (180-660) + dead clear-recent removed
      for (const roName of [
        "iscv_preview_open",
        "iscv_preview_inline",
        "iscv_preview_list_files",
        "iscv_preview_select_file",
      ]) {
        const ann = byName.get(roName).annotations;
        assert.equal(ann?.readOnlyHint, true, `${roName} must declare annotations.readOnlyHint=true`);
        assert.equal(ann?.destructiveHint, false, `${roName} must declare annotations.destructiveHint=false`);
        assert.equal(ann?.openWorldHint, false, `${roName} must declare annotations.openWorldHint=false`);
      }
      const ctrlTool = byName.get("iscv_preview_control");
      assert.equal(ctrlTool.annotations?.readOnlyHint, false, "iscv_preview_control must declare readOnlyHint=false");
      assert.equal(ctrlTool.annotations?.destructiveHint, false);
      assert.equal(ctrlTool.annotations?.openWorldHint, false);
      const ctrlActions = ctrlTool.inputSchema?.properties?.action?.enum || [];
      assert.ok(!ctrlActions.includes("clear-recent") && !ctrlActions.includes("clear_recent"), "Dead clear-recent action must be removed");

      const heightProp = inlineTool.inputSchema?.properties?.height;
      assert.equal(heightProp?.minimum, 180, `iscv_preview_inline height.minimum must be 180, got ${heightProp?.minimum}`);
      assert.equal(heightProp?.maximum, 660, `iscv_preview_inline height.maximum must be 660, got ${heightProp?.maximum}`);

      // NO tool declares any required input properties
      for (const t of res.tools) {
        const req = t.inputSchema?.required;
        assert.ok(
          !req || (Array.isArray(req) && req.length === 0),
          `Tool ${t.name} MUST NOT declare required input properties (got ${JSON.stringify(req)})`,
        );
      }
    });

    await test("STDIO.3: resources/list & resources/read for pane.html and inline.html verify MIME, size < 1 MiB, __HLP_ORIGIN__, and strict CSP", async () => {
      const listRes = await rpc.request("resources/list", {});
      assert.ok(Array.isArray(listRes.resources));
      const resByUri = new Map(listRes.resources.map((r) => [r.uri, r]));

      assert.ok(resByUri.has(PANE_URI), `Missing resource ${PANE_URI}`);
      assert.ok(resByUri.has(INLINE_URI), `Missing resource ${INLINE_URI}`);

      // Extract bound loopback origin from pane resource CSP
      const paneListMeta = resByUri.get(PANE_URI);
      const frameDomains = paneListMeta._meta?.ui?.csp?.frameDomains;
      assert.ok(
        Array.isArray(frameDomains) && frameDomains.length === 1 && /^http:\/\/127\.0\.0\.1:\d+$/.test(frameDomains[0]),
        `Invalid frameDomains in resources/list: ${JSON.stringify(frameDomains)}`,
      );
      liveOrigin = frameDomains[0];

      for (const uri of [PANE_URI, INLINE_URI]) {
        const metaRec = resByUri.get(uri);
        assert.equal(metaRec.mimeType, EXPECTED_MIME, `resources/list mimeType mismatch for ${uri}`);
        assertExactCsp(metaRec._meta?.ui?.csp, liveOrigin, `resources/list ${uri}`);

        const readRes = await rpc.request("resources/read", { uri });
        assert.ok(Array.isArray(readRes.contents) && readRes.contents.length === 1);
        const item = readRes.contents[0];
        assert.equal(item.uri, uri);
        assert.equal(item.mimeType, EXPECTED_MIME, `resources/read mimeType mismatch for ${uri}`);
        assertExactCsp(item._meta?.ui?.csp, liveOrigin, `resources/read ${uri}`);

        const html = item.text;
        assert.equal(typeof html, "string");
        const byteLen = Buffer.byteLength(html, "utf8");
        assert.ok(byteLen > 1000, `${uri} HTML suspiciously small (${byteLen} B)`);
        assert.ok(byteLen < ONE_MIB, `${uri} HTML exceeds 1 MiB (${byteLen} B)`);
        assert.ok(byteLen < TEN_MIB, `${uri} HTML exceeds 10 MiB (${byteLen} B)`);
        assert.ok(!html.includes("not built yet"), `${uri} returned unbuilt fallback HTML!`);
        assert.ok(
          html.includes(`window.__HLP_ORIGIN__=${JSON.stringify(liveOrigin)};`),
          `${uri} missing injected window.__HLP_ORIGIN__=${JSON.stringify(liveOrigin)}`,
        );
      }
    });

    await test("STDIO.4: tools/call iscv_preview_open with {} (empty entrypoint launch) returns picker cleanly", async () => {
      const res = await rpc.request("tools/call", {
        name: "iscv_preview_open",
        arguments: {},
      });
      assert.notEqual(res.isError, true, `Empty launch failed: ${JSON.stringify(res)}`);
      const sc = res.structuredContent;
      assert.ok(sc && typeof sc === "object");
      assert.equal(sc.mode, "picker");
      assert.equal(sc.origin, liveOrigin);
      const bytes = Buffer.byteLength(JSON.stringify(sc), "utf8");
      assert.ok(bytes < EIGHT_KIB, `Picker structuredContent exceeds 8 KiB (${bytes} B)`);
    });

    await test("STDIO.5: tools/call iscv_preview_open with temp HTML file returns < 8 KiB payload & live HTTP 200", async () => {
      const res = await rpc.request("tools/call", {
        name: "iscv_preview_open",
        arguments: { filePath: sampleHtml1 },
      });
      assert.notEqual(res.isError, true, `Temp HTML open failed: ${JSON.stringify(res)}`);
      const sc = res.structuredContent;
      assert.equal(sc.mode, "preview");
      assert.ok(sc.url.startsWith(liveOrigin), `URL ${sc.url} does not start with ${liveOrigin}`);
      const bytes = Buffer.byteLength(JSON.stringify(sc), "utf8");
      assert.ok(bytes < EIGHT_KIB, `structuredContent exceeds 8 KiB (${bytes} B)`);

      const httpRes = await httpGetUrl(sc.url);
      assert.equal(httpRes.status, 200);
      assert.equal(httpRes.headers["content-type"], "text/html; charset=utf-8");
      assert.ok(httpRes.text.includes("Hello Stdio"));
      assert.ok(httpRes.text.includes('data-hlp-bridge="1"'));
    });

    await test("STDIO.6: tools/call iscv_preview_open with real CanopyGIS fixture verifies motionHint (30fps, 22.8s), < 8 KiB & HTTP 200", async () => {
      const canopyStage = findCanopyStageFixture();
      if (!canopyStage) {
        return { skipped: true, reason: "CanopyGIS fixture not present on disk (CI environment)" };
      }

      const res = await rpc.request("tools/call", {
        name: "iscv_preview_open",
        arguments: { filePath: canopyStage },
      });
      assert.notEqual(res.isError, true, `CanopyGIS open failed: ${JSON.stringify(res)}`);
      const sc = res.structuredContent;
      const bytes = Buffer.byteLength(JSON.stringify(sc), "utf8");
      assert.ok(bytes < EIGHT_KIB, `CanopyGIS structuredContent exceeds 8 KiB (${bytes} B)`);
      assert.ok(sc.url.startsWith(liveOrigin), `URL ${sc.url} must start with ${liveOrigin}`);

      assert.equal(sc.motionHint?.hasSeekToFrame, true, "CanopyGIS hasSeekToFrame must be true");
      assert.equal(sc.motionHint?.fps, 30, `CanopyGIS fps must be 30, got ${sc.motionHint?.fps}`);
      assert.equal(
        sc.motionHint?.durationSec,
        22.8,
        `CanopyGIS durationSec must be 22.8, got ${sc.motionHint?.durationSec}`,
      );
      assert.equal(sc.motionHint?.totalFrames, 684);

      const httpRes = await httpGetUrl(sc.url);
      assert.equal(httpRes.status, 200);
      assert.ok(httpRes.text.includes('data-hlp-bridge="1"'));

      // Verify relative 5-hop font resolves cleanly from returned URL
      const fontUrl = new URL(
        "../../../../../scripts/motion_core/fonts/ArchivoBlack-Regular.ttf",
        sc.url,
      ).href;
      const fontRes = await httpGetUrl(fontUrl);
      assert.equal(fontRes.status, 200);
      assert.equal(fontRes.headers["content-type"], "font/ttf");
    });

    await test("STDIO.7: iscv_preview_list_files, iscv_preview_control, iscv_preview_select_file, iscv_preview_inline & negative security tool calls", async () => {
      // 1. iscv_preview_list_files
      const listRes = await rpc.request("tools/call", {
        name: "iscv_preview_list_files",
        arguments: { dir: tmpWorkspace },
      });
      assert.notEqual(listRes.isError, true);
      const listedNames = listRes.structuredContent.files.map((f) => f.name);
      assert.ok(listedNames.includes("demo_one.html"));
      assert.ok(listedNames.includes("demo_two.html"));
      assert.ok(!listedNames.includes(".env"), "list_files must never list .env");

      // 2. iscv_preview_select_file
      const selRes = await rpc.request("tools/call", {
        name: "iscv_preview_select_file",
        arguments: { filePath: sampleHtml2 },
      });
      assert.notEqual(selRes.isError, true);
      assert.equal(selRes.structuredContent.mode, "preview");
      const selHttp = await httpGetUrl(selRes.structuredContent.url);
      assert.equal(selHttp.status, 200);
      assert.ok(selHttp.text.includes("Selected File Two"));

      // 3. iscv_preview_control (pause, resume, reload, save-stage-override)
      const pauseRes = await rpc.request("tools/call", {
        name: "iscv_preview_control",
        arguments: { action: "pause-watch" },
      });
      assert.notEqual(pauseRes.isError, true);
      assert.equal(pauseRes.structuredContent.watchEnabled, false);

      const resumeRes = await rpc.request("tools/call", {
        name: "iscv_preview_control",
        arguments: { action: "resume-watch" },
      });
      assert.notEqual(resumeRes.isError, true);
      assert.equal(resumeRes.structuredContent.watchEnabled, true);

      const reloadRes = await rpc.request("tools/call", {
        name: "iscv_preview_control",
        arguments: { action: "reload" },
      });
      assert.notEqual(reloadRes.isError, true);
      assert.equal(reloadRes.structuredContent.ok, true);

      const overrideRes = await rpc.request("tools/call", {
        name: "iscv_preview_control",
        arguments: { action: "save-stage-override", fps: 60, durationSec: 12.5, viewport: "16:9" },
      });
      assert.notEqual(overrideRes.isError, true);
      assert.equal(overrideRes.structuredContent.stageOverride?.fps, 60);

      // 4. iscv_preview_inline with raw HTML snippet
      const inlineRes = await rpc.request("tools/call", {
        name: "iscv_preview_inline",
        arguments: {
          html: '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><p>Inline Card Live</p></body></html>',
          height: 360,
        },
      });
      assert.notEqual(inlineRes.isError, true);
      const isc = inlineRes.structuredContent;
      assert.equal(isc.mode, "preview");
      assert.equal(isc.height, 360);
      assert.ok(isc.url.startsWith(liveOrigin));
      const inlineHttp = await httpGetUrl(isc.url);
      assert.equal(inlineHttp.status, 200);
      assert.ok(inlineHttp.text.includes("Inline Card Live"));
      assert.ok(inlineHttp.text.includes('data-hlp-bridge="1"'));

      // 5. Negative security calls must return isError=true without crashing server
      const envReject = await rpc.request("tools/call", {
        name: "iscv_preview_open",
        arguments: { filePath: path.join(tmpWorkspace, ".env") },
      });
      assert.equal(envReject.isError, true, "Opening .env must return isError=true");

      const uncReject = await rpc.request("tools/call", {
        name: "iscv_preview_open",
        arguments: { filePath: "\\\\127.0.0.1\\c$\\evil.html" },
      });
      assert.equal(uncReject.isError, true, "Opening UNC path must return isError=true");

      const forbidList = await rpc.request("tools/call", {
        name: "iscv_preview_list_files",
        arguments: { dir: os.homedir() },
      });
      assert.equal(forbidList.isError, true, "Listing forbidden homedir must return isError=true");

      const hugeInline = await rpc.request("tools/call", {
        name: "iscv_preview_inline",
        arguments: { html: "x".repeat(2 * 1024 * 1024 + 16) },
      });
      assert.equal(hugeInline.isError, true, "Inline HTML > 2 MiB must return isError=true");

      // 6. P0 regression over live stdio: deleted lastFilePath + empty launch iscv_preview_open({}) returns picker cleanly
      const ephemPath = path.join(tmpWorkspace, "ephem_stdio.html");
      fs.writeFileSync(ephemPath, "<!DOCTYPE html><body><h2 id=\"ep\">Temp</h2></body>", "utf8");
      const ephemOpen = await rpc.request("tools/call", {
        name: "iscv_preview_open",
        arguments: { filePath: ephemPath },
      });
      assert.notEqual(ephemOpen.isError, true);

      // XSS rejection over live stdio patch_element
      const xssPatch = await rpc.request("tools/call", {
        name: "iscv_preview_control",
        arguments: {
          action: "patch_element",
          filePath: ephemPath,
          elementId: "ep",
          newOuterHtml: '<h2 id="ep" onclick="alert(1)">Temp</h2>',
        },
      });
      assert.equal(xssPatch.structuredContent?.ok, false, "XSS newOuterHtml must fail");
      assert.equal(xssPatch.structuredContent?.reason, "unsafe-attr-disallowed");

      fs.unlinkSync(ephemPath);
      const emptyAfterDelete = await rpc.request("tools/call", {
        name: "iscv_preview_open",
        arguments: {},
      });
      assert.notEqual(
        emptyAfterDelete.isError,
        true,
        `Empty launch after deleted lastFilePath crashed: ${JSON.stringify(emptyAfterDelete)}`,
      );
      assert.equal(emptyAfterDelete.structuredContent?.mode, "picker");
    });

    await test("STDIO.8 (D-12): Closing child stdin causes clean exit code 0 within 2000 ms (zero zombie)", async () => {
      const t0 = Date.now();
      const exitPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("Child server failed to exit within 2000 ms after stdin EOF (zombie!)"));
        }, 2000);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal, elapsedMs: Date.now() - t0 });
        });
      });

      child.stdin.end();
      const { code, signal, elapsedMs } = await exitPromise;
      assert.equal(code, 0, `Expected exit code 0, got ${code} (signal=${signal})`);
      assert.equal(signal, null, `Expected clean exit without signal, got ${signal}`);
      assert.ok(elapsedMs <= 2000, `Exit took ${elapsedMs} ms (> 2000 ms)`);
      assert.deepEqual(rpc.getStrayStdoutLines(), [], "Unexpected non-JSON lines on stdout");

      // Confirm loopback HTTP server is actually down (no lingering listener)
      if (liveOrigin) {
        let reachable = false;
        try {
          await httpGetUrl(`${liveOrigin}/__preview/events`);
          reachable = true;
        } catch {
          reachable = false;
        }
        assert.equal(reachable, false, "Loopback HTTP server is still listening after child exit!");
      }
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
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
  console.error("Fatal stdio test runner error:", err);
  process.exitCode = 1;
});
