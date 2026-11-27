#!/usr/bin/env python3
"""
End-to-End Headless Chromium Playwright Audit & Visual QA Suite for iscv-live-preview.

Drives the REAL bundled MCP server (`bin/server.cjs`) over stdio JSON-RPC 2.0,
fetches the REAL `ui/pane.html` and `ui/inline.html` MCP App resources via `resources/read`,
hosts them on a distinct cross-origin SEP-1865 test harness origin (`127.0.0.1:<harnessPort>`),
and verifies real cross-origin `MessageChannel` IPC against `127.0.0.1:<previewPort>`.

Portable: zero hardcoded user paths. Locates ISCV-Workspace dynamically via
`$ISCV_WORKSPACE` or `Path(__file__).resolve().parents[2] / "ISCV-Workspace"`,
cleanly skipping real-world CanopyGIS/BoostX fixture blocks if absent on CI while
always running all synthetic temp fixture tests.
"""

from __future__ import annotations

import http.server
import json
import os
import queue
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from playwright.sync_api import Frame, Page, sync_playwright

sys.dont_write_bytecode = True


REPO_ROOT = Path(__file__).resolve().parents[1]
SERVER_BIN = REPO_ROOT / "bin" / "server.cjs"
LOGO_SVG = REPO_ROOT / "assets" / "logo.svg"
DOCS_IMAGES_DIR = REPO_ROOT / "docs" / "images"
UPDATE_DOCS_SCREENSHOTS = os.environ.get("UPDATE_DOCS_SCREENSHOTS") == "1"


def locate_iscv_workspace() -> Path | None:
    env_ws = os.environ.get("ISCV_WORKSPACE")
    if env_ws:
        p = Path(env_ws).resolve()
        if p.is_dir():
            return p
    candidate = REPO_ROOT.parents[1] / "ISCV-Workspace"
    if candidate.is_dir():
        return candidate
    return None


ISCV_WORKSPACE = locate_iscv_workspace()
CANOPY_FIXTURE = (
    ISCV_WORKSPACE
    / "assets"
    / "04_portfolio_motion"
    / "06_canopy_gis"
    / "05_source_stage"
    / "v4"
    / "canopygis_v4_motion_stage.html"
    if ISCV_WORKSPACE
    else None
)
BOOSTX_FIXTURE = (
    ISCV_WORKSPACE
    / "assets"
    / "04_portfolio_motion"
    / "08_boostx_ecosystem"
    / "05_source_stage"
    / "boostx_showreel_stage.html"
    if ISCV_WORKSPACE
    else None
)

EXPECTED_CANOPY_TTFS = {
    "ArchivoBlack-Regular.ttf",
    "Archivo[wdth,wght].ttf",
    "JetBrainsMono-Regular.ttf",
    "JetBrainsMono-Medium.ttf",
    "JetBrainsMono-Bold.ttf",
    "JetBrainsMono-ExtraBold.ttf",
    "IBMPlexSansThai-Regular.ttf",
    "IBMPlexSansThai-Medium.ttf",
    "IBMPlexSansThai-SemiBold.ttf",
    "IBMPlexSansThai-Bold.ttf",
    "SpaceGrotesk[wght].ttf",
    "NotoSansThai-Regular.ttf",
    "NotoSansThai-Bold.ttf",
}

EXPECTED_CANOPY_PNGS = {
    "sat_raw.png",
    "sat_crowns.png",
    "troles_b_gt_pred.png",
    "troles_a_pred.png",
    "ood_1.png",
    "ood_2.png",
    "ood_3.png",
    "ood_4.png",
    "ood_5.png",
    "ood_6.png",
}


# =============================================================================
# 1. Real Bundled MCP Stdio Client (`node bin/server.cjs --data-dir <tmp>`)
# =============================================================================


class McpStdioClient:
    def __init__(self, server_bin: Path, data_dir: Path):
        self.server_bin = server_bin
        self.data_dir = data_dir
        self._proc: subprocess.Popen[bytes] | None = None
        self._lock = threading.Lock()
        self._next_id = 1
        self._pending: dict[int, queue.Queue[dict[str, Any]]] = {}
        self._stderr_lines: list[str] = []
        self._reader_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None

    def start(self) -> None:
        if not self.server_bin.is_file():
            raise FileNotFoundError(f"Bundled server not found: {self.server_bin}")
        self._proc = subprocess.Popen(
            ["node", str(self.server_bin), "--data-dir", str(self.data_dir)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=str(REPO_ROOT),
        )
        self._reader_thread = threading.Thread(target=self._read_stdout, daemon=True)
        self._reader_thread.start()
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)
        self._stderr_thread.start()

        init_res = self.request(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "playwright-e2e-auditor", "version": "1.0.0"},
            },
        )
        if "serverInfo" not in init_res:
            raise RuntimeError(f"Unexpected MCP initialize response: {init_res}")
        self.notify("notifications/initialized", {})

    def _read_stdout(self) -> None:
        assert self._proc and self._proc.stdout
        for raw_line in self._proc.stdout:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            msg_id = msg.get("id")
            if msg_id is not None:
                with self._lock:
                    q = self._pending.pop(msg_id, None)
                if q is not None:
                    q.put(msg)

    def _read_stderr(self) -> None:
        assert self._proc and self._proc.stderr
        for raw_line in self._proc.stderr:
            self._stderr_lines.append(raw_line.decode("utf-8", errors="replace").rstrip())

    def _send(self, payload: dict[str, Any]) -> None:
        assert self._proc and self._proc.stdin
        data = (json.dumps(payload) + "\n").encode("utf-8")
        with self._lock:
            self._proc.stdin.write(data)
            self._proc.stdin.flush()

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        msg: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self._send(msg)

    def request(
        self, method: str, params: dict[str, Any] | None = None, timeout: float = 15.0
    ) -> dict[str, Any]:
        with self._lock:
            req_id = self._next_id
            self._next_id += 1
            q: queue.Queue[dict[str, Any]] = queue.Queue()
            self._pending[req_id] = q

        msg: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            msg["params"] = params
        self._send(msg)

        try:
            resp = q.get(timeout=timeout)
        except queue.Empty as exc:
            stderr_tail = "\n".join(self._stderr_lines[-20:])
            raise TimeoutError(
                f"MCP request {method} timed out after {timeout}s.\nStderr:\n{stderr_tail}"
            ) from exc

        if "error" in resp:
            raise RuntimeError(f"MCP error for {method}: {resp['error']}")
        return resp.get("result", {})

    def read_resource(self, uri: str) -> str:
        res = self.request("resources/read", {"uri": uri})
        contents = res.get("contents") or []
        if not contents:
            raise RuntimeError(f"Empty resources/read for {uri}")
        return str(contents[0].get("text", ""))

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        return self.request("tools/call", {"name": name, "arguments": arguments})

    def close(self) -> None:
        if not self._proc:
            return
        try:
            if self._proc.stdin and not self._proc.stdin.closed:
                self._proc.stdin.close()
        except OSError:
            pass
        try:
            self._proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait(timeout=2.0)
        self._proc = None


# =============================================================================
# 2. Cross-Origin SEP-1865 MCP App Host Harness Server (Distinct Port/Origin)
# =============================================================================


HOST_HTML_TEMPLATE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>SEP-1865 Host Harness</title>
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: #F8FAFC;
    overflow: hidden;
  }
  body.mode-inline {
    overflow: auto;
    padding: 0;
  }
  #appFrame {
    border: 0;
    display: block;
    width: 100%;
    height: 100%;
  }
  body.mode-inline #appFrame {
    width: 100%;
    height: 120px;
  }
</style>
</head>
<body>
<iframe id="appFrame" title="MCP App Frame"></iframe>
<script>
(() => {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") === "inline" ? "inline" : "pane";
  const capsMode = params.get("caps") || "all";
  const theme = params.get("theme") || "light";
  const maxHeight = Number(params.get("maxHeight") || 800);
  const containerW = Number(params.get("width") || window.innerWidth || 640);
  const payloadId = params.get("payloadId") || "";

  document.body.classList.add("mode-" + mode);
  const iframe = document.getElementById("appFrame");

  const hostEvents = {
    initialized: false,
    updateModelContext: [],
    messages: [],
    sizeChanges: [],
    toolCalls: [],
  };

  let initialToolResult = null;
  let resultDispatched = false;

  function makeCaps() {
    if (capsMode === "none") {
      return { serverTools: {} };
    }
    return {
      updateModelContext: { text: {} },
      message: { text: {} },
      serverTools: {},
    };
  }

  function makeHostContext() {
    const base = {
      theme,
      displayMode: mode === "inline" ? "inline" : "fullscreen",
    };
    if (mode === "inline") {
      base.containerDimensions = { maxHeight, width: containerW };
    } else {
      base.containerDimensions = { width: window.innerWidth, height: window.innerHeight };
    }
    return base;
  }

  function postToApp(msg) {
    if (!iframe.contentWindow) return;
    iframe.contentWindow.postMessage(msg, "*");
  }

  function dispatchToolResult(res) {
    if (!res) return;
    postToApp({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: res,
    });
  }

  window.__HOST__ = {
    events: hostEvents,
    sendToolResult: dispatchToolResult,
    setHostContext(ctx) {
      postToApp({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: ctx,
      });
    },
  };

  window.addEventListener("message", async (ev) => {
    if (ev.source !== iframe.contentWindow) return;
    const msg = ev.data;
    if (!msg || msg.jsonrpc !== "2.0") return;

    if (msg.method === "ui/initialize") {
      postToApp({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "Antigravity-Playwright-Harness", version: "1.0.0" },
          hostCapabilities: makeCaps(),
          hostContext: makeHostContext(),
        },
      });
      return;
    }

    if (msg.method === "ui/notifications/initialized") {
      hostEvents.initialized = true;
      if (initialToolResult && !resultDispatched) {
        resultDispatched = true;
        dispatchToolResult(initialToolResult);
      }
      return;
    }

    if (msg.method === "ui/update-model-context") {
      hostEvents.updateModelContext.push({
        ts: performance.now(),
        params: msg.params,
      });
      postToApp({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }

    if (msg.method === "ui/message") {
      hostEvents.messages.push({
        ts: performance.now(),
        params: msg.params,
      });
      postToApp({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }

    if (msg.method === "ui/notifications/size-changed") {
      const h = Number(msg.params?.height || 0);
      const w = Number(msg.params?.width || 0);
      hostEvents.sizeChanges.push({ ts: performance.now(), width: w, height: h });
      if (mode === "inline" && h > 0) {
        iframe.style.height = Math.min(maxHeight, Math.ceil(h)) + "px";
      }
      return;
    }

    if (msg.method === "tools/call") {
      hostEvents.toolCalls.push({ ts: performance.now(), params: msg.params });
      try {
        const resp = await fetch("/api/tool-call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(msg.params || {}),
        });
        const data = await resp.json();
        postToApp({ jsonrpc: "2.0", id: msg.id, result: data });
      } catch (err) {
        postToApp({
          jsonrpc: "2.0",
          id: msg.id,
          result: { isError: true, content: [{ type: "text", text: String(err) }] },
        });
      }
      return;
    }
  });

  async function boot() {
    if (payloadId) {
      const r = await fetch("/api/payload/" + encodeURIComponent(payloadId));
      initialToolResult = await r.json();
    }
    iframe.src = "/ui/" + mode + ".html";
  }

  boot();
})();
</script>
</body>
</html>
"""

MULTI_INLINE_HTML_TEMPLATE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>8 Concurrent Inline Cards Stress Harness</title>
<style>
  body { margin: 8px; background: #F1F5F9; font-family: sans-serif; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
  iframe.card-frame { width: 100%; height: 320px; border: 1px solid #CBD5E1; background: #FFF; }
</style>
</head>
<body>
<div class="grid" id="grid"></div>
<script>
(() => {
  const params = new URLSearchParams(window.location.search);
  const ids = (params.get("ids") || "").split(",").filter(Boolean);
  const grid = document.getElementById("grid");
  const t0 = performance.now();
  const payloads = new Map();
  const frames = [];
  const state = {
    startedAt: t0,
    cards: ids.map((id, idx) => ({
      idx,
      id,
      initialized: false,
      dispatched: false,
      readyAtMs: null,
    })),
  };
  window.__MULTI_STATE__ = state;

  window.addEventListener("message", (ev) => {
    const entry = frames.find((f) => f.iframe.contentWindow === ev.source);
    if (!entry) return;
    const msg = ev.data;
    if (!msg || msg.jsonrpc !== "2.0") return;

    if (msg.method === "ui/initialize") {
      entry.iframe.contentWindow.postMessage({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "MultiInlineHarness", version: "1.0.0" },
          hostCapabilities: { updateModelContext: { text: {} } },
          hostContext: { theme: "light", displayMode: "inline", containerDimensions: { maxHeight: 800, width: 520 } },
        },
      }, "*");
      return;
    }
    if (msg.method === "ui/notifications/initialized") {
      state.cards[entry.idx].initialized = true;
      const res = payloads.get(entry.id);
      if (res && !state.cards[entry.idx].dispatched) {
        state.cards[entry.idx].dispatched = true;
        entry.iframe.contentWindow.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: res,
        }, "*");
      }
      return;
    }
    if (msg.method === "ui/notifications/size-changed") {
      const h = Number(msg.params?.height || 0);
      if (h > 0) entry.iframe.style.height = Math.min(800, Math.ceil(h)) + "px";
      return;
    }
  });

  async function boot() {
    await Promise.all(ids.map(async (id) => {
      const r = await fetch("/api/payload/" + encodeURIComponent(id));
      payloads.set(id, await r.json());
    }));
    const launchTs = performance.now();
    state.launchAt = launchTs;
    ids.forEach((id, idx) => {
      const ifr = document.createElement("iframe");
      ifr.className = "card-frame";
      ifr.id = "card-" + idx;
      ifr.src = "/ui/inline.html?card=" + idx;
      grid.appendChild(ifr);
      frames.push({ idx, id, iframe: ifr });
    });

    // Poll same-origin card frames for bridgeReady completion timestamp
    const timer = setInterval(() => {
      let done = 0;
      for (const f of frames) {
        const rec = state.cards[f.idx];
        if (rec.readyAtMs !== null) {
          done += 1;
          continue;
        }
        try {
          const st = f.iframe.contentWindow?.__HLP_APP__?.getState?.();
          if (st && st.bridgeReady) {
            rec.readyAtMs = performance.now() - launchTs;
            done += 1;
          }
        } catch {}
      }
      if (done === frames.length) {
        state.allReadyMs = performance.now() - launchTs;
        clearInterval(timer);
      }
    }, 15);
  }
  boot();
})();
</script>
</body>
</html>
"""


class HarnessServer:
    def __init__(self, mcp: McpStdioClient, pane_html: str, inline_html: str):
        self.mcp = mcp
        self.pane_html = pane_html
        self.inline_html = inline_html
        self.payloads: dict[str, dict[str, Any]] = {}
        self._counter = 0
        self._httpd: socketserver.ThreadingTCPServer | None = None
        self._thread: threading.Thread | None = None
        self.origin: str = ""

    def register_payload(self, tool_result: dict[str, Any]) -> str:
        self._counter += 1
        pid = f"p{self._counter}"
        self.payloads[pid] = tool_result
        return pid

    def start(self) -> None:
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                pass

            def _send_bytes(self, status: int, content_type: str, body: bytes) -> None:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                parsed = urlparse(self.path)
                p = parsed.path
                if p == "/favicon.ico":
                    self.send_response(204)
                    self.end_headers()
                elif p == "/host.html":
                    self._send_bytes(200, "text/html; charset=utf-8", HOST_HTML_TEMPLATE.encode("utf-8"))
                elif p == "/multi_inline.html":
                    self._send_bytes(
                        200, "text/html; charset=utf-8", MULTI_INLINE_HTML_TEMPLATE.encode("utf-8")
                    )
                elif p == "/ui/pane.html":
                    self._send_bytes(200, "text/html; charset=utf-8", outer.pane_html.encode("utf-8"))
                elif p == "/ui/inline.html":
                    self._send_bytes(200, "text/html; charset=utf-8", outer.inline_html.encode("utf-8"))
                elif p.startswith("/api/payload/"):
                    pid = p.split("/api/payload/", 1)[1]
                    data = outer.payloads.get(pid)
                    if data is None:
                        self._send_bytes(404, "application/json", b'{"error":"not-found"}')
                    else:
                        self._send_bytes(200, "application/json", json.dumps(data).encode("utf-8"))
                else:
                    self._send_bytes(404, "text/plain", b"Not Found")

            def do_POST(self) -> None:
                parsed = urlparse(self.path)
                if parsed.path == "/api/tool-call":
                    length = int(self.headers.get("Content-Length", "0"))
                    raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
                    req = json.loads(raw)
                    res = outer.mcp.call_tool(req.get("name", ""), req.get("arguments", {}))
                    self._send_bytes(200, "application/json", json.dumps(res).encode("utf-8"))
                else:
                    self._send_bytes(404, "text/plain", b"Not Found")

        class ThreadingServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self._httpd = ThreadingServer(("127.0.0.1", 0), Handler)
        port = self._httpd.server_address[1]
        self.origin = f"http://127.0.0.1:{port}"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        if self._httpd:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None


# =============================================================================
# 3. Helpers for Playwright Frame Navigation, WCAG Math, and Audit Reporting
# =============================================================================


@dataclass
class AuditRow:
    invariant: str
    probe: str
    observed: str
    verdict: str  # "PASS" | "FAIL" | "SKIP"


def srgb_channel_lum(c8: float) -> float:
    s = max(0.0, min(1.0, c8 / 255.0))
    return s / 12.92 if s <= 0.04045 else ((s + 0.055) / 1.055) ** 2.4


def hex_contrast_ratio(fg_hex: str, bg_hex: str) -> float:
    def parse_hex(h: str) -> tuple[int, int, int]:
        s = h.lstrip("#")
        if len(s) == 3:
            s = "".join(ch * 2 for ch in s)
        return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)

    fr, fg, fb = parse_hex(fg_hex)
    br, bg, bb = parse_hex(bg_hex)
    lf = 0.2126 * srgb_channel_lum(fr) + 0.7152 * srgb_channel_lum(fg) + 0.0722 * srgb_channel_lum(fb)
    lb = 0.2126 * srgb_channel_lum(br) + 0.7152 * srgb_channel_lum(bg) + 0.0722 * srgb_channel_lum(bb)
    hi, lo = max(lf, lb), min(lf, lb)
    return round((hi + 0.05) / (lo + 0.05), 2)


def read_app_state(app_frame: Frame) -> dict[str, Any] | None:
    return app_frame.evaluate(
        """() => {
          const s = window.__HLP_APP__?.getState?.();
          if (!s) return null;
          const { app, ...rest } = s;
          return rest;
        }"""
    )


def get_app_frame(page: Page) -> Frame:
    for f in page.frames:
        if "/ui/pane.html" in f.url or "/ui/inline.html" in f.url:
            return f
    raise RuntimeError(f"Could not locate MCP App iframe among {[f.url for f in page.frames]}")


def get_stage_frame(page: Page) -> Frame:
    for f in page.frames:
        if "/s/" in f.url:
            return f
    raise RuntimeError(f"Could not locate preview stage iframe among {[f.url for f in page.frames]}")


def wait_for_bridge_ready(page: Page, timeout_ms: int = 12000) -> tuple[Frame, Frame, dict[str, Any]]:
    deadline = time.monotonic() + timeout_ms / 1000.0
    last_state: Any = None
    while time.monotonic() < deadline:
        app_frame = None
        for f in page.frames:
            if "/ui/pane.html" in f.url or "/ui/inline.html" in f.url:
                app_frame = f
                break
        if app_frame is not None:
            try:
                st = read_app_state(app_frame)
                last_state = st
                if st and st.get("bridgeReady") is True and st.get("viewMode") == "preview":
                    stage_frame = get_stage_frame(page)
                    return app_frame, stage_frame, st
            except Exception:
                pass
        page.wait_for_timeout(50)
    raise TimeoutError(f"Timed out waiting for bridgeReady; frames={[f.url for f in page.frames]}, last state={last_state}")


def click_stage_element_real_mouse(
    page: Page, app_frame: Frame, stage_frame: Frame, css_selector: str
) -> dict[str, Any]:
    """
    Computes the real outer-viewport pixel center of `css_selector` inside the CSS-scaled
    `#stageIframe`, moves the real mouse there (triggering hover HUD), waits for rAF,
    and performs a real `page.mouse.click(...)`.
    """
    el_rect = stage_frame.evaluate(
        """(sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          return {
            left: r.left, top: r.top, width: r.width, height: r.height,
            tag: el.tagName.toLowerCase(),
            fontSize: cs.fontSize,
            text: (el.innerText || el.textContent || "").trim().slice(0, 80)
          };
        }""",
        css_selector,
    )
    if not el_rect or el_rect["width"] <= 0 or el_rect["height"] <= 0:
        raise AssertionError(f"Target element {css_selector!r} missing or zero-sized: {el_rect}")

    app_box = page.locator("#appFrame").bounding_box()
    stage_box = app_frame.locator("#stageIframe").bounding_box()
    st = read_app_state(app_frame)
    assert st is not None
    scale = float(st["scale"])

    assert app_box is not None and stage_box is not None
    # Note: Playwright's Frame.locator.bounding_box() returns coordinates in the main page's viewport space!
    vx = stage_box["x"] + (el_rect["left"] + el_rect["width"] * 0.5) * scale
    vy = stage_box["y"] + (el_rect["top"] + el_rect["height"] * 0.5) * scale

    page.mouse.move(vx, vy)
    page.wait_for_timeout(120)
    hover_visible = app_frame.locator("#hoverHud").is_visible()
    hover_text = app_frame.locator("#hoverHud").inner_text() if hover_visible else ""

    page.mouse.click(vx, vy)
    page.wait_for_timeout(150)

    selected = app_frame.evaluate("() => window.__HLP_APP__.getState().selectedEl")
    return {
        "el_rect": el_rect,
        "click_xy": (round(vx, 1), round(vy, 1)),
        "scale": scale,
        "hover_visible": hover_visible,
        "hover_text": hover_text,
        "selected": selected,
    }


def attach_error_collectors(page: Page) -> tuple[list[str], list[str]]:
    console_errors: list[str] = []
    page_errors: list[str] = []

    def on_console(msg: Any) -> None:
        if msg.type == "error":
            console_errors.append(f"[{msg.location.get('url', '')}] {msg.text}")

    def on_pageerror(err: Any) -> None:
        page_errors.append(str(err))

    page.on("console", on_console)
    page.on("pageerror", on_pageerror)
    return console_errors, page_errors


# =============================================================================
# 4. Individual E2E Audit Suites
# =============================================================================


class Auditor:
    def __init__(self) -> None:
        self.rows: list[AuditRow] = []

    def record(self, invariant: str, probe: str, observed: str, passed: bool) -> None:
        verdict = "PASS" if passed else "FAIL"
        self.rows.append(AuditRow(invariant, probe, observed, verdict))
        tag = "[PASS]" if passed else "[FAIL]"
        print(f"{tag} {invariant}: {observed}", flush=True)

    def skip(self, invariant: str, probe: str, reason: str) -> None:
        self.rows.append(AuditRow(invariant, probe, reason, "SKIP"))
        print(f"[SKIP] {invariant}: {reason}", flush=True)

    def run_check(self, invariant: str, probe: str, fn: Callable[[], str]) -> None:
        try:
            obs = fn()
            self.record(invariant, probe, obs, True)
        except Exception as exc:
            tb_line = traceback.format_exc().strip().splitlines()[-1]
            self.record(invariant, probe, f"{exc} ({tb_line})", False)


def launch_chromium(pw: Any) -> Any:
    last_err: Exception | None = None
    for kwargs in (
        {"headless": True},
        {"channel": "chrome", "headless": True},
        {"channel": "msedge", "headless": True},
    ):
        try:
            return pw.chromium.launch(**kwargs)
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f"Unable to launch Playwright Chromium/Chrome/Edge: {last_err}") from last_err


def run_all_audits() -> int:
    auditor = Auditor()

    with tempfile.TemporaryDirectory(prefix="hlp_pw_data_") as data_tmp, tempfile.TemporaryDirectory(
        prefix="hlp_pw_fixtures_"
    ) as fix_tmp, tempfile.TemporaryDirectory(prefix="hlp_pw_shots_") as shot_tmp:
        data_dir = Path(data_tmp)
        fix_dir = Path(fix_tmp)
        screenshots_dir = DOCS_IMAGES_DIR if UPDATE_DOCS_SCREENSHOTS else Path(shot_tmp)
        screenshots_dir.mkdir(parents=True, exist_ok=True)

        mcp = McpStdioClient(SERVER_BIN, data_dir)
        harness: HarnessServer | None = None
        try:
            mcp.start()
            pane_html = mcp.read_resource("ui://iscv-live-preview/pane.html")
            inline_html = mcp.read_resource("ui://iscv-live-preview/inline.html")

            auditor.record(
                "MCP Bundle & Resources Read",
                "resources/read ui://iscv-live-preview/{pane,inline}.html",
                f"pane={len(pane_html)}B, inline={len(inline_html)}B, __HLP_ORIGIN__ injected="
                f"{'__HLP_ORIGIN__' in pane_html and '__HLP_ORIGIN__' in inline_html}",
                ("__HLP_ORIGIN__" in pane_html and "__HLP_ORIGIN__" in inline_html and len(pane_html) > 10000),
            )

            harness = HarnessServer(mcp, pane_html, inline_html)
            harness.start()

            with sync_playwright() as pw:
                browser = launch_chromium(pw)
                try:
                    # ---------------------------------------------------------
                    # SUITE 1: CanopyGIS v4 Motion Stage (CA-03, CA-04, D-14, Screenshots)
                    # ---------------------------------------------------------
                    if CANOPY_FIXTURE and CANOPY_FIXTURE.is_file():
                        run_canopy_suite(auditor, browser, mcp, harness, CANOPY_FIXTURE, screenshots_dir)
                    else:
                        auditor.skip(
                            "Suite 1: CanopyGIS v4 Motion Stage",
                            "CANOPY_FIXTURE lookup",
                            "ISCV-Workspace CanopyGIS fixture not found on host; skipped cleanly.",
                        )

                    # ---------------------------------------------------------
                    # SUITE 2: BoostX Showreel Stage (60fps, 24.0s, supportsAspectParam)
                    # ---------------------------------------------------------
                    if BOOSTX_FIXTURE and BOOSTX_FIXTURE.is_file():
                        run_boostx_suite(auditor, browser, mcp, harness, BOOSTX_FIXTURE)
                    else:
                        auditor.skip(
                            "Suite 2: BoostX Showreel Stage",
                            "BOOSTX_FIXTURE lookup",
                            "ISCV-Workspace BoostX fixture not found on host; skipped cleanly.",
                        )

                    # ---------------------------------------------------------
                    # SUITE 3: Live-Reload + CSS Hot-Swap + Style Patch + Frame 42 Restore + CSP
                    # ---------------------------------------------------------
                    run_live_reload_suite(auditor, browser, mcp, harness, fix_dir)

                    # ---------------------------------------------------------
                    # SUITE 4: Standalone .svg Entry Preview, Backdrop & Inspect
                    # ---------------------------------------------------------
                    run_svg_suite(auditor, browser, mcp, harness)

                    # ---------------------------------------------------------
                    # SUITE 5: Plain HTML Non-Motion Fixture (CA-05 Negative Anchor + State Reset Probe)
                    # ---------------------------------------------------------
                    run_plain_html_suite(auditor, browser, mcp, harness, fix_dir)

                    # ---------------------------------------------------------
                    # SUITE 6: inline.html Height Cap <= 800px, 0 Oscillation, & 8 Concurrent Cards (CA-06)
                    # ---------------------------------------------------------
                    run_inline_and_concurrency_suite(auditor, browser, mcp, harness, fix_dir, screenshots_dir)

                    # ---------------------------------------------------------
                    # SUITE 7: Live Visual Editor, Safe Outer HTML & Opt-in Sync to File (Option 1)
                    # ---------------------------------------------------------
                    run_live_visual_editor_suite(auditor, browser, mcp, harness, fix_dir)

                    # ---------------------------------------------------------
                    # SUITE 8: Hardening Regressions (Dark WCAG, Inline Overlays/660, Sync, Shadow, Keys)
                    # ---------------------------------------------------------
                    run_ui_hardening_regressions_suite(auditor, browser, mcp, harness, fix_dir)
                finally:
                    browser.close()
        finally:
            if harness:
                harness.close()
            mcp.close()

    # Print final Markdown verdict table
    print("\n=== PLAYWRIGHT E2E AUDIT SUMMARY ===")
    print("| Invariant | Probe Command | Observed Output | Verdict |")
    print("| --- | --- | --- | --- |")
    for r in auditor.rows:
        obs_safe = r.observed.replace("|", "\\|").replace("\n", " ")
        print(f"| {r.invariant} | {r.probe} | {obs_safe} | **{r.verdict}** |")

    failed = [r for r in auditor.rows if r.verdict == "FAIL"]
    print(f"\nTotal={len(auditor.rows)}, Passed={sum(r.verdict == 'PASS' for r in auditor.rows)}, Failed={len(failed)}, Skipped={sum(r.verdict == 'SKIP' for r in auditor.rows)}")
    return 1 if failed else 0


# =============================================================================
# Suite 1: CanopyGIS v4 Motion Stage
# =============================================================================


def run_canopy_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
    canopy_path: Path,
    screenshots_dir: Path,
) -> None:
    tool_res = mcp.call_tool(
        "iscv_preview_open",
        {"filePath": str(canopy_path), "watchEnabled": True},
    )
    sc = tool_res.get("structuredContent", {})
    pid = harness.register_payload(tool_res)

    # Confirm cross-origin architecture
    preview_origin = sc.get("origin", "")
    auditor.record(
        "Cross-Origin Harness vs Preview Server",
        "compare harness.origin != preview.origin",
        f"harness={harness.origin}, preview={preview_origin}",
        bool(preview_origin) and preview_origin != harness.origin,
    )

    context = browser.new_context(viewport={"width": 1280, "height": 800})
    page = context.new_page()
    console_errors, page_errors = attach_error_collectors(page)

    ttf_responses: dict[str, int] = {}
    png_responses: dict[str, int] = {}
    failed_requests: list[str] = []

    def on_response(resp: Any) -> None:
        url = resp.url
        if not url.startswith(preview_origin):
            return
        parsed = urlparse(url)
        fname = os.path.basename(parsed.path)
        if fname.endswith(".ttf"):
            ttf_responses[fname] = resp.status
        elif fname.endswith(".png"):
            png_responses[fname] = resp.status
        if resp.status >= 400:
            failed_requests.append(f"{resp.status} {url}")

    page.on("response", on_response)

    try:
        page.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={pid}", wait_until="domcontentloaded")
        app_frame, stage_frame, state = wait_for_bridge_ready(page)

        # Force-load all declared @font-face entries so Chromium exercises every .ttf URL through loopback HTTP
        font_summary = stage_frame.evaluate(
            """async () => {
              const faces = Array.from(document.fonts);
              await Promise.all(faces.map((f) => f.load()));
              await document.fonts.ready;
              return faces.map((f) => ({ family: f.family, weight: f.weight, status: f.status }));
            }"""
        )

        # Verify all <img> elements loaded cleanly
        img_summary = stage_frame.evaluate(
            """async () => {
              const imgs = Array.from(document.querySelectorAll("img"));
              await Promise.all(imgs.map((img) => img.complete ? Promise.resolve() : new Promise((res) => {
                img.addEventListener("load", res, { once: true });
                img.addEventListener("error", res, { once: true });
              })));
              return imgs.map((i) => ({ src: i.getAttribute("src"), complete: i.complete, w: i.naturalWidth, h: i.naturalHeight }));
            }"""
        )

        # 1a. Asset HTTP 200 verification (13/13 .ttf + 10/10 .png)
        def check_assets() -> str:
            missing_ttfs = sorted(EXPECTED_CANOPY_TTFS - set(ttf_responses.keys()))
            bad_ttfs = {k: v for k, v in ttf_responses.items() if v != 200}
            missing_pngs = sorted(EXPECTED_CANOPY_PNGS - set(png_responses.keys()))
            bad_pngs = {k: v for k, v in png_responses.items() if v != 200}
            broken_imgs = [i for i in img_summary if not i["complete"] or i["w"] <= 0]
            unloaded_fonts = [f for f in font_summary if f["status"] != "loaded"]
            assert not missing_ttfs and not bad_ttfs, f"missing_ttfs={missing_ttfs}, bad_ttfs={bad_ttfs}"
            assert not missing_pngs and not bad_pngs, f"missing_pngs={missing_pngs}, bad_pngs={bad_pngs}"
            assert not broken_imgs, f"broken_imgs={broken_imgs}"
            assert not unloaded_fonts, f"unloaded_fonts={unloaded_fonts}"
            assert not failed_requests, f"failed_requests={failed_requests}"
            return f"TTFs={len(ttf_responses)}/13 HTTP 200 (all loaded), PNGs={len(png_responses)}/10 HTTP 200 (all decoded)"

        auditor.run_check("CA-03: CanopyGIS 13/13 .ttf & 10/10 .png HTTP 200", "response status + document.fonts.load()", check_assets)

        # 1b. Default Fit Preset (scaling 1920x1080 cleanly) + Inspect Sidebar Open at Start & Zero Overflow
        def check_preset_and_overflow_wide() -> str:
            st = read_app_state(app_frame)
            assert st is not None
            vp_metrics = app_frame.evaluate(
                """() => {
                  const vp = document.getElementById("stageViewport");
                  const ifr = document.getElementById("stageIframe");
                  const frm = document.getElementById("stageFrame");
                  return {
                    vpClientW: vp.clientWidth, vpScrollW: vp.scrollWidth,
                    vpClientH: vp.clientHeight, vpScrollH: vp.scrollHeight,
                    ifrW: ifr.style.width, ifrH: ifr.style.height, ifrTransform: ifr.style.transform,
                    frmW: frm.style.width, frmH: frm.style.height,
                  };
                }"""
            )
            assert st["viewport"] == "fit", f"Expected default viewport 'fit', got {st['viewport']}"
            assert st["inspect"] is True and st["drawerOpen"] is True and st["drawerTab"] == "inspector", (
                f"Expected Inspect sidebar open & active at start, got {st}"
            )
            assert app_frame.locator("#drawer").is_visible(), "Inspect sidebar should be visible at startup"
            assert vp_metrics["ifrW"] == "1920px" and vp_metrics["ifrH"] == "1080px", f"Unexpected iframe size: {vp_metrics}"
            assert vp_metrics["vpScrollW"] <= vp_metrics["vpClientW"], f"Horizontal overflow: {vp_metrics}"
            assert vp_metrics["vpScrollH"] <= vp_metrics["vpClientH"], f"Vertical overflow: {vp_metrics}"
            return f"viewport={st['viewport']}, drawerOpen=True, iframe=1920x1080, scale={st['scale']:.3f}, overflow=0x0 ({vp_metrics['vpClientW']}x{vp_metrics['vpClientH']})"

        auditor.run_check("CA-03: Default Fit Scaling, Startup Inspect & Zero Overflow (1280x800)", "pane.html @ 1280x800", check_preset_and_overflow_wide)

        # 1c. Motion Stage Scrubber auto-appeared (30fps, 22.8s, 684 frames)
        def check_scrubber_meta() -> str:
            st = read_app_state(app_frame)
            assert st is not None
            scrubber_visible = app_frame.locator("#scrubberBar").is_visible()
            timecode = app_frame.locator("#timecode").inner_text()
            slider_max = app_frame.locator("#scrubberSlider").get_attribute("max")
            assert scrubber_visible, "#scrubberBar should be visible"
            assert st["hasSeekToFrame"] is True, f"hasSeekToFrame={st['hasSeekToFrame']}"
            assert st["fps"] == 30, f"Expected fps=30, got {st['fps']}"
            assert abs(float(st["durationSec"]) - 22.8) < 1e-6, f"Expected durationSec=22.8, got {st['durationSec']}"
            assert st["totalFrames"] == 684, f"Expected totalFrames=684, got {st['totalFrames']}"
            assert slider_max == "684", f"Expected slider max=684, got {slider_max}"
            return f"scrubber visible, fps={st['fps']}, durationSec={st['durationSec']}, totalFrames={st['totalFrames']}, timecode='{timecode}'"

        auditor.run_check("CA-03: CanopyGIS Scrubber Auto-Detection", "inspect #scrubberBar + getState()", check_scrubber_meta)

        # 1d. Perturbation sensitivity (frame 0 -> 150 -> 300 -> 640 => #scene-b1 -> #scene-b2 -> #scene-b3 -> #scene-b7)
        def check_scene_scrubbing() -> str:
            observed_scenes: list[str] = []
            for frame_idx, expected_id in [(0, "scene-b1"), (150, "scene-b2"), (300, "scene-b3"), (640, "scene-b7")]:
                app_frame.evaluate("(f) => window.__HLP_APP__.seekFrame(f)", frame_idx)
                page.wait_for_timeout(120)
                active_ids = stage_frame.evaluate(
                    "() => Array.from(document.querySelectorAll('.scene.active')).map((el) => el.id)"
                )
                assert active_ids == [expected_id], f"At frame {frame_idx}: expected [{expected_id}], got {active_ids}"
                observed_scenes.append(f"f{frame_idx}->{active_ids[0]}")
            return ", ".join(observed_scenes)

        auditor.run_check("CA-03: Perturbation Sensitivity (deltaFrame -> deltaDOM)", "seekFrame(0, 150, 300, 640)", check_scene_scrubbing)

        # 1e. DOM Inspector Motion-Stage .scene Pierce Fix (CA-04) + Hover != Context Mutation
        def check_scene_pierce_inspector() -> str:
            # Scrub to frame 80 (Scene 1 hero lockup visible: .s1-title "CanopyGIS", .s1-ver-pill "v1.8.1")
            app_frame.evaluate("() => window.__HLP_APP__.seekFrame(80)")
            page.wait_for_timeout(150)

            # Verify Inspect button toggles show/hide of Inspect sidebar (ON->OFF->ON)
            app_frame.locator("#btnInspect").click()
            page.wait_for_timeout(120)
            st_off = read_app_state(app_frame)
            assert st_off is not None and st_off["inspect"] is False and st_off["drawerOpen"] is False, (
                f"Expected #btnInspect to hide sidebar & disable inspect, got {st_off}"
            )
            assert app_frame.locator("#drawer").is_hidden(), "Inspect sidebar did not hide on toggle OFF"

            app_frame.locator("#btnInspect").click()
            page.wait_for_timeout(120)
            st_on = read_app_state(app_frame)
            assert st_on is not None and st_on["inspect"] is True and st_on["drawerOpen"] is True and st_on["drawerTab"] == "inspector", (
                f"Expected #btnInspect to reopen sidebar & enable inspect, got {st_on}"
            )
            assert app_frame.locator("#drawer").is_visible(), "Inspect sidebar did not reopen on toggle ON"

            res_s1 = click_stage_element_real_mouse(page, app_frame, stage_frame, "#s1-hero-lockup .s1-title")
            sel = res_s1["selected"]

            # Always capture the 1280x800 wide pane visual QA screenshot (docs/images only when UPDATE_DOCS_SCREENSHOTS=1)
            page.screenshot(path=str(screenshots_dir / "pane_canopy_motion_light.png"), full_page=False)

            assert sel is not None, "Clicking .s1-title returned no selectedEl"
            assert res_s1["hover_visible"], "Unscaled Hover HUD did not appear on mouseover"

            # Verify updateModelContext NEVER called on hover or click!
            umc_before = page.evaluate("() => window.__HOST__.events.updateModelContext.length")
            assert umc_before == 0, f"updateModelContext mutated prematurely on hover/click: count={umc_before}"

            # Verify selected element is inside #scene-b1 (NOT #stage, NOT #stage-perimeter, NOT #scene-b7, NOT data-hlp-bridge)
            assert "scene-b7" not in sel["selector"] and sel["selector"] not in ("#stage", "#stage-perimeter", "body", "html"), (
                f"Hit-test failed to pierce overlay/.scene! Got selector={sel['selector']} ({sel['width']}x{sel['height']})"
            )
            assert "hlp" not in sel["selector"].lower(), f"Selected bridge node: {sel}"
            assert sel["tag"] == "span" and "CanopyGIS" in sel["textSnippet"], (
                f"Expected .s1-title span 'CanopyGIS', got {sel}"
            )

            # Verify unscaled 1920x1080 layout bounding box matches iframe layout rect
            er = res_s1["el_rect"]
            assert abs(sel["x"] - er["left"]) <= 2.5 and abs(sel["y"] - er["top"]) <= 2.5, (
                f"BBox origin mismatch: selected=({sel['x']},{sel['y']}) vs iframe=({er['left']},{er['top']})"
            )
            assert abs(sel["width"] - er["width"]) <= 2.5 and abs(sel["height"] - er["height"]) <= 2.5, (
                f"BBox size mismatch: selected=({sel['width']}x{sel['height']}) vs iframe=({er['width']}x{er['height']})"
            )
            assert sel["fontSize"] and sel["fontSize"].endswith("px"), f"fontSize missing: {sel['fontSize']}"

            # Verify WCAG 2.1 contrast accuracy against manual reference formula
            expected_cr = hex_contrast_ratio(sel["fgHex"], sel["bgHex"])
            assert sel["ratio"] is not None and abs(float(sel["ratio"]) - expected_cr) <= 0.15, (
                f"WCAG contrast mismatch: reported={sel['ratio']} vs manual={expected_cr} ({sel['fgHex']} on {sel['bgHex']})"
            )

            # Verify Inspector Drawer UI displays selector + contrast + Attach to Prompt
            drawer_text = app_frame.locator("#drawerBody").inner_text()
            assert sel["selector"] in drawer_text, "Drawer missing selector"
            assert f"{sel['ratio']:.2f}:1" in drawer_text, "Drawer missing contrast ratio"

            # Also verify clicking #s1-frame's green offset box-shadow at frame 0 selects #s1-frame (NOT #scene-b1!)
            app_frame.evaluate("() => window.__HLP_APP__.seekFrame(0)")
            page.wait_for_timeout(120)
            frame_rect = stage_frame.evaluate(
                "() => { const r = document.getElementById('s1-frame').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; }"
            )
            stage_box = app_frame.locator("#stageIframe").bounding_box()
            st_now = read_app_state(app_frame)
            assert stage_box is not None and st_now is not None
            sc_now = float(st_now["scale"])
            # Click 5px outside bottom edge of #s1-frame (right inside its 9px green box-shadow!)
            shadow_vx = stage_box["x"] + ((frame_rect["left"] + frame_rect["right"]) * 0.5) * sc_now
            shadow_vy = stage_box["y"] + (frame_rect["bottom"] + 5.0) * sc_now
            page.mouse.click(shadow_vx, shadow_vy)
            page.wait_for_timeout(150)
            sel_shadow = app_frame.evaluate("() => window.__HLP_APP__.getState().selectedEl")
            assert sel_shadow is not None and sel_shadow["selector"] == "#s1-frame", (
                f"Clicking green box-shadow of #s1-frame failed! Got {sel_shadow}"
            )
            assert app_frame.locator("#edBoxShadow").is_visible(), "#edBoxShadow card should appear for #s1-frame"
            assert app_frame.locator("#edShadowLayer").is_visible(), "#edShadowLayer switcher should appear for 2-layer shadow on #s1-frame"
            assert app_frame.locator("#edShadowX").input_value() == "9", f"Expected X=9, got {app_frame.locator('#edShadowX').input_value()}"
            assert app_frame.locator("#edShadowHex").input_value() == "#15803D", f"Expected #15803D, got {app_frame.locator('#edShadowHex').input_value()}"
            # Live edit shadow X offset & color on #s1-frame and verify immediate DOM sync, then Reset
            app_frame.locator("#edShadowX").fill("14")
            app_frame.locator("#edShadowHex").fill("#D97706")
            page.wait_for_timeout(140)
            mut_shadow = stage_frame.evaluate("() => getComputedStyle(document.getElementById('s1-frame')).boxShadow")
            assert "14px 9px" in mut_shadow and "217, 119, 6" in mut_shadow, f"Box Shadow card edit failed: {mut_shadow}"
            app_frame.locator("#btnResetEdit").click()
            page.wait_for_timeout(120)
            assert app_frame.locator("#domBreadcrumb .crumb-btn").count() >= 1, "DOM breadcrumb missing"

            # Restore Scene 1 frame 80 selection for subsequent checks
            app_frame.evaluate("() => window.__HLP_APP__.seekFrame(80)")
            page.wait_for_timeout(120)
            click_stage_element_real_mouse(page, app_frame, stage_frame, "#s1-hero-lockup .s1-title")

            # Also verify Scene 2 at frame 150 (#s2-step-2 .s2-step-title "SPLIT")
            app_frame.evaluate("() => window.__HLP_APP__.seekFrame(150)")
            page.wait_for_timeout(150)
            res_s2 = click_stage_element_real_mouse(page, app_frame, stage_frame, "#s2-step-2 .s2-step-title")
            sel2 = res_s2["selected"]
            assert sel2 is not None and "SPLIT" in sel2["textSnippet"], f"Scene 2 pierce failed: {sel2}"
            assert "scene-b7" not in sel2["selector"] and sel2["selector"] != "#stage", f"Bad Scene 2 selector: {sel2}"

            return (
                f"S1='{sel['selector']}' ({sel['width']}x{sel['height']}@{sel['x']},{sel['y']}, "
                f"font={sel['fontSize']}, CR={sel['ratio']}:1 {sel['level']} vs ref {expected_cr}:1); "
                f"ShadowHit='{sel_shadow['selector']}'; "
                f"S2='{sel2['selector']}' ('{sel2['textSnippet']}'); hover->updateModelContext=0"
            )

        auditor.run_check("CA-04: .scene Pierce Hit-Test, Unscaled BBox & WCAG 2.1", "Inspect + real click S1(f80) & S2(f150)", check_scene_pierce_inspector)

        # 1f. Capability Gating D-14: Attach, Clear, Ask Agent, Copy Markdown & 0-px Copy clip
        def check_cap_gating_present() -> str:
            clip_metrics = app_frame.evaluate(
                """() => {
                  const body = document.getElementById("drawerBody");
                  const copyBtn = document.getElementById("btnCopySel");
                  if (!body || !copyBtn) return { ok: false, reason: "missing" };
                  const br = body.getBoundingClientRect();
                  const cr = copyBtn.getBoundingClientRect();
                  return { ok: cr.right <= br.right + 1 && body.scrollWidth <= body.clientWidth + 1, btnRight: cr.right, bodyRight: br.right, sw: body.scrollWidth, cw: body.clientWidth };
                }"""
            )
            assert clip_metrics["ok"], f"Drawer Copy button clipped horizontally: {clip_metrics}"

            attach_btn = app_frame.locator("#btnAttachCtx")
            assert attach_btn.is_visible(), "#btnAttachCtx should be visible when updateModelContext cap exists"
            attach_btn.click()
            page.wait_for_timeout(120)
            calls = page.evaluate("() => window.__HOST__.events.updateModelContext")
            assert len(calls) == 1, f"Expected exactly 1 updateModelContext call, got {len(calls)}"
            md_text = calls[0]["params"]["content"][0]["text"]
            assert "Selector" in md_text and "WCAG 2.1 Contrast" in md_text, f"Unexpected markdown: {md_text}"
            assert "Attached" in app_frame.locator("#btnAttachCtx").inner_text(), "Attach button should reflect attached state"

            # Verify Ask Agent to Edit sends ui/message
            app_frame.locator("#btnAskEdit").click()
            page.wait_for_timeout(120)
            msgs = page.evaluate("() => window.__HOST__.events.messages")
            assert len(msgs) == 1 and msgs[0]["params"]["role"] == "user", f"Expected ui/message call, got {msgs}"

            # Verify Clear Context clears pending context with content: []
            app_frame.locator("#btnClearCtx").click()
            page.wait_for_timeout(120)
            calls_after = page.evaluate("() => window.__HOST__.events.updateModelContext")
            assert len(calls_after) == 2 and calls_after[1]["params"]["content"] == [], f"Clear context failed: {calls_after}"

            # Verify Copy Markdown button shows inline feedback
            app_frame.locator("#btnCopyMd").click()
            page.wait_for_timeout(80)
            copy_lbl = app_frame.locator("#btnCopyMd").inner_text()
            assert "Copied" in copy_lbl or "Blocked" in copy_lbl, f"Copy Markdown gave no inline feedback: {copy_lbl}"

            # Re-attach once so screenshot reflects clean attached state
            app_frame.locator("#btnAttachCtx").click()
            page.wait_for_timeout(80)
            return f"0-px Copy clip, Attach+Clear+AskEdit+CopyMd all verified ({len(md_text)} chars)"

        auditor.run_check("D-14: Capability Gating (updateModelContext Present)", "click #btnAttachCtx with caps=all", check_cap_gating_present)

        # 1g. Narrow Side Pane (420x720 zero overflow + 460x780 screenshot)
        def check_narrow_sidepane() -> str:
            # Close inspect drawer briefly to test clean narrow stage, then also verify with drawer at 420x720
            app_frame.locator("#btnCloseDrawer").click()
            app_frame.evaluate("() => window.__HLP_APP__.seekFrame(80)")
            page.set_viewport_size({"width": 420, "height": 720})
            page.wait_for_timeout(200)
            m420 = app_frame.evaluate(
                """() => {
                  const vp = document.getElementById("stageViewport");
                  return {
                    cw: vp.clientWidth, sw: vp.scrollWidth,
                    ch: vp.clientHeight, sh: vp.scrollHeight,
                    scale: window.__HLP_APP__.getState().scale,
                    docSw: document.documentElement.scrollWidth,
                    docCw: document.documentElement.clientWidth
                  };
                }"""
            )
            assert m420["sw"] <= m420["cw"] and m420["sh"] <= m420["ch"], f"Overflow at 420x720: {m420}"
            assert m420["docSw"] <= m420["docCw"], f"Document horizontal overflow at 420x720: {m420}"

            # Resize to 460x780 and capture narrow side-pane screenshot (with inspector drawer stacked below)
            page.set_viewport_size({"width": 460, "height": 780})
            app_frame.locator("#btnInspect").click()  # keep inspect clean toggle or open drawer
            app_frame.evaluate("() => { if (!window.__HLP_APP__.getState().inspect) window.__HLP_APP__.toggleInspect(true); }")
            page.wait_for_timeout(200)
            # Click Scene 1 title so narrow drawer shows populated inspector cleanly
            click_stage_element_real_mouse(page, app_frame, stage_frame, "#s1-hero-lockup .s1-title")
            page.wait_for_timeout(150)
            page.screenshot(path=str(screenshots_dir / "pane_narrow_sidepane_light.png"), full_page=False)
            return f"420x720 stageViewport={m420['cw']}x{m420['ch']} (0 overflow, scale={m420['scale']:.3f}); saved 460x780 screenshot"

        auditor.run_check("CA-03: Narrow Side Pane (420x720 & 460x780) Zero Overflow", "resize viewport 420x720 & 460x780", check_narrow_sidepane)

        # 1h. Zero console & page errors across CanopyGIS session
        auditor.record(
            "CA-03: Zero Console & Page Errors (CanopyGIS)",
            "page.on('console'/'pageerror')",
            f"console_errors={len(console_errors)}, page_errors={len(page_errors)}"
            + (f" -> {console_errors[:2]} {page_errors[:2]}" if console_errors or page_errors else ""),
            len(console_errors) == 0 and len(page_errors) == 0,
        )
    finally:
        context.close()

    # 1i. Capability Gating D-14: Global View Simulation (caps=none => Attach button HIDDEN)
    ctx_global = browser.new_context(viewport={"width": 1280, "height": 800})
    page_g = ctx_global.new_page()
    try:
        def check_cap_gating_absent() -> str:
            page_g.goto(f"{harness.origin}/host.html?mode=pane&caps=none&payloadId={pid}", wait_until="domcontentloaded")
            af, sf, _ = wait_for_bridge_ready(page_g)
            af.evaluate("() => window.__HLP_APP__.seekFrame(80)")
            page_g.wait_for_timeout(120)
            click_stage_element_real_mouse(page_g, af, sf, "#s1-hero-lockup .s1-title")
            attach_count = af.locator("#btnAttachCtx").count()
            ask_count = af.locator("#btnAskEdit").count()
            copy_visible = af.locator("#btnCopyMd").is_visible()
            assert attach_count == 0, f"#btnAttachCtx must be hidden/absent without cap, count={attach_count}"
            assert ask_count == 0, f"#btnAskEdit must be hidden/absent without cap, count={ask_count}"
            assert copy_visible, "#btnCopyMd fallback must remain visible"
            return f"caps=none -> #btnAttachCtx count={attach_count}, #btnAskEdit count={ask_count}, #btnCopyMd visible={copy_visible}"

        auditor.run_check("D-14: Capability Gating (Global View / Cap Absent)", "pane.html caps=none + inspect select", check_cap_gating_absent)
    finally:
        ctx_global.close()


# =============================================================================
# Suite 2: BoostX Showreel Stage
# =============================================================================


def run_boostx_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
    boostx_path: Path,
) -> None:
    tool_res = mcp.call_tool("iscv_preview_open", {"filePath": str(boostx_path), "watchEnabled": False})
    pid = harness.register_payload(tool_res)

    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    page = ctx.new_page()
    console_errors, page_errors = attach_error_collectors(page)
    try:
        def check_boostx() -> str:
            page.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={pid}", wait_until="domcontentloaded")
            af, sf, st = wait_for_bridge_ready(page)
            assert st["hasSeekToFrame"] is True, f"hasSeekToFrame={st['hasSeekToFrame']}"
            assert st["fps"] == 60, f"Expected fps=60, got {st['fps']}"
            assert abs(float(st["durationSec"]) - 24.0) < 1e-6, f"Expected durationSec=24.0, got {st['durationSec']}"
            assert st["totalFrames"] == 1440, f"Expected totalFrames=1440, got {st['totalFrames']}"
            assert st.get("motionHint", {}).get("supportsAspectParam") is True, (
                f"Expected supportsAspectParam=True, got {st.get('motionHint')}"
            )
            assert af.locator("#scrubberBar").is_visible(), "#scrubberBar should be visible"

            # Verify scene opacity perturbation at frame 0 (scene1) vs frame 228 (scene2) vs frame 1380 (scene9)
            op_map = []
            for f_idx, scene_id in [(0, "scene1"), (228, "scene2"), (1380, "scene9")]:
                af.evaluate("(f) => window.__HLP_APP__.seekFrame(f)", f_idx)
                page.wait_for_timeout(120)
                op = sf.evaluate("(id) => parseFloat(getComputedStyle(document.getElementById(id)).opacity)", scene_id)
                assert op > 0.9, f"BoostX frame {f_idx}: #{scene_id} opacity={op}"
                op_map.append(f"f{f_idx}:{scene_id}={op:.2f}")

            # Also verify BoostX .scene pierce in Inspect Mode (already open at start; Scene 1 frame 60 -> .s1-h1)
            assert st["viewport"] == "fit", f"BoostX expected default viewport 'fit', got {st['viewport']}"
            af.evaluate("() => window.__HLP_APP__.seekFrame(60)")
            page.wait_for_timeout(120)
            bx_click = click_stage_element_real_mouse(page, af, sf, "#scene1 .s1-h1")
            bx_sel = bx_click["selected"]
            assert bx_sel is not None and "s1-h1" in bx_sel["selector"], f"BoostX .scene pierce failed: {bx_sel}"

            assert len(console_errors) == 0 and len(page_errors) == 0, (
                f"BoostX errors: console={console_errors}, page={page_errors}"
            )
            return (
                f"fps={st['fps']}, durationSec={st['durationSec']}, totalFrames={st['totalFrames']}, "
                f"supportsAspectParam=True, scenes=[{', '.join(op_map)}], inspect='{bx_sel['selector']}', errors=0"
            )

        auditor.run_check("BoostX Showreel Stage (60fps, 24.0s, AspectParam)", "iscv_preview_open boostx_showreel_stage.html", check_boostx)
    finally:
        ctx.close()


# =============================================================================
# Suite 3: Live-Reload, CSS Hot-Swap, Inline <style> Patch, Frame 42 Restore & CSP
# =============================================================================


def run_live_reload_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
    fix_dir: Path,
) -> None:
    proj = fix_dir / "live_reload_proj"
    proj.mkdir(parents=True, exist_ok=True)
    css_file = proj / "styles.css"
    js_file = proj / "app.js"
    html_file = proj / "index.html"

    css_file.write_text(
        "body { margin: 0; padding: 24px; background-color: rgb(240, 244, 248); font-family: sans-serif; }\n"
        "#headline { color: rgb(15, 23, 42); font-size: 28px; }\n",
        encoding="utf-8",
    )
    js_file.write_text(
        "window.__bootCount = (window.__bootCount || 0) + 1;\n"
        "window.__lastFrame = 0;\n"
        "// 10.0s total\n"
        "window.seekToFrame = function(frame, fps = 30) {\n"
        "  window.__lastFrame = frame;\n"
        "  const out = document.getElementById('frame-out');\n"
        "  if (out) out.textContent = 'FRAME:' + frame;\n"
        "};\n"
        "window.seekToFrame(0, 30);\n",
        encoding="utf-8",
    )

    def render_html(inline_bg: str, thai_text: str) -> str:
        return (
            "<!DOCTYPE html>\n"
            '<html lang="th">\n'
            "<head>\n"
            '<meta charset="utf-8" />\n'
            "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'self'\">\n"
            "<title>Live Reload Thai CSP Fixture</title>\n"
            '<link rel="stylesheet" href="styles.css" />\n'
            f"<style>#inline-pill {{ display: inline-block; padding: 8px 14px; background-color: {inline_bg}; color: rgb(15, 23, 42); }}</style>\n"
            "</head>\n"
            "<body>\n"
            f'<h1 id="headline">{thai_text}</h1>\n'
            '<div id="inline-pill">INLINE PILL</div>\n'
            '<div id="frame-out">FRAME:0</div>\n'
            '<script src="app.js"></script>\n'
            "</body>\n"
            "</html>\n"
        )

    html_file.write_text(
        render_html("rgb(255, 255, 255)", "ทดสอบภาษาไทย รอบที่ 1 — ระบบแสดงผลแบบเรียลไทม์"),
        encoding="utf-8",
    )

    tool_res = mcp.call_tool(
        "iscv_preview_open",
        {"filePath": str(html_file), "rootDir": str(proj), "watchEnabled": True},
    )
    pid = harness.register_payload(tool_res)

    ctx = browser.new_context(viewport={"width": 1000, "height": 700})
    page = ctx.new_page()
    console_errors, page_errors = attach_error_collectors(page)
    try:
        page.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={pid}", wait_until="domcontentloaded")
        af, sf, st = wait_for_bridge_ready(page)
        # Allow SSE EventSource to establish cleanly & fs.watch to arm
        page.wait_for_timeout(350)

        # Verify Thai UTF-8 + CSP clean boot + scrub to frame 42
        def check_initial_csp_and_frame42() -> str:
            text = sf.locator("#headline").inner_text()
            boot = sf.evaluate("() => window.__bootCount")
            assert "ทดสอบภาษาไทย รอบที่ 1" in text, f"Thai UTF-8 corrupted: {text!r}"
            assert boot == 1, f"Expected __bootCount=1, got {boot}"
            assert len(console_errors) == 0 and len(page_errors) == 0, (
                f"CSP or runtime errors: console={console_errors}, page={page_errors}"
            )
            af.evaluate("() => window.__HLP_APP__.seekFrame(42)")
            page.wait_for_timeout(150)
            fout = sf.locator("#frame-out").inner_text()
            assert fout == "FRAME:42", f"Expected FRAME:42, got {fout}"
            return f"CSP script-src 'self' ok (0 errors), Thai UTF-8 intact, __bootCount={boot}, frame={fout}"

        auditor.run_check("Live-Reload Setup: CSP + Thai UTF-8 + Frame 42", "open temp fixture & seekFrame(42)", check_initial_csp_and_frame42)

        # Step 3a: Modify external styles.css -> CSS hot-swap WITHOUT iframe reload (__bootCount === 1)
        def check_css_hotswap() -> str:
            css_file.write_text(
                "body { margin: 0; padding: 24px; background-color: rgb(254, 243, 199); font-family: sans-serif; }\n"
                "#headline { color: rgb(21, 128, 61); font-size: 28px; }\n",
                encoding="utf-8",
            )
            deadline = time.monotonic() + 5.0
            bg = ""
            while time.monotonic() < deadline:
                bg = sf.evaluate("() => getComputedStyle(document.body).backgroundColor")
                if bg == "rgb(254, 243, 199)":
                    break
                page.wait_for_timeout(80)
            boot = sf.evaluate("() => window.__bootCount")
            fout = sf.locator("#frame-out").inner_text()
            assert bg == "rgb(254, 243, 199)", f"CSS hot-swap failed; computed bg={bg!r}"
            assert boot == 1, f"Iframe reloaded during CSS hot-swap! __bootCount={boot}"
            assert fout == "FRAME:42", f"Frame drifted during CSS hot-swap: {fout}"
            return f"body.bg={bg}, __bootCount={boot} (0 reload), frame={fout}"

        auditor.run_check("Live-Reload: External .css Hot-Swap (Zero Reload)", "modify styles.css -> check computed bg & __bootCount", check_css_hotswap)

        # Step 3b: Modify inline <style> ONLY -> style patched in place (__bootCount === 1)
        def check_inline_style_patch() -> str:
            html_file.write_text(
                render_html("rgb(220, 252, 231)", "ทดสอบภาษาไทย รอบที่ 1 — ระบบแสดงผลแบบเรียลไทม์"),
                encoding="utf-8",
            )
            deadline = time.monotonic() + 5.0
            pill_bg = ""
            while time.monotonic() < deadline:
                pill_bg = sf.evaluate("() => getComputedStyle(document.getElementById('inline-pill')).backgroundColor")
                if pill_bg == "rgb(220, 252, 231)":
                    break
                page.wait_for_timeout(80)
            boot = sf.evaluate("() => window.__bootCount")
            fout = sf.locator("#frame-out").inner_text()
            assert pill_bg == "rgb(220, 252, 231)", f"Inline <style> patch failed; pill_bg={pill_bg!r}"
            assert boot == 1, f"Iframe reloaded during inline <style> patch! __bootCount={boot}"
            assert fout == "FRAME:42", f"Frame drifted during inline <style> patch: {fout}"
            return f"#inline-pill.bg={pill_bg}, __bootCount={boot} (0 reload), frame={fout}"

        auditor.run_check("Live-Reload: Inline <style>-Only Patch (Zero Reload)", "modify <style> in index.html -> check pill bg & __bootCount", check_inline_style_patch)

        # Step 3c: Modify HTML body text -> iframe reloads cleanly AND automatically restores frame 42
        def check_html_reload_frame_restore() -> str:
            prev_epoch = af.evaluate("() => window.__HLP_APP__.getState().loadEpoch")
            html_file.write_text(
                render_html("rgb(220, 252, 231)", "ทดสอบภาษาไทย รอบที่ 2 — โหลดใหม่และกู้คืนเฟรม 42"),
                encoding="utf-8",
            )
            deadline = time.monotonic() + 6.0
            new_epoch = prev_epoch
            headline = ""
            fout = ""
            last_frame = -1
            while time.monotonic() < deadline:
                try:
                    st_now = read_app_state(af) or {}
                    new_epoch = st_now.get("loadEpoch", prev_epoch)
                    if new_epoch > prev_epoch and st_now.get("bridgeReady"):
                        sf_new = get_stage_frame(page)
                        headline = sf_new.locator("#headline").inner_text()
                        fout = sf_new.locator("#frame-out").inner_text()
                        last_frame = sf_new.evaluate("() => window.__lastFrame")
                        if "รอบที่ 2" in headline and fout == "FRAME:42":
                            break
                except Exception:
                    pass
                page.wait_for_timeout(80)
            assert new_epoch > prev_epoch, f"Expected loadEpoch increment on HTML body edit: {prev_epoch}->{new_epoch}"
            assert "รอบที่ 2" in headline, f"Reloaded HTML text missing: {headline!r}"
            assert fout == "FRAME:42" and last_frame == 42, f"Frame 42 not restored after reload: fout={fout}, __lastFrame={last_frame}"
            assert len(console_errors) == 0 and len(page_errors) == 0, f"Errors: {console_errors} {page_errors}"
            return f"loadEpoch {prev_epoch}->{new_epoch}, headline updated (Thai intact), restored {fout} (__lastFrame={last_frame}), errors=0"

        auditor.run_check("Live-Reload: HTML Body Reload + Auto Frame 42 Restore", "modify body text -> check reload & frame 42", check_html_reload_frame_restore)
    finally:
        ctx.close()


# =============================================================================
# Suite 4: Standalone .svg Entry Preview, Backdrop Toggle & Inspect
# =============================================================================


def run_svg_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
) -> None:
    tool_res = mcp.call_tool("iscv_preview_open", {"filePath": str(LOGO_SVG), "watchEnabled": False})
    pid = harness.register_payload(tool_res)

    ctx = browser.new_context(viewport={"width": 1000, "height": 720})
    page = ctx.new_page()
    console_errors, page_errors = attach_error_collectors(page)
    try:
        page.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={pid}", wait_until="domcontentloaded")
        af, sf, st = wait_for_bridge_ready(page)

        def check_svg_backdrop_toggle() -> str:
            assert st["kind"] == "svg", f"Expected kind='svg', got {st['kind']}"
            assert sf.locator("#hlp-svg-stage > svg").count() == 1, "Standalone SVG shell missing #hlp-svg-stage > svg"

            # Toggle SVG backdrop: checker -> light -> dark -> checker AND verify actual computed CSS background
            btn_bg = af.locator("#btnSvgBg")
            assert btn_bg.is_visible(), "#btnSvgBg should be visible for standalone SVG"
            bg_states = []
            expected_rgb = {
                "light": "rgb(255, 255, 255)",
                "dark": "rgb(20, 22, 26)",
                "checker": "rgb(246, 247, 249)",
            }
            for expected_mode in ["light", "dark", "checker"]:
                btn_bg.click()
                page.wait_for_timeout(120)
                doc_mode = sf.evaluate("() => document.documentElement.dataset.hlpSvgBg")
                body_style = sf.evaluate(
                    "() => ({ bg: getComputedStyle(document.body).backgroundColor, img: getComputedStyle(document.body).backgroundImage })"
                )
                assert doc_mode == expected_mode, f"Expected backdrop {expected_mode}, got {doc_mode}"
                assert body_style["bg"] == expected_rgb[expected_mode], (
                    f"SVG backdrop '{expected_mode}' did NOT update rendered body background! "
                    f"Expected {expected_rgb[expected_mode]}, observed {body_style['bg']} (img={body_style['img'][:48]})"
                )
                bg_states.append(f"{doc_mode}({body_style['bg']})")
            return f"kind=svg, backdrops=[{', '.join(bg_states)}]"

        auditor.run_check("Standalone .svg Backdrop Toggle (Checker/Light/Dark)", "click #btnSvgBg + verify computed body bg", check_svg_backdrop_toggle)

        def check_svg_inspect() -> str:
            res_poly = click_stage_element_real_mouse(page, af, sf, "#hlp-svg-stage svg polygon")
            sel_poly = res_poly["selected"]
            assert sel_poly is not None and sel_poly["tag"] == "polygon", f"Expected <polygon>, got {sel_poly}"
            assert sel_poly["width"] > 0 and sel_poly["height"] > 0 and sel_poly["ratio"] is not None, (
                f"Invalid polygon inspect metrics: {sel_poly}"
            )

            res_text = click_stage_element_real_mouse(page, af, sf, "#hlp-svg-stage svg text")
            sel_text = res_text["selected"]
            assert sel_text is not None and sel_text["tag"] == "text", f"Expected <text>, got {sel_text}"
            assert "ISCV" in sel_text["textSnippet"], f"Expected 'ISCV' text snippet, got {sel_text}"
            assert sel_text["width"] > 0 and sel_text["height"] > 0 and sel_text["ratio"] is not None, (
                f"Invalid text inspect metrics: {sel_text}"
            )
            assert len(console_errors) == 0 and len(page_errors) == 0, f"SVG errors: {console_errors} {page_errors}"
            return (
                f"polygon(sel='{sel_poly['selector']}', {sel_poly['width']}x{sel_poly['height']}, CR={sel_poly['ratio']}), "
                f"text(sel='{sel_text['selector']}', '{sel_text['textSnippet']}', CR={sel_text['ratio']}), errors=0"
            )

        auditor.run_check("Standalone .svg Inspect (<polygon> & <text>)", "iscv_preview_open assets/logo.svg + Inspect clicks", check_svg_inspect)
    finally:
        ctx.close()


# =============================================================================
# Suite 5: Plain HTML Non-Motion Fixture (CA-05 Negative Anchor + State Reset Probe)
# =============================================================================


def run_plain_html_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
    fix_dir: Path,
) -> None:
    plain_dir = fix_dir / "plain_proj"
    plain_dir.mkdir(parents=True, exist_ok=True)
    plain_html = plain_dir / "plain.html"
    plain_html.write_text(
        "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'/><title>Plain Static Page</title></head>"
        "<body style='margin:0;padding:32px;background:#FFFFFF;color:#0F172A;font-family:sans-serif;'>"
        "<h1 id='plain-title'>Plain HTML Document</h1><p>No motion scrubber should appear.</p>"
        "</body></html>",
        encoding="utf-8",
    )

    motion_html = plain_dir / "mini_motion.html"
    motion_html.write_text(
        "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'/><title>Mini Motion</title></head>"
        "<body><div id='stage' style='width:1920px;height:1080px;overflow:hidden;'>Stage</div>"
        "<script>window.seekToFrame = function(f, fps = 30) { window.__f = f; }; // 5.0s total</script></body></html>",
        encoding="utf-8",
    )

    plain_res = mcp.call_tool("iscv_preview_open", {"filePath": str(plain_html), "watchEnabled": False})
    motion_res = mcp.call_tool("iscv_preview_open", {"filePath": str(motion_html), "watchEnabled": False})
    plain_pid = harness.register_payload(plain_res)
    motion_pid = harness.register_payload(motion_res)

    # 5a. Fresh pane with plain HTML (CA-05)
    ctx = browser.new_context(viewport={"width": 1000, "height": 700})
    page = ctx.new_page()
    console_errors, page_errors = attach_error_collectors(page)
    try:
        def check_plain_fresh() -> str:
            page.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={plain_pid}", wait_until="domcontentloaded")
            af, sf, st = wait_for_bridge_ready(page)
            # Wait > 1.1s to verify delayed motion probes (250ms, 1000ms) never false-trigger
            page.wait_for_timeout(1150)
            st2 = read_app_state(af)
            assert st2 is not None
            scrubber_hidden = af.locator("#scrubberBar").is_hidden()
            seek_typeof = sf.evaluate("() => typeof window.seekToFrame")
            assert scrubber_hidden, "#scrubberBar must be strictly hidden on plain HTML"
            assert st2["hasSeekToFrame"] is False, f"Expected hasSeekToFrame=False, got {st2['hasSeekToFrame']}"
            assert seek_typeof == "undefined", f"Bridge leaked window.seekToFrame! typeof={seek_typeof}"
            assert len(console_errors) == 0 and len(page_errors) == 0, f"Errors: {console_errors} {page_errors}"
            return f"scrubber hidden={scrubber_hidden}, hasSeekToFrame={st2['hasSeekToFrame']}, typeof seekToFrame='{seek_typeof}'"

        auditor.run_check("CA-05: Plain HTML Non-Motion Negative Anchor (Fresh Pane)", "iscv_preview_open plain.html + wait 1.15s", check_plain_fresh)
    finally:
        ctx.close()

    # 5b. Adversarial State-Reset Probe: Motion Stage -> Plain HTML in SAME pane
    ctx2 = browser.new_context(viewport={"width": 1000, "height": 700})
    page2 = ctx2.new_page()
    try:
        def check_motion_to_plain_reset() -> str:
            page2.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={motion_pid}", wait_until="domcontentloaded")
            af, _, st_m = wait_for_bridge_ready(page2)
            assert st_m["hasSeekToFrame"] is True and af.locator("#scrubberBar").is_visible(), "Motion fixture did not activate scrubber"

            # Now switch the SAME pane to plain HTML via tool-result
            page2.evaluate("(res) => window.__HOST__.sendToolResult(res)", plain_res)
            # Wait for loadEpoch to increment and bridgeReady
            prev_epoch = st_m["loadEpoch"]
            deadline = time.monotonic() + 5.0
            st_p = st_m
            while time.monotonic() < deadline:
                st_p = read_app_state(af) or st_m
                if st_p.get("loadEpoch", 0) > prev_epoch and st_p.get("bridgeReady"):
                    break
                page2.wait_for_timeout(50)

            scrubber_hidden = af.locator("#scrubberBar").is_hidden()
            assert st_p["hasSeekToFrame"] is False and scrubber_hidden, (
                f"STALE STATE LEAK: switching motion->plain left hasSeekToFrame={st_p['hasSeekToFrame']}, "
                f"scrubberHidden={scrubber_hidden}, kindBadge='{af.locator('#kindBadge').inner_text()}'"
            )
            return f"motion->plain reset clean: hasSeekToFrame={st_p['hasSeekToFrame']}, scrubberHidden={scrubber_hidden}"

        auditor.run_check("Adversarial CA-05: Motion -> Plain HTML State Reset (Same Pane)", "switch same pane from motion to plain HTML", check_motion_to_plain_reset)
    finally:
        ctx2.close()


# =============================================================================
# Suite 6: inline.html Height Cap <= 800px, 0 Oscillation & 8 Concurrent Cards
# =============================================================================


def run_inline_and_concurrency_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
    fix_dir: Path,
    screenshots_dir: Path,
) -> None:
    tall_dir = fix_dir / "inline_proj"
    tall_dir.mkdir(parents=True, exist_ok=True)
    tall_html = tall_dir / "tall_card.html"
    rows_html = "".join(
        f"<div style='padding:12px 16px;margin:8px 0;background:#FFFFFF;border:1px solid #CBD5E1;border-radius:6px;'>"
        f"<strong>Telemetry Row #{i:02d}</strong> — Spatial index verification block</div>"
        for i in range(1, 55)
    )
    tall_html.write_text(
        "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'/><title>ISCV Spatial Telemetry Card</title></head>"
        "<body style='margin:0;padding:18px;background:#F1F5F9;color:#0F172A;font-family:system-ui,sans-serif;'>"
        "<div style='display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;'>"
        "<h2 style='margin:0;font-size:18px;'>ISCV Live Inline Preview — Bounded Card</h2>"
        "<span style='font-family:monospace;font-size:12px;padding:3px 8px;background:#ECFDF5;color:#15803D;border:1px solid #15803D;border-radius:99px;'>2500px DOC</span>"
        "</div>"
        f"{rows_html}"
        "</body></html>",
        encoding="utf-8",
    )

    # 6a. Tall inline HTML height cap (<= 800px) & 0 ResizeObserver oscillation over 500ms
    inline_res = mcp.call_tool(
        "iscv_preview_inline",
        {"filePath": str(tall_html), "height": 520, "liveReload": False},
    )
    inline_pid = harness.register_payload(inline_res)

    ctx = browser.new_context(viewport={"width": 640, "height": 800})
    page = ctx.new_page()
    console_errors, page_errors = attach_error_collectors(page)
    try:
        def check_inline_height_and_oscillation() -> str:
            page.goto(
                f"{harness.origin}/host.html?mode=inline&caps=all&width=640&maxHeight=800&payloadId={inline_pid}",
                wait_until="domcontentloaded",
            )
            af, sf, st = wait_for_bridge_ready(page)
            # Let initial layout settle
            page.wait_for_timeout(300)

            events_t0 = page.evaluate("() => window.__HOST__.events.sizeChanges.length")
            h_t0 = af.evaluate(
                """() => ({
                  docScrollH: document.documentElement.scrollHeight,
                  bodyRectH: Math.ceil(document.body.getBoundingClientRect().height),
                  shellRectH: Math.ceil(document.getElementById("shellRoot").getBoundingClientRect().height),
                  innerDocH: 0
                })"""
            )
            inner_h = sf.evaluate("() => document.documentElement.scrollHeight")

            # Observe 550ms for zero ResizeObserver oscillation
            page.wait_for_timeout(550)
            events_t1 = page.evaluate("() => window.__HOST__.events.sizeChanges")
            h_t1 = af.evaluate(
                """() => ({
                  docScrollH: document.documentElement.scrollHeight,
                  bodyRectH: Math.ceil(document.body.getBoundingClientRect().height),
                  shellRectH: Math.ceil(document.getElementById("shellRoot").getBoundingClientRect().height)
                })"""
            )
            oscillations = len(events_t1) - events_t0

            assert inner_h > 2000, f"Sanity check: tall fixture should exceed 2000px, got {inner_h}"
            assert h_t1["docScrollH"] <= 800, f"inline.html scrollHeight exceeded 800px: {h_t1}"
            assert abs(h_t1["docScrollH"] - h_t0["docScrollH"]) <= 4, f"inline.html height drifted: t0={h_t0} t1={h_t1}"
            assert h_t1["bodyRectH"] <= 800, f"inline.html body rect exceeded 800px: {h_t1}"
            assert h_t1["shellRectH"] <= 800, f"inline.html shell rect exceeded 800px: {h_t1}"
            assert oscillations == 0, f"ResizeObserver oscillation detected over 550ms: {events_t1[events_t0:]}"
            assert len(console_errors) == 0 and len(page_errors) == 0, f"Inline errors: {console_errors} {page_errors}"

            # Capture inline_card_light.png (if CanopyGIS exists, capture a crisp inline CanopyGIS card; else capture this card)
            if CANOPY_FIXTURE and CANOPY_FIXTURE.is_file():
                canopy_inline_res = mcp.call_tool(
                    "iscv_preview_inline",
                    {"filePath": str(CANOPY_FIXTURE), "height": 480, "frame": 80, "liveReload": False},
                )
                canopy_inline_pid = harness.register_payload(canopy_inline_res)
                page.goto(
                    f"{harness.origin}/host.html?mode=inline&caps=all&width=640&maxHeight=800&payloadId={canopy_inline_pid}",
                    wait_until="domcontentloaded",
                )
                af_c, sf_c, _ = wait_for_bridge_ready(page)
                page.wait_for_timeout(300)
                c_h = af_c.evaluate("() => document.documentElement.scrollHeight")
                assert c_h <= 800, f"CanopyGIS inline card exceeded 800px: {c_h}"
                page.locator("#appFrame").screenshot(path=str(screenshots_dir / "inline_card_light.png"))
            else:
                page.locator("#appFrame").screenshot(path=str(screenshots_dir / "inline_card_light.png"))

            return (
                f"innerDoc={inner_h}px capped -> inline docScrollH={h_t1['docScrollH']}px, "
                f"shellH={h_t1['shellRectH']}px (<=800), oscillations_550ms={oscillations}, errors=0"
            )

        auditor.run_check("CA-06: inline.html Height Cap (<=800px) & 0 Oscillation", "inline.html @ 640x800 + 550ms RO watch", check_inline_height_and_oscillation)
    finally:
        ctx.close()

    # 6b. 8 Concurrent Inline Cards (zero Chromium 6-connection SSE deadlock; card #8 < 1.5s)
    card_pids: list[str] = []
    for i in range(1, 9):
        snippet = (
            f"<!DOCTYPE html><html><head><meta charset='utf-8'/><title>Inline Card #{i}</title></head>"
            f"<body style='margin:0;padding:14px;background:#FFFFFF;color:#0F172A;font-family:monospace;'>"
            f"<div id='card-id'>CARD-{i}</div><p>Concurrent inline preview slot {i}/8.</p>"
            f"</body></html>"
        )
        res_i = mcp.call_tool(
            "iscv_preview_inline",
            {"html": snippet, "title": f"Card #{i}", "height": 260, "liveReload": False},
        )
        card_pids.append(harness.register_payload(res_i))

    ctx_multi = browser.new_context(viewport={"width": 1200, "height": 900})
    page_m = ctx_multi.new_page()
    m_console_errors, m_page_errors = attach_error_collectors(page_m)
    try:
        def check_8_concurrent_inline_cards() -> str:
            ids_param = ",".join(card_pids)
            page_m.goto(f"{harness.origin}/multi_inline.html?ids={ids_param}", wait_until="domcontentloaded")
            deadline = time.monotonic() + 5.0
            st_multi: dict[str, Any] = {}
            while time.monotonic() < deadline:
                st_multi = page_m.evaluate("() => window.__MULTI_STATE__")
                if st_multi and st_multi.get("allReadyMs") is not None:
                    break
                page_m.wait_for_timeout(30)

            all_ready_ms = st_multi.get("allReadyMs")
            card_times = [c.get("readyAtMs") for c in st_multi.get("cards", [])]
            assert all_ready_ms is not None, f"Not all 8 cards completed handshake within 5s: {card_times}"
            card8_ms = float(card_times[-1])
            assert card8_ms < 1500.0 and float(all_ready_ms) < 1500.0, (
                f"Slow/deadlocked concurrent cards! card8={card8_ms:.1f}ms, all8={all_ready_ms:.1f}ms, times={card_times}"
            )
            assert len(m_console_errors) == 0 and len(m_page_errors) == 0, (
                f"Multi-card errors: console={m_console_errors}, page={m_page_errors}"
            )
            return f"8/8 inline cards ready in {all_ready_ms:.1f} ms (card#8={card8_ms:.1f} ms < 1500 ms, 0 SSE deadlock, 0 errors)"

        auditor.run_check("CA-06: 8 Concurrent Inline Cards (< 1.5s, 0 SSE Deadlock)", "multi_inline.html with 8 simultaneous inline iframes", check_8_concurrent_inline_cards)
    finally:
        ctx_multi.close()


# =============================================================================
# Suite 7: Live Visual Editor, Safe Outer HTML & Opt-in Sync to File (Option 1)
# =============================================================================


def run_live_visual_editor_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
    fix_dir: Path,
) -> None:
    proj = fix_dir / "live_edit_proj"
    proj.mkdir(parents=True, exist_ok=True)
    html_file = proj / "editor.html"
    html_file.write_text(
        "<!DOCTYPE html>\n"
        '<html lang="en">\n'
        "<head>\n"
        '<meta charset="utf-8" />\n'
        "<title>Live Visual Editor Fixture</title>\n"
        "<style>\n"
        "body { margin: 0; padding: 32px; background: #FFFFFF; color: #0F172A; font-family: system-ui, sans-serif; }\n"
        "#edit-hero { margin: 0 0 16px 0; font-size: 32px; line-height: 40px; color: #0F172A; }\n"
        "#dyn-node { margin-top: 16px; padding: 10px 14px; background: #F1F5F9; color: #334155; display: inline-block; }\n"
        "</style>\n"
        "</head>\n"
        "<body>\n"
        '<h1 id="edit-hero">Initial Title</h1>\n'
        '<span id="edit-badge">Static Badge</span>\n'
        '<h2 id="wrap-h2" style="width:360px;font-size:28px;line-height:1.15;margin:20px 0;">EMPIRICAL <mark id="wrap-mark" style="background:#FFB700;padding:0 6px;border:2px solid #121417;-webkit-box-decoration-break:clone;box-decoration-break:clone;">SPATIAL INTELLIGENCE</mark>, 4D</h2>\n'
        '<p id="inline-lead"><strong>ISCV</strong> engineers <code>fast</code> GIS.</p>\n'
        "<script>\n"
        "window.__bootCount = (window.__bootCount || 0) + 1;\n"
        "const dyn = document.createElement('div');\n"
        "dyn.id = 'dyn-node';\n"
        "dyn.textContent = 'JS Dynamic Node';\n"
        "document.body.appendChild(dyn);\n"
        "</script>\n"
        "</body>\n"
        "</html>\n",
        encoding="utf-8",
    )

    tool_res = mcp.call_tool(
        "iscv_preview_open",
        {"filePath": str(html_file), "rootDir": str(proj), "watchEnabled": True},
    )
    pid = harness.register_payload(tool_res)

    ctx = browser.new_context(viewport={"width": 1200, "height": 800})
    page = ctx.new_page()
    console_errors, page_errors = attach_error_collectors(page)
    try:
        page.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={pid}", wait_until="domcontentloaded")
        af, sf, _ = wait_for_bridge_ready(page)
        page.wait_for_timeout(300)

        click_stage_element_real_mouse(page, af, sf, "#edit-hero")

        # 7a. Live Card Editing + Focus Preservation + Live WCAG 2.1 + Before->After Diff Markdown
        def check_live_card_edits_and_diff() -> str:
            fg_inp = af.locator("#edFgHex")
            fg_inp.click()
            fg_inp.fill("#DC2626")
            page.wait_for_timeout(150)
            active_id = af.evaluate("() => document.activeElement?.id || ''")
            assert active_id == "edFgHex", f"Focus lost during live color edit! activeElement={active_id!r}"

            stage_color = sf.evaluate("() => getComputedStyle(document.getElementById('edit-hero')).color")
            assert stage_color == "rgb(220, 38, 38)", f"Stage color did not live-sync: {stage_color}"

            cr_text = af.locator("#contrastRatioVal").inner_text()
            expected_cr = hex_contrast_ratio("#DC2626", "#FFFFFF")
            reported_cr = float(cr_text.split(":")[0])
            assert abs(reported_cr - expected_cr) <= 0.15, f"Live WCAG mismatch: {reported_cr} vs {expected_cr}"

            af.locator("#edWidth").fill("420")
            af.locator("#edFontSize").fill("40")
            txt_inp = af.locator("#edText")
            txt_inp.click()
            txt_inp.fill("Updated Live Title")
            page.wait_for_timeout(180)
            active_txt = af.evaluate("() => document.activeElement?.id || ''")
            assert active_txt == "edText", f"Focus lost during live text edit! activeElement={active_txt!r}"

            hero_now = sf.evaluate(
                """() => {
                  const el = document.getElementById('edit-hero');
                  const cs = getComputedStyle(el);
                  return { text: el.textContent, width: cs.width, fontSize: cs.fontSize };
                }"""
            )
            assert hero_now["text"] == "Updated Live Title", f"Live text mismatch: {hero_now}"
            assert hero_now["width"] == "420px", f"Live width mismatch: {hero_now}"
            assert hero_now["fontSize"] == "40px", f"Live fontSize mismatch: {hero_now}"

            # Attach Diff to Prompt must include Before -> After section
            attach_lbl = af.locator("#btnAttachCtx").inner_text()
            assert "Diff" in attach_lbl, f"Expected 'Attach Diff to Prompt', got {attach_lbl!r}"
            af.locator("#btnAttachCtx").click()
            page.wait_for_timeout(120)
            calls = page.evaluate("() => window.__HOST__.events.updateModelContext")
            md = calls[-1]["params"]["content"][0]["text"]
            assert "### Live Sidebar Edits (Before → After)" in md, f"Missing diff header in markdown: {md}"
            assert "#0F172A" in md and "#DC2626" in md, f"Missing color diff in markdown: {md}"
            assert "Initial Title" in md and "Updated Live Title" in md, f"Missing text diff in markdown: {md}"
            return f"live color={stage_color} (CR={cr_text} vs {expected_cr}:1), 420px/40px/text synced, 0 focus loss, Diff attached"

        auditor.run_check("Option 1: Live Card Edits, WCAG 2.1, 0 Focus Loss & Diff", "edit FG/W/FontSize/Text + Attach Diff", check_live_card_edits_and_diff)

        # 7b. Safe Outer HTML Live Editing (Partial Tag Guard -> Valid Swap -> Reset)
        def check_outer_html_and_reset() -> str:
            outer_ta = af.locator("#edOuterHtml")
            outer_ta.click()
            outer_ta.fill('<h1 id="edit-hero"')
            page.wait_for_timeout(360)
            status_pending = af.locator("#outerHtmlStatus").inner_text()
            still_alive = sf.evaluate("() => Boolean(document.getElementById('edit-hero'))")
            assert still_alive, "Partial broken Outer HTML destroyed stage element!"
            assert "Waiting" in status_pending or "Invalid" in status_pending, f"Unexpected pending status: {status_pending!r}"

            outer_ta.fill('<h1 id="edit-hero" data-edited="yes" style="color: #15803D; font-size: 36px;">Outer Swapped</h1>')
            page.wait_for_timeout(380)
            swapped = sf.evaluate(
                """() => {
                  const el = document.getElementById('edit-hero');
                  const cs = getComputedStyle(el);
                  return { text: el.textContent, attr: el.getAttribute('data-edited'), color: cs.color, fs: cs.fontSize };
                }"""
            )
            assert swapped["text"] == "Outer Swapped" and swapped["attr"] == "yes", f"Outer HTML swap failed: {swapped}"
            assert swapped["color"] == "rgb(21, 128, 61)" and swapped["fs"] == "36px", f"Outer HTML styles mismatch: {swapped}"

            # Reset restores original untouched element cleanly
            af.locator("#btnResetEdit").click()
            page.wait_for_timeout(200)
            reverted_text = sf.locator("#edit-hero").inner_text()
            reverted_attr = sf.evaluate("() => document.getElementById('edit-hero').getAttribute('data-edited')")
            reset_hidden = af.locator("#btnResetEdit").is_hidden()
            assert reverted_text == "Initial Title" and reverted_attr is None and reset_hidden, (
                f"Reset failed: text={reverted_text!r}, attr={reverted_attr!r}, resetHidden={reset_hidden}"
            )
            return f"partial tag guarded ('{status_pending}'), valid Outer HTML swapped & Reset restored '{reverted_text}'"

        auditor.run_check("Option 1: Safe Outer HTML Live Swap & Reset", "partial tag -> valid tag -> #btnResetEdit", check_outer_html_and_reset)

        # 7c. Opt-in Sync to File (Zero Reload Flicker) + Dynamic DOM Fail-Safe
        def check_sync_to_file_and_dynamic_guard() -> str:
            af.locator("#chkSyncFile").check()
            page.wait_for_timeout(200)

            af.locator("#edText").fill("Persisted From Sidebar")
            af.locator("#edFgHex").fill("#1D4ED8")

            deadline = time.monotonic() + 3.5
            chip = ""
            while time.monotonic() < deadline:
                chip = af.locator("#syncStatusChip").inner_text()
                if "Saved to file" in chip:
                    break
                page.wait_for_timeout(80)
            assert "Saved to file" in chip, f"Sync to File did not save: chip={chip!r}"

            disk_content = html_file.read_text(encoding="utf-8")
            assert "Persisted From Sidebar" in disk_content and "#1D4ED8" in disk_content, (
                f"Disk file missing synced edits: {disk_content}"
            )

            # Wait 450 ms and prove ZERO iframe self-reload flicker!
            page.wait_for_timeout(450)
            boot_count = sf.evaluate("() => window.__bootCount")
            assert boot_count == 1, f"Sync to File triggered self-reload flicker! __bootCount={boot_count}"

            # Select dynamically created #dyn-node while Sync to File is ON -> honest Dynamic DOM guard
            click_stage_element_real_mouse(page, af, sf, "#dyn-node")
            page.wait_for_timeout(250)
            dyn_chip = af.locator("#syncStatusChip").inner_text()
            assert "Dynamic DOM" in dyn_chip, f"Expected Dynamic DOM guard on #dyn-node, got {dyn_chip!r}"

            af.locator("#edText").fill("Preview Only Dynamic")
            page.wait_for_timeout(650)
            dyn_stage_text = sf.locator("#dyn-node").inner_text()
            disk_after_dyn = html_file.read_text(encoding="utf-8")
            assert dyn_stage_text == "Preview Only Dynamic", f"Live DOM did not update for dynamic node: {dyn_stage_text}"
            assert "Preview Only Dynamic" not in disk_after_dyn and "Persisted From Sidebar" in disk_after_dyn, (
                "Dynamic DOM edit corrupted disk file!"
            )
            assert len(console_errors) == 0 and len(page_errors) == 0, f"Errors: {console_errors} {page_errors}"
            return f"Sync saved to disk (__bootCount={boot_count}, 0 reload); #dyn-node -> '{dyn_chip}' (disk untouched, 0 errors)"

        auditor.run_check("Option 1: Opt-in Sync to File (0 Reload) & Dynamic DOM Guard", "toggle #chkSyncFile + static save + #dyn-node guard", check_sync_to_file_and_dynamic_guard)

        # 7d. Exact Multi-Line Fragment Boundary (EMPIRICAL / 4D clickable + 2 fragments on <mark>), Editable Inline-Formatted Text + Enter=<br> & Layers Dropdown
        def check_exact_boundary_multiline_and_layers() -> str:
            af.locator("#chkSyncFile").uncheck()
            page.wait_for_timeout(100)

            # Verify <mark> wraps across 2 client rects and clicking EMPIRICAL (via exact Range rect) selects #wrap-h2, NOT #wrap-mark!
            wrap_info = sf.evaluate(
                """() => {
                  const h2 = document.getElementById('wrap-h2');
                  const mk = document.getElementById('wrap-mark');
                  const mRects = Array.from(mk.getClientRects()).map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }));
                  const hRect = h2.getBoundingClientRect();
                  const rng = document.createRange();
                  rng.selectNodeContents(h2.firstChild);
                  const eRect = rng.getBoundingClientRect();
                  return {
                    hRect: { left: hRect.left, top: hRect.top, right: hRect.right, bottom: hRect.bottom },
                    empRect: { left: eRect.left, top: eRect.top, right: eRect.right, bottom: eRect.bottom },
                    mRects,
                  };
                }"""
            )
            assert len(wrap_info["mRects"]) >= 2, f"Expected wrapped <mark> >=2 client rects, got {wrap_info}"

            stage_box = af.locator("#stageIframe").bounding_box()
            st_now = read_app_state(af)
            assert stage_box is not None and st_now is not None
            sc_now = float(st_now["scale"])

            # Click directly on SPATIAL (fragment 0 of <mark>) -> selects #wrap-mark with fragmentCount >= 2
            m0 = wrap_info["mRects"][0]
            page.mouse.click(
                stage_box["x"] + ((m0["left"] + m0["right"]) * 0.5) * sc_now,
                stage_box["y"] + ((m0["top"] + m0["bottom"]) * 0.5) * sc_now,
            )
            page.wait_for_timeout(150)
            sel_mk = af.evaluate("() => window.__HLP_APP__.getState().selectedEl")
            assert sel_mk is not None and sel_mk["selector"] == "#wrap-mark" and sel_mk["fragmentCount"] >= 2, (
                f"Expected #wrap-mark with >=2 fragments, got {sel_mk}"
            )

            # Click directly on EMPIRICAL text node (cross-OS font-safe) -> MUST select #wrap-h2, NOT #wrap-mark!
            er = wrap_info["empRect"]
            emp_x = (er["left"] + er["right"]) * 0.5
            emp_y = (er["top"] + er["bottom"]) * 0.5
            page.mouse.click(stage_box["x"] + emp_x * sc_now, stage_box["y"] + emp_y * sc_now)
            page.wait_for_timeout(150)
            sel_emp = af.evaluate("() => window.__HLP_APP__.getState().selectedEl")
            assert sel_emp is not None and sel_emp["selector"] == "#wrap-h2", (
                f"Clicking EMPIRICAL failed to select #wrap-h2: got {sel_emp}"
            )

            # Open Layers dropdown and select child #wrap-mark directly from Layers hierarchy!
            af.locator("#btnLayersToggle").click()
            page.wait_for_timeout(120)
            assert af.locator("#layersMenu").is_visible(), "#layersMenu did not open"
            layer_mark_btn = af.locator("#layersMenu button.layer-row", has_text="#wrap-mark").first
            assert layer_mark_btn.is_visible(), "Child #wrap-mark missing from Layers dropdown"
            layer_mark_btn.click()
            page.wait_for_timeout(150)
            sel_from_layers = af.evaluate("() => window.__HLP_APP__.getState().selectedEl")
            assert sel_from_layers is not None and sel_from_layers["selector"] == "#wrap-mark", (
                f"Layers dropdown selection failed: {sel_from_layers}"
            )

            # Click #inline-lead (has <strong> & <code> children!) -> #edText MUST be enabled and Enter creates <br>!
            click_stage_element_real_mouse(page, af, sf, "#inline-lead")
            ed_text = af.locator("#edText")
            assert ed_text.is_enabled(), "#edText should be enabled on inline-formatted paragraph #inline-lead!"
            ed_text.click()
            ed_text.fill("Line Alpha")
            ed_text.press("Enter")
            ed_text.type("Line Beta")
            page.wait_for_timeout(180)
            lead_html = sf.evaluate("() => document.getElementById('inline-lead').innerHTML")
            assert "Line Alpha<br>Line Beta" in lead_html, f"Enter did not insert <br>: innerHTML={lead_html!r}"
            assert len(console_errors) == 0 and len(page_errors) == 0, f"Errors: {console_errors} {page_errors}"
            return f"<mark> frags={sel_mk['fragmentCount']}, EMPIRICAL->#wrap-h2, Layers->#wrap-mark, #inline-lead Enter->'{lead_html}'"

        auditor.run_check("Option 1: Exact Fragment Boundary, Layers Dropdown & Multiline Enter=<br>", "click SPATIAL/EMPIRICAL, Layers dropdown, #inline-lead Enter", check_exact_boundary_multiline_and_layers)
    finally:
        ctx.close()


# =============================================================================
# Suite 8: Hardening Regressions (Dark WCAG, Inline Overlays/660, Sync, Shadow, Keys)
# =============================================================================


def run_ui_hardening_regressions_suite(
    auditor: Auditor,
    browser: Any,
    mcp: McpStdioClient,
    harness: HarnessServer,
    fix_dir: Path,
) -> None:
    proj = fix_dir / "hardening_proj"
    proj.mkdir(parents=True, exist_ok=True)
    main_html = proj / "hardening.html"
    main_html.write_text(
        "<!DOCTYPE html>\n"
        '<html lang="en">\n'
        "<head>\n"
        '<meta charset="utf-8" />\n'
        "<title>UI Hardening Fixture</title>\n"
        "<style>\n"
        "body { margin: 0; padding: 24px; background: #FFFFFF; color: #0F172A; font-family: system-ui, sans-serif; }\n"
        ".card { padding: 12px 16px; margin: 10px 0; border: 1px solid #CBD5E1; background: #F8FAFC; }\n"
        "#sh-none { box-shadow: none; }\n"
        "#sh-oklch { box-shadow: 4px 6px 10px 1px oklch(0.6 0.2 250 / 0.5); }\n"
        "</style>\n"
        "</head>\n"
        "<body>\n"
        '<h1 id="h-hero">Initial Hardening Hero</h1>\n'
        '<p id="h-inline"><strong>Bold</strong> and <code>code</code> text.</p>\n'
        '<p class="noid-para">No ID Paragraph</p>\n'
        '<div id="sh-none" class="card">No Shadow Box</div>\n'
        '<div id="sh-oklch" class="card">OKLCH Shadow Box</div>\n'
        '<svg id="eff-svg" width="180" height="90" viewBox="0 0 180 90">'
        '<polygon id="svg-poly" points="90,8 170,45 90,82 10,45" fill="#FFB700" stroke="#121417" stroke-width="2"></polygon>'
        "</svg>\n"
        "<script>\n"
        "window.seekToFrame = function(frame, fps = 30) { window.__f = frame; }; // 10.0s total\n"
        "window.seekToFrame(0, 30);\n"
        'console.error("Dup err");\n'
        'console.error("Dup err");\n'
        "</script>\n"
        "</body>\n"
        "</html>\n",
        encoding="utf-8",
    )

    second_html = proj / "second_page.html"
    second_html.write_text(
        "<!DOCTYPE html><html><head><meta charset='utf-8'/><title>Second</title></head>"
        "<body><h1 id='s2'>Second Page</h1></body></html>\n",
        encoding="utf-8",
    )

    rename_html = proj / "rename_id.html"
    rename_html.write_text(
        "<!DOCTYPE html><html><head><meta charset='utf-8'/><title>Rename ID</title></head>\n"
        "<body>\n"
        "  <h1   id='old-hero'   class='hero'>\n    Spaced Heading\n  </h1>\n"
        "</body></html>\n",
        encoding="utf-8",
    )

    main_res = mcp.call_tool("iscv_preview_open", {"filePath": str(main_html), "rootDir": str(proj), "watchEnabled": True})
    main_pid = harness.register_payload(main_res)
    rename_res = mcp.call_tool("iscv_preview_open", {"filePath": str(rename_html), "rootDir": str(proj), "watchEnabled": True})
    rename_pid = harness.register_payload(rename_res)
    inline_660_res = mcp.call_tool(
        "iscv_preview_inline",
        {"filePath": str(main_html), "viewport": "fit", "height": 660, "liveReload": False},
    )
    inline_660_pid = harness.register_payload(inline_660_res)

    # 8a. Dark Mode WCAG >= 4.5:1 on .btn-primary, .seg-btn.active, .wcag-badge + ARIA & Error xN
    ctx = browser.new_context(viewport={"width": 1200, "height": 820})
    page = ctx.new_page()
    try:
        page.goto(f"{harness.origin}/host.html?mode=pane&caps=all&theme=dark&payloadId={main_pid}", wait_until="domcontentloaded")
        af, sf, st_h = wait_for_bridge_ready(page)
        assert st_h["viewport"] == "fit" and st_h["drawerOpen"] is True and st_h["inspect"] is True, (
            f"Hardening pane expected default fit + inspect sidebar open: {st_h}"
        )
        page.wait_for_timeout(100)

        def check_dark_wcag_and_aria() -> str:
            click_stage_element_real_mouse(page, af, sf, "#h-hero")

            ratios = af.evaluate(
                """() => {
                  const parseRgba = (s) => {
                    const m = /rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/i.exec(s || '');
                    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0,0,0,0];
                  };
                  const over = (fg, bg) => [fg[0]*fg[3]+bg[0]*(1-fg[3]), fg[1]*fg[3]+bg[1]*(1-fg[3]), fg[2]*fg[3]+bg[2]*(1-fg[3]), 1];
                  const effBg = (el) => {
                    const ch = [];
                    for (let c = el; c && c.nodeType === 1; c = c.parentElement) ch.push(c);
                    let bg = [11, 15, 25, 1];
                    for (let i = ch.length - 1; i >= 0; i--) {
                      const c = parseRgba(getComputedStyle(ch[i]).backgroundColor);
                      if (c[3] > 0) bg = over(c, bg);
                    }
                    return bg;
                  };
                  const lum = (rgb) => {
                    const f = (v) => { const u = v/255; return u <= 0.04045 ? u/12.92 : Math.pow((u+0.055)/1.055, 2.4); };
                    return 0.2126*f(rgb[0]) + 0.7152*f(rgb[1]) + 0.0722*f(rgb[2]);
                  };
                  const cr = (sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return null;
                    const bg = effBg(el);
                    const fg = over(parseRgba(getComputedStyle(el).color), bg);
                    const l1 = lum(fg), l2 = lum(bg);
                    return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
                  };
                  return {
                    btnPrimary: cr('#btnAttachCtx'),
                    segActive: cr('.seg-btn.active'),
                    wcagDrawer: cr('#wcagBadgeEl'),
                    tabRole: document.getElementById('tabBtnInspector')?.getAttribute('role'),
                    tabSel: document.getElementById('tabBtnInspector')?.getAttribute('aria-selected'),
                    reloadAria: document.getElementById('btnReload')?.getAttribute('aria-label'),
                  };
                }"""
            )
            assert ratios["btnPrimary"] is not None and ratios["btnPrimary"] >= 4.5, f"Dark .btn-primary CR < 4.5: {ratios}"
            assert ratios["segActive"] is not None and ratios["segActive"] >= 4.5, f"Dark .seg-btn.active CR < 4.5: {ratios}"
            assert ratios["wcagDrawer"] is not None and ratios["wcagDrawer"] >= 4.5, f"Dark .wcag-badge CR < 4.5: {ratios}"
            assert ratios["tabRole"] == "tab" and ratios["tabSel"] == "true", f"Missing tab ARIA: {ratios}"
            assert ratios["reloadAria"], f"Missing icon aria-label: {ratios}"

            # Verify dedup error x2 badge in Errors tab
            af.locator("#tabBtnErrors").click()
            page.wait_for_timeout(120)
            err_badge = af.locator(".error-count-badge").first.inner_text()
            assert "2" in err_badge, f"Expected x2 error count badge, got {err_badge!r}"
            af.locator("#tabBtnInspector").click()
            page.wait_for_timeout(100)
            return f"dark CR btnPrimary={ratios['btnPrimary']}:1, segActive={ratios['segActive']}:1, wcag={ratios['wcagDrawer']}:1, ARIA+errBadge={err_badge}"

        auditor.run_check("Hardening 8a: Dark Mode WCAG >= 4.5:1, ARIA & Error xN", "dark theme contrast + tab ARIA + dedup badge", check_dark_wcag_and_aria)

        # 8b. Data-Driven Active Effects (no hardcoded + Add Shadow, generic + Style, SVG Stroke, Outer HTML mount, oklch, inline warning & keys)
        def check_shadow_warning_and_keyboard() -> str:
            click_stage_element_real_mouse(page, af, sf, "#sh-none")
            assert af.locator("#btnAddShadow").count() == 0, "Hardcoded #btnAddShadow must NOT appear when element has no shadow"
            assert af.locator("#edBoxShadow").count() == 0, "#edBoxShadow should not be mounted when element has no shadow"
            assert af.locator("#btnAddStyle").is_visible(), "Generic #btnAddStyle (+ Style) button missing"

            # Generic + Style -> add filter: blur(4px), live-edit blur to 8px, then clear to None
            af.locator("#btnAddStyle").click()
            page.wait_for_timeout(80)
            af.locator("#inpAddStyleProp").fill("filter: blur(4px)")
            af.locator("#btnApplyAddStyle").click()
            page.wait_for_timeout(180)
            assert af.locator('[data-eff-card="filter"]').is_visible(), "Filter effect card did not mount after + Style"
            af.locator('[data-eff-card="filter"] [data-fn-num="0"]').fill("8")
            page.wait_for_timeout(150)
            f_val = sf.evaluate("() => getComputedStyle(document.getElementById('sh-none')).filter")
            assert "blur(8px)" in f_val, f"Live filter blur update failed: {f_val!r}"
            af.locator('[data-eff-card="filter"] [data-eff-off]').click()
            page.wait_for_timeout(180)
            assert af.locator('[data-eff-card="filter"]').count() == 0, "Filter card did not unmount after None"

            # Generic + Style -> add opacity: 0.65 -> slider card mounts & resets to 100%
            af.locator("#btnAddStyle").click()
            page.wait_for_timeout(80)
            af.locator("#inpAddStyleProp").fill("opacity")
            af.locator("#inpAddStyleVal").fill("0.65")
            af.locator("#btnApplyAddStyle").click()
            page.wait_for_timeout(180)
            assert af.locator('[data-eff-card="opacity"]').is_visible(), "Opacity card did not mount after + Style"
            af.locator('[data-eff-card="opacity"] [data-eff-off]').click()
            page.wait_for_timeout(180)
            assert af.locator('[data-eff-card="opacity"]').count() == 0, "Opacity card did not unmount after 100%"

            # Generic + Style -> add box-shadow -> mounts #edBoxShadow -> None unmounts cleanly with zero #btnAddShadow
            af.locator("#btnAddStyle").click()
            page.wait_for_timeout(80)
            af.locator("#inpAddStyleProp").fill("box-shadow")
            af.locator("#inpAddStyleVal").fill("0px 4px 12px 0px rgba(15, 23, 42, 0.2)")
            af.locator("#btnApplyAddStyle").click()
            page.wait_for_timeout(180)
            assert af.locator("#edBoxShadow").is_visible(), "#edBoxShadow did not mount after + Style box-shadow"
            af.locator("#btnClearShadow").click()
            page.wait_for_timeout(180)
            assert af.locator("#edBoxShadow").count() == 0 and af.locator("#btnAddShadow").count() == 0, "Event-driven None clear failed"

            # Add shadow via Outer HTML -> card mounts dynamically
            outer_ta = af.locator("#edOuterHtml")
            outer_ta.click()
            outer_ta.fill('<div id="sh-none" class="card" style="box-shadow: 5px 5px 0px #1D4ED8;">Added Shadow</div>')
            page.wait_for_timeout(420)
            assert af.locator("#edBoxShadow").is_visible(), "#edBoxShadow failed to mount dynamically after Outer HTML shadow"

            # Check SVG <polygon> shows Stroke card (NO Box Shadow!) and live-edits stroke color & width at 0 ms
            click_stage_element_real_mouse(page, af, sf, "#svg-poly")
            assert af.locator("#edBoxShadow").count() == 0 and af.locator("#btnAddShadow").count() == 0, "SVG polygon must not show Box Shadow"
            assert af.locator('[data-eff-card="stroke"]').is_visible(), "SVG polygon missing active Stroke effect card"
            af.locator('[data-eff-card="stroke"] [data-stroke-hex]').fill("#2563EB")
            af.locator('[data-eff-card="stroke"] [data-stroke-width]').fill("4")
            page.wait_for_timeout(180)
            svg_st = sf.evaluate(
                "() => { const cs = getComputedStyle(document.getElementById('svg-poly')); return { stroke: cs.stroke, sw: cs.strokeWidth }; }"
            )
            assert svg_st["stroke"] == "rgb(37, 99, 235)" and svg_st["sw"] == "4px", f"SVG stroke live edit failed: {svg_st}"

            # Check oklch Color4 shadow parsing (not fallback #0F172A / 100%)
            click_stage_element_real_mouse(page, af, sf, "#sh-oklch")
            ok_hex = af.locator("#edShadowHex").input_value()
            ok_alpha = int(af.locator("#edShadowAlpha").input_value())
            assert ok_hex != "#0F172A" and abs(ok_alpha - 50) <= 2, f"oklch shadow failed to parse: hex={ok_hex}, alpha={ok_alpha}"

            # Check hasInlineFormatting warning label
            click_stage_element_real_mouse(page, af, sf, "#h-inline")
            hint_txt = af.locator("#textHintStatus").inner_text()
            assert "inline" in hint_txt.lower(), f"Missing inline formatting warning: {hint_txt!r}"

            # Check keyboard Space on focused #btnInspect does NOT start motion playback
            af.evaluate("() => window.__HLP_APP__.seekFrame(40)")
            page.wait_for_timeout(80)
            af.locator("#btnInspect").focus()
            page.wait_for_timeout(50)
            page.keyboard.press("Space")
            page.wait_for_timeout(120)
            st_kb = read_app_state(af)
            assert st_kb is not None and st_kb["playing"] is False, f"Space on focused #btnInspect started playback! {st_kb}"
            assert st_kb["inspect"] is False and st_kb["drawerOpen"] is False, f"Space on focused #btnInspect failed to toggle inspect+sidebar! {st_kb}"
            # Re-enable inspect & verify clicking #btnInspect from Files tab switches back to Inspector tab
            af.locator("#btnInspect").click()
            page.wait_for_timeout(80)
            st_reopen = read_app_state(af)
            assert st_reopen is not None and st_reopen["inspect"] is True and st_reopen["drawerOpen"] is True, f"Failed to reopen inspect sidebar: {st_reopen}"

            # Check Alt+ArrowLeft does not hijack frame
            af.locator("#topbar").click()
            f_before = read_app_state(af)["frame"]
            page.keyboard.press("Alt+ArrowLeft")
            page.wait_for_timeout(80)
            f_after = read_app_state(af)["frame"]
            assert f_after == f_before, f"Alt+ArrowLeft hijacked frame: {f_before}->{f_after}"

            # Check Files auto-scan & incremental search caret + manual path preservation
            af.locator("#tabBtnFiles").click()
            page.wait_for_timeout(300)
            files_listed = af.evaluate("() => window.__HLP_APP__.getState().files.length")
            assert files_listed >= 3, f"Files drawer did not auto-scan workspace: count={files_listed}"
            af.locator("#inpManualPath").fill("keep/my/path.html")
            af.locator("#inpFileSearch").fill("hardening")
            af.evaluate("() => { const i = document.getElementById('inpFileSearch'); i.focus(); i.setSelectionRange(2, 2); }")
            page.keyboard.type("Z")
            page.wait_for_timeout(80)
            caret_check = af.evaluate("() => ({ sel: document.getElementById('inpFileSearch').selectionStart, manual: document.getElementById('inpManualPath').value })")
            assert caret_check["sel"] == 3 and caret_check["manual"] == "keep/my/path.html", f"Search rebuilt DOM: {caret_check}"
            # Clicking #btnInspect while on Files tab brings Inspector sidebar forward without turning off
            af.locator("#btnInspect").click()
            page.wait_for_timeout(100)
            st_back = read_app_state(af)
            assert st_back is not None and st_back["inspect"] is True and st_back["drawerOpen"] is True and st_back["drawerTab"] == "inspector", (
                f"#btnInspect from Files tab failed to return to inspector: {st_back}"
            )
            return f"Data-driven Effects (+Style filter/opacity/shadow, SVG stroke={svg_st['stroke']}@{svg_st['sw']}, oklch={ok_hex}@{ok_alpha}%), inlineWarn='{hint_txt}', SpaceOnBtn ok, FilesAutoScan={files_listed}"

        auditor.run_check("Hardening 8b: Universal Active Effects, SVG Stroke, +Style, Keys & Files", "effects engine + keyboard + files tab probes", check_shadow_warning_and_keyboard)

        # 8c. Sync to File: Outer->Style no-revert, debounce flush on switch, re-select diff & no-id Reset, file switch resets syncToFile
        def check_sync_to_file_hardening() -> str:
            click_stage_element_real_mouse(page, af, sf, "#h-hero")
            af.locator("#chkSyncFile").check()
            page.wait_for_timeout(200)

            # Edit 1 text -> Edit 2 Outer HTML -> Edit 3 style (must NOT revert to Edit 1 text!)
            af.locator("#edText").fill("Stale Text One")
            page.wait_for_timeout(650)
            af.locator("#edOuterHtml").fill('<h1 id="h-hero" data-step="2">Fresh Outer Two</h1>')
            page.wait_for_timeout(900)
            af.locator("#edFgHex").fill("#DC2626")
            page.wait_for_timeout(700)
            disk_after_style = main_html.read_text(encoding="utf-8")
            assert "Fresh Outer Two" in disk_after_style and "Stale Text One" not in disk_after_style and "#DC2626" in disk_after_style, (
                f"Outer->Style sync corrupted disk: {disk_after_style}"
            )

            # Rapid element switch within 80ms (< 450ms debounce) MUST flush edit to disk!
            af.locator("#edText").fill("Flushed Before Switch")
            page.wait_for_timeout(80)
            click_stage_element_real_mouse(page, af, sf, ".noid-para")
            page.wait_for_timeout(550)
            assert "Flushed Before Switch" in main_html.read_text(encoding="utf-8"), "Pending debounced edit dropped on element switch!"

            # Edit non-id .noid-para, wait for save, switch away, return -> Attach Diff non-empty & Reset reverts disk!
            af.locator("#edFgHex").fill("#1D4ED8")
            page.wait_for_timeout(650)
            assert "#1D4ED8" in main_html.read_text(encoding="utf-8"), "Non-id save failed"
            click_stage_element_real_mouse(page, af, sf, "#h-hero")
            click_stage_element_real_mouse(page, af, sf, ".noid-para")
            af.locator("#btnAttachCtx").click()
            page.wait_for_timeout(120)
            md_reselect = page.evaluate("() => window.__HOST__.events.updateModelContext.at(-1)?.params?.content?.[0]?.text || ''")
            assert "### Live Sidebar Edits (Before → After)" in md_reselect and "#1D4ED8" in md_reselect, (
                f"Re-selected dirty element emitted empty diff: {md_reselect}"
            )
            af.locator("#btnResetEdit").click()
            page.wait_for_timeout(650)
            assert "#1D4ED8" not in main_html.read_text(encoding="utf-8"), "Reset on re-selected non-id element failed to revert disk!"

            # Switching to a different file resets syncToFile -> False
            af.locator("#tabBtnFiles").click()
            page.wait_for_timeout(150)
            af.locator("#inpFileSearch").fill("")
            page.wait_for_timeout(100)
            af.locator(".picker-card", has_text="second_page.html").first.click()
            page.wait_for_timeout(450)
            st_sw = read_app_state(af)
            assert st_sw is not None and st_sw["liveEdit"]["syncToFile"] is False, (
                f"syncToFile stayed True across file switch: {st_sw}"
            )
            return "Outer->Style preserved, <80ms switch flushed, re-select Diff+Reset ok, file-switch reset syncToFile=False"

        auditor.run_check("Hardening 8c: Sync to File (Outer->Style, Flush, Re-Select, Switch)", "sequential edits + switch + reset", check_sync_to_file_hardening)
    finally:
        ctx.close()

    # 8d. Sync to File ID-rename on spaced single-quoted markup
    ctx_r = browser.new_context(viewport={"width": 1100, "height": 760})
    page_r = ctx_r.new_page()
    try:
        def check_id_rename_sync() -> str:
            page_r.goto(f"{harness.origin}/host.html?mode=pane&caps=all&payloadId={rename_pid}", wait_until="domcontentloaded")
            af_r, sf_r, _ = wait_for_bridge_ready(page_r)
            page_r.wait_for_timeout(100)
            click_stage_element_real_mouse(page_r, af_r, sf_r, "#old-hero")
            af_r.locator("#chkSyncFile").check()
            page_r.wait_for_timeout(180)
            af_r.locator("#edOuterHtml").fill('<h1 id="new-hero" class="hero">Renamed Heading</h1>')
            page_r.wait_for_timeout(900)
            chip_txt = af_r.locator("#syncStatusChip").inner_text()
            disk_r = rename_html.read_text(encoding="utf-8")
            assert "Saved to file" in chip_txt and 'id="new-hero"' in disk_r, f"ID rename sync failed: chip={chip_txt!r}, disk={disk_r!r}"
            return f"id rename saved ('{chip_txt}')"

        auditor.run_check("Hardening 8d: Sync to File ID-Rename Strategy 2 Lookup", "rename #old-hero -> #new-hero via Outer HTML", check_id_rename_sync)
    finally:
        ctx_r.close()

    # 8e. inline.html non-preview error/picker visibility & height=660 non-clipping #inlineInspectStrip
    ctx_i = browser.new_context(viewport={"width": 660, "height": 880})
    page_i = ctx_i.new_page()
    try:
        def check_inline_overlays_and_660_clip() -> str:
            page_i.goto(f"{harness.origin}/host.html?mode=inline&caps=all&width=640&maxHeight=800", wait_until="domcontentloaded")
            page_i.wait_for_timeout(300)
            af_i = get_app_frame(page_i)

            # Error overlay must NOT collapse to 0 px
            page_i.evaluate("() => window.__HOST__.sendToolResult({ isError: true, content: [{ type: 'text', text: 'Missing test file' }] })")
            page_i.wait_for_timeout(200)
            err_m = af_i.evaluate("() => ({ vpH: Math.round(document.getElementById('stageViewport').getBoundingClientRect().height), cardVisible: document.getElementById('overlayCard').getBoundingClientRect().height >= 80 })")
            assert err_m["vpH"] >= 150 and err_m["cardVisible"], f"Inline error overlay collapsed: {err_m}"

            # Picker overlay must NOT collapse to 0 px
            page_i.evaluate("() => window.__HOST__.sendToolResult({ structuredContent: { mode: 'picker', files: [{ name: 'a.html', relPath: 'a.html', filePath: 'a.html', kind: 'html' }] } })")
            page_i.wait_for_timeout(200)
            pick_vp_h = af_i.evaluate("() => Math.round(document.getElementById('stageViewport').getBoundingClientRect().height)")
            assert pick_vp_h >= 150, f"Inline picker overlay collapsed: vpH={pick_vp_h}"

            # height=660 + viewport=fit + motion scrubber + #inlineInspectStrip -> 0 overlap / 0 clip
            page_i.goto(f"{harness.origin}/host.html?mode=inline&caps=all&width=640&maxHeight=800&payloadId={inline_660_pid}", wait_until="domcontentloaded")
            af_6, sf_6, _ = wait_for_bridge_ready(page_i)
            af_6.evaluate("() => window.__HLP_APP__.setViewportPreset('fit', true)")
            page_i.wait_for_timeout(150)
            af_6.locator("#btnInspect").click()
            page_i.wait_for_timeout(100)
            click_stage_element_real_mouse(page_i, af_6, sf_6, "#h-hero")
            page_i.wait_for_timeout(200)
            clip_m = af_6.evaluate(
                """() => {
                  const r = document.getElementById('shellRoot').getBoundingClientRect();
                  const st = document.getElementById('inlineInspectStrip').getBoundingClientRect();
                  const sc = document.getElementById('scrubberBar').getBoundingClientRect();
                  const btn = document.getElementById('btnInlineAttach').getBoundingClientRect();
                  return {
                    rootH: Math.round(r.height),
                    stripBottom: Math.round(st.bottom),
                    scrubTop: Math.round(sc.top),
                    scrubBottom: Math.round(sc.bottom),
                    btnBottom: Math.round(btn.bottom),
                  };
                }"""
            )
            assert clip_m["rootH"] <= 780, f"inline 660 exceeded 780px: {clip_m}"
            assert clip_m["btnBottom"] <= clip_m["scrubTop"] + 1, f"#inlineInspectStrip overlapped by #scrubberBar: {clip_m}"
            assert clip_m["scrubBottom"] <= clip_m["rootH"] + 1, f"#scrubberBar clipped at bottom: {clip_m}"

            # Toggling Inspect OFF hides #inlineInspectStrip
            af_6.locator("#btnInspect").click()
            page_i.wait_for_timeout(120)
            assert af_6.locator("#inlineInspectStrip").is_hidden(), "#inlineInspectStrip stayed visible after toggleInspect(false)"
            return f"inline error vpH={err_m['vpH']}px, picker vpH={pick_vp_h}px, 660 fit rootH={clip_m['rootH']}px (0 clip/overlap), strip hides on Inspect OFF"

        auditor.run_check("Hardening 8e: Inline Error/Picker Visibility & 660px Non-Clipping", "inline error/picker + height=660 fit + inspect strip", check_inline_overlays_and_660_clip)
    finally:
        ctx_i.close()


if __name__ == "__main__":
    sys.exit(run_all_audits())
