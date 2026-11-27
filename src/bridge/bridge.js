(() => {
  "use strict";

  const CHANNEL = "hlp-bridge/v1";
  const MAX_EARLY_ERRORS = 20;
  const MAX_MSG_LEN = 400;
  const MAX_STACK_LEN = 600;
  const MAX_TEXT_LEN = 160;
  const MAX_HTML_LEN = 240;

  const docEl = document.documentElement;
  if (docEl && docEl.dataset && docEl.dataset.hlpBridgeLoaded === "1") {
    return;
  }
  if (docEl && docEl.dataset) {
    docEl.dataset.hlpBridgeLoaded = "1";
  }

  // ---------------------------------------------------------------------------
  // 1. Bootstrap & Nonce Isolation (synchronous in <head>)
  // ---------------------------------------------------------------------------
  const scriptEl =
    document.currentScript || document.querySelector('script[data-hlp-bridge="1"]');
  const NONCE = scriptEl ? scriptEl.getAttribute("data-hlp-nonce") || "" : "";
  const SID = scriptEl ? scriptEl.getAttribute("data-hlp-sid") || "" : "";
  const KIND =
    (scriptEl && scriptEl.getAttribute("data-hlp-kind") === "svg") ||
    (docEl && docEl.dataset && docEl.dataset.hlpKind === "svg")
      ? "svg"
      : "html";
  const INITIAL_LIVE_ATTR = scriptEl ? scriptEl.getAttribute("data-hlp-live") : null;

  let SSE_URL = scriptEl ? scriptEl.getAttribute("data-hlp-sse") || "" : "";
  if (!SSE_URL && scriptEl) {
    const rawSrc = scriptEl.getAttribute("src") || scriptEl.src || "";
    if (rawSrc && rawSrc.indexOf("/__preview/bridge.js") !== -1) {
      SSE_URL = rawSrc.replace(/\/__preview\/bridge\.js(?:[?#].*)?$/, "/__preview/events");
    }
  }

  // Immediately scrub nonce from DOM so user scripts cannot scrape it.
  if (scriptEl) {
    try {
      scriptEl.removeAttribute("data-hlp-nonce");
    } catch (_) {
      // Ignore immutable attribute edge cases.
    }
  }

  // ---------------------------------------------------------------------------
  // Private Closure State
  // ---------------------------------------------------------------------------
  let port = null;
  let readySent = false;
  let currentScale = 1;
  let inspectEnabled = false;
  let liveReloadEnabled = false;
  let ssePausedByServer = false;
  let eventSource = null;

  let motionDetected = false;
  let motionNotifiedAfterReady = false;
  let motionProbeTimers = [];
  let lastSeek = null;
  let pendingRestoreSeek = null;
  let seekGen = 0;
  let lastRestoreSeekAt = 0;

  // Inspector overlay & interaction state
  let styleEl = null;
  let overlayHost = null;
  let overlayShadow = null;
  let hoverBox = null;
  let selectedBox = null;
  let selectedEl = null;
  let lastHoverEl = null;
  let lastHitStack = null;
  let hoverRafId = 0;
  let scrollRafId = 0;
  let pageScrollTimer = 0;
  let pendingPointer = null;
  const activeLinkSwaps = new WeakMap();

  // Color canvas fallback (lazy 1x1)
  let colorCanvasCtx = null;

  // Early error buffer & dedup state
  const earlyErrors = [];
  const errorCounts = new Map();
  let inConsoleCapture = false;

  // ---------------------------------------------------------------------------
  // Utility Helpers
  // ---------------------------------------------------------------------------
  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function round1(n) {
    return Math.round((Number(n) || 0) * 10) / 10;
  }

  function normalizeScale(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 1;
    return clamp(n, 0.05, 8);
  }

  function truncate(str, maxLen) {
    if (typeof str !== "string") str = String(str ?? "");
    if (str.length <= maxLen) return str;
    return str.slice(0, Math.max(0, maxLen - 1)) + "\u2026";
  }

  function safeFormatArg(arg) {
    if (arg === null) return "null";
    if (arg === undefined) return "undefined";
    const t = typeof arg;
    if (t === "string") return arg;
    if (t === "number" || t === "boolean" || t === "bigint") return String(arg);
    if (t === "symbol") return String(arg);
    if (t === "function") return "[Function " + (arg.name || "anonymous") + "]";
    if (arg instanceof Error) {
      return arg.message ? arg.name + ": " + arg.message : String(arg);
    }
    if (typeof Element !== "undefined" && arg instanceof Element) {
      return "<" + arg.tagName.toLowerCase() + (arg.id ? "#" + arg.id : "") + ">";
    }
    try {
      const json = JSON.stringify(arg);
      if (typeof json === "string") return json;
    } catch (_) {
      // Fallback for circular structures.
    }
    try {
      return String(arg);
    } catch (_) {
      return "[Unserializable]";
    }
  }

  function post(type, payload) {
    if (!port) return;
    try {
      port.postMessage({ channel: CHANNEL, type, payload });
    } catch (_) {
      // Port may have been closed during navigation/unload.
    }
  }

  function cssEscape(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return String(value).replace(/([^\w-])/g, "\\$1");
  }

  function attrEscape(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  function getElementClasses(el) {
    if (!el) return [];
    if (el.classList && typeof el.classList.length === "number") {
      const out = [];
      for (let i = 0; i < el.classList.length; i++) {
        const c = el.classList[i];
        if (c) out.push(c);
      }
      return out;
    }
    const raw =
      typeof el.className === "string"
        ? el.className
        : el.className && typeof el.className.baseVal === "string"
          ? el.className.baseVal
          : "";
    return raw ? raw.trim().split(/\s+/).filter(Boolean) : [];
  }

  function isBridgeNode(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute && el.hasAttribute("data-hlp-bridge")) return true;
    if (typeof el.closest === "function" && el.closest("[data-hlp-bridge]")) return true;
    return false;
  }

  // ---------------------------------------------------------------------------
  // 2. Early Runtime Error Capture (installed immediately in <head>)
  // ---------------------------------------------------------------------------
  function recordError(entry) {
    const kind = String(entry.kind || "error");
    const message = truncate(String(entry.message || "Unknown error"), MAX_MSG_LEN);
    const source = truncate(String(entry.source || ""), 260);
    const line = Number.isFinite(entry.line) ? entry.line : null;
    const column = Number.isFinite(entry.column) ? entry.column : null;
    const stack = truncate(String(entry.stack || ""), MAX_STACK_LEN);

    const key = kind + "|" + message + "|" + source + "|" + line + "|" + column;
    const nextCount = (errorCounts.get(key) || 0) + 1;
    errorCounts.set(key, nextCount);

    if (!readySent) {
      for (let i = 0; i < earlyErrors.length; i++) {
        const existing = earlyErrors[i];
        if (
          existing.kind === kind &&
          existing.message === message &&
          existing.source === source &&
          existing.line === line &&
          existing.column === column
        ) {
          existing.count = nextCount;
          return;
        }
      }
      if (earlyErrors.length < MAX_EARLY_ERRORS) {
        earlyErrors.push({
          kind,
          message,
          source,
          line,
          column,
          stack,
          count: nextCount,
        });
      }
      return;
    }

    post("bridge:console-error", {
      kind,
      message,
      source,
      line,
      column,
      stack,
      count: nextCount,
    });
  }

  window.addEventListener(
    "error",
    (ev) => {
      if (!ev) return;
      const target = ev.target;
      // Resource load failure (e.g. broken <img>, <script>, <link>, <audio>, <video>)
      if (target && target !== window && target.nodeType === 1) {
        if (isBridgeNode(target)) return;
        const tag = target.tagName ? target.tagName.toLowerCase() : "resource";
        const rawHref =
          typeof target.href === "string"
            ? target.href
            : target.href && typeof target.href.baseVal === "string"
              ? target.href.baseVal
              : "";
        const url =
          (typeof target.currentSrc === "string" && target.currentSrc) ||
          (typeof target.src === "string" && target.src) ||
          rawHref ||
          (target.getAttribute &&
            (target.getAttribute("src") ||
              target.getAttribute("href") ||
              target.getAttribute("xlink:href"))) ||
          "";
        recordError({
          kind: "resource",
          message: "Failed to load <" + tag + ">" + (url ? ": " + url : ""),
          source: url,
          line: null,
          column: null,
          stack: "",
        });
        return;
      }

      // JS runtime ErrorEvent
      const errObj = ev.error;
      recordError({
        kind: "error",
        message: ev.message || (errObj && errObj.message) || "Script error",
        source: ev.filename || "",
        line: typeof ev.lineno === "number" && ev.lineno > 0 ? ev.lineno : null,
        column: typeof ev.colno === "number" && ev.colno > 0 ? ev.colno : null,
        stack: errObj && errObj.stack ? String(errObj.stack) : "",
      });
    },
    true
  );

  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev ? ev.reason : undefined;
    const isErr = reason instanceof Error;
    recordError({
      kind: "unhandledrejection",
      message: isErr
        ? reason.message || reason.name || "Unhandled promise rejection"
        : safeFormatArg(reason),
      source: "",
      line: null,
      column: null,
      stack: isErr && reason.stack ? String(reason.stack) : "",
    });
  });

  if (typeof console !== "undefined" && typeof console.error === "function") {
    const origConsoleError = console.error;
    console.error = function hlpWrappedConsoleError() {
      const args = arguments;
      if (!inConsoleCapture) {
        inConsoleCapture = true;
        try {
          const parts = [];
          let stack = "";
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (!stack && a instanceof Error && a.stack) {
              stack = String(a.stack);
            }
            parts.push(safeFormatArg(a));
          }
          recordError({
            kind: "console.error",
            message: parts.join(" ") || "console.error()",
            source: "",
            line: null,
            column: null,
            stack,
          });
        } catch (_) {
          // Never break user console.error calls.
        } finally {
          inConsoleCapture = false;
        }
      }
      return origConsoleError.apply(console, args);
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Stage Dimension & Fixed-Canvas Detection (D-02)
  // ---------------------------------------------------------------------------
  function hasExplicitFixedPxRule(el) {
    if (!el) return null;
    const pxRe = /^\s*(\d+(?:\.\d+)?)px\s*$/i;
    let w = null;
    let h = null;

    if (el.style) {
      const sw = pxRe.exec(el.style.width || "");
      const sh = pxRe.exec(el.style.height || "");
      if (sw) w = parseFloat(sw[1]);
      if (sh) h = parseFloat(sh[1]);
      if (w !== null && h !== null) return { width: w, height: h };
    }

    try {
      const sheets = document.styleSheets;
      if (sheets) {
        for (let i = 0; i < sheets.length; i++) {
          let rules;
          try {
            rules = sheets[i].cssRules;
          } catch (_) {
            continue;
          }
          if (!rules) continue;
          for (let j = 0; j < rules.length; j++) {
            const rule = rules[j];
            if (!rule || rule.type !== 1 || !rule.selectorText || !rule.style) continue;
            let matched = false;
            try {
              matched = el.matches(rule.selectorText);
            } catch (_) {
              matched = false;
            }
            if (!matched) continue;
            const rw = pxRe.exec(rule.style.width || "");
            const rh = pxRe.exec(rule.style.height || "");
            if (rw) w = parseFloat(rw[1]);
            if (rh) h = parseFloat(rh[1]);
          }
        }
      }
    } catch (_) {
      // Ignore stylesheet inspection failures.
    }

    if (w !== null && h !== null) return { width: w, height: h };
    return null;
  }

  function isOverflowHidden(cs) {
    if (!cs) return false;
    return (
      cs.overflow === "hidden" ||
      cs.overflow === "clip" ||
      ((cs.overflowX === "hidden" || cs.overflowX === "clip") &&
        (cs.overflowY === "hidden" || cs.overflowY === "clip"))
    );
  }

  function isVerticalAspectHint() {
    try {
      const params = new URLSearchParams(window.location.search);
      const asp = params.get("aspect") || params.get("mode") || "";
      if (/^9[:x]16$/i.test(asp)) return true;
    } catch (_) {
      // Ignore URL parse errors.
    }
    const bodyClasses = getElementClasses(document.body);
    for (let i = 0; i < bodyClasses.length; i++) {
      if (/9x16|vertical/i.test(bodyClasses[i])) return true;
    }
    return false;
  }

  function parseSvgDimensions(svg) {
    if (!svg) return null;
    try {
      if (svg.viewBox && svg.viewBox.baseVal) {
        const vb = svg.viewBox.baseVal;
        if (vb.width > 0 && vb.height > 0) {
          return { width: Math.round(vb.width), height: Math.round(vb.height) };
        }
      }
    } catch (_) {
      // Fallback to attribute parsing.
    }
    const rawVb = svg.getAttribute && svg.getAttribute("viewBox");
    if (rawVb) {
      const parts = rawVb
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        return { width: Math.round(parts[2]), height: Math.round(parts[3]) };
      }
    }
    const wAttr = svg.getAttribute && svg.getAttribute("width");
    const hAttr = svg.getAttribute && svg.getAttribute("height");
    if (wAttr && hAttr && wAttr.indexOf("%") === -1 && hAttr.indexOf("%") === -1) {
      const nw = parseFloat(wAttr);
      const nh = parseFloat(hAttr);
      if (nw > 0 && nh > 0) {
        return { width: Math.round(nw), height: Math.round(nh) };
      }
    }
    try {
      const rect = svg.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      }
    } catch (_) {
      // Ignore layout errors.
    }
    return null;
  }

  function detectStageMetrics(hasSeek) {
    if (KIND === "svg") {
      const svg =
        document.querySelector("svg:not([data-hlp-bridge])") ||
        document.querySelector("svg");
      const dims = parseSvgDimensions(svg);
      const naturalWidth = dims ? dims.width : Math.round(window.innerWidth || 0);
      const naturalHeight = dims ? dims.height : Math.round(window.innerHeight || 0);
      return {
        naturalWidth,
        naturalHeight,
        fixedStageSize: null,
      };
    }

    const candidates = [
      document.getElementById("stage"),
      document.querySelector(".stage"),
      document.body,
      document.documentElement,
    ].filter(Boolean);

    let fixedStageSize = null;

    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (el === document.documentElement) continue;
      let cs;
      try {
        cs = window.getComputedStyle(el);
      } catch (_) {
        continue;
      }
      if (!isOverflowHidden(cs)) continue;

      const explicitPx = hasExplicitFixedPxRule(el);
      const compW = parseFloat(cs.width);
      const compH = parseFloat(cs.height);

      if (explicitPx) {
        const w =
          Number.isFinite(compW) && compW > 0 ? compW : explicitPx.width;
        const h =
          Number.isFinite(compH) && compH > 0 ? compH : explicitPx.height;
        if (w >= 900 && h >= 500) {
          fixedStageSize = {
            width: Math.round(w),
            height: Math.round(h),
          };
          break;
        }
      }

      if (
        Number.isFinite(compW) &&
        Number.isFinite(compH) &&
        compW >= 900 &&
        compH >= 500 &&
        (compW > window.innerWidth + 1 || compH > window.innerHeight + 1)
      ) {
        fixedStageSize = {
          width: Math.round(compW),
          height: Math.round(compH),
        };
        break;
      }
    }

    if (!fixedStageSize && hasSeek) {
      let metaW = null;
      let metaH = null;
      try {
        const sm = window.__STAGE_META__;
        if (sm && typeof sm === "object") {
          metaW = positiveNum(sm.width);
          metaH = positiveNum(sm.height);
        }
      } catch (_) {
        // Ignore getter errors.
      }
      if (metaW && metaH && metaW >= 900 && metaH >= 500) {
        fixedStageSize = { width: Math.round(metaW), height: Math.round(metaH) };
      }
    }

    const root = document.documentElement;
    const body = document.body;
    const naturalWidth = fixedStageSize
      ? fixedStageSize.width
      : Math.max(
          (root && root.scrollWidth) || 0,
          (body && body.scrollWidth) || 0,
          window.innerWidth || 0
        );
    const naturalHeight = fixedStageSize
      ? fixedStageSize.height
      : Math.max(
          (root && root.scrollHeight) || 0,
          (body && body.scrollHeight) || 0,
          window.innerHeight || 0
        );

    return {
      naturalWidth: Math.round(naturalWidth),
      naturalHeight: Math.round(naturalHeight),
      fixedStageSize,
    };
  }

  // ---------------------------------------------------------------------------
  // 5. Motion Stage Detection, Metadata Extraction, Seeking & Restore (D-08)
  // ---------------------------------------------------------------------------
  function positiveNum(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function readMetaTag(name) {
    const el = document.querySelector('meta[name="' + name + '"]');
    return el ? el.getAttribute("content") : null;
  }

  function extractRuntimeMeta() {
    const meta = {};

    function assignIfMissing(key, val) {
      if (meta[key] === undefined && val !== null && val !== undefined) {
        meta[key] = val;
      }
    }

    // Tier 1a: window.__STAGE_META__
    try {
      const sm = window.__STAGE_META__;
      if (sm && typeof sm === "object") {
        assignIfMissing("fps", positiveNum(sm.fps));
        assignIfMissing("durationSec", positiveNum(sm.durationSec ?? sm.duration));
        assignIfMissing("totalFrames", positiveNum(sm.totalFrames ?? sm.frames));
        if (typeof sm.aspect === "string" && sm.aspect) meta.aspect = sm.aspect;
        if (positiveNum(sm.width) && positiveNum(sm.height)) {
          meta.width = Math.round(Number(sm.width));
          meta.height = Math.round(Number(sm.height));
        }
      }
    } catch (_) {
      // Ignore getter errors.
    }

    // Tier 1b: Window globals
    try {
      assignIfMissing("fps", positiveNum(window.STAGE_FPS));
      assignIfMissing("fps", positiveNum(window.FPS));
      assignIfMissing("totalFrames", positiveNum(window.TOTAL_FRAMES));
      assignIfMissing("durationSec", positiveNum(window.STAGE_DURATION_SEC));
      assignIfMissing("durationSec", positiveNum(window.DURATION_SEC));
    } catch (_) {
      // Ignore restricted window globals.
    }

    // Tier 1c: <meta name="stage-*">
    assignIfMissing("fps", positiveNum(readMetaTag("stage-fps")));
    assignIfMissing("durationSec", positiveNum(readMetaTag("stage-duration")));
    assignIfMissing("totalFrames", positiveNum(readMetaTag("stage-frames")));

    // Tier 1d: data-* attributes on html / body / #stage / .stage
    const attrNodes = [
      document.documentElement,
      document.body,
      document.getElementById("stage"),
      document.querySelector(".stage"),
    ].filter(Boolean);

    for (let i = 0; i < attrNodes.length; i++) {
      const node = attrNodes[i];
      if (!node.getAttribute) continue;
      assignIfMissing("fps", positiveNum(node.getAttribute("data-fps")));
      assignIfMissing(
        "durationSec",
        positiveNum(node.getAttribute("data-duration") || node.getAttribute("data-duration-sec"))
      );
      assignIfMissing(
        "totalFrames",
        positiveNum(node.getAttribute("data-total-frames") || node.getAttribute("data-frames"))
      );
    }

    // Tier 1e: Inspect window.seekToFrame.toString() (never mutates window.seekToFrame)
    if (typeof window.seekToFrame === "function") {
      try {
        const fnSrc = Function.prototype.toString.call(window.seekToFrame);
        if (typeof fnSrc === "string" && fnSrc.length > 0) {
          // Default parameter: function(frame, fps = 30) or (frame, rate = 60) =>
          const defaultParam =
            /\(\s*[^,)]+,\s*\w+\s*=\s*(?!=)(\d+(?:\.\d+)?)\s*\)/i.exec(fnSrc) ||
            /\bfps\s*=\s*fps\s*(?:\|\||\?\?)\s*(\d+(?:\.\d+)?)/i.exec(fnSrc) ||
            /\bfps\s*=\s*(?!=)(\d+(?:\.\d+)?)\b/i.exec(fnSrc);
          if (defaultParam) {
            assignIfMissing("fps", positiveNum(defaultParam[1]));
          }

          // clamp(frameIndex, 0, 1440)
          const clampMatch = /clamp\s*\(\s*\w+\s*,\s*0\s*,\s*(\d+)\s*\)/i.exec(fnSrc);
          if (clampMatch) {
            assignIfMissing("totalFrames", positiveNum(clampMatch[1]));
          }

          // Comment like "(22.8s total)" or "24.0s total"
          const totalComment = /(\d+(?:\.\d+)?)\s*s\s+total/i.exec(fnSrc);
          if (totalComment) {
            assignIfMissing("durationSec", positiveNum(totalComment[1]));
          }

          // Fallback max sceneAlpha/prog end timestamp inside seekToFrame body (all up to 4 numeric args)
          if (meta.durationSec === undefined && meta.totalFrames === undefined) {
            let maxT = 0;
            const timeRe =
              /\b(?:sceneAlpha|prog)\s*\(\s*[^,)]+,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?(?:\s*,\s*(\d+(?:\.\d+)?))?/g;
            let m;
            while ((m = timeRe.exec(fnSrc)) !== null) {
              for (let gi = 1; gi <= 4; gi++) {
                if (m[gi] === undefined) continue;
                const tVal = Number(m[gi]);
                if (Number.isFinite(tVal) && tVal > maxT && tVal <= 600) {
                  maxT = tVal;
                }
              }
            }
            if (maxT > 0) {
              assignIfMissing("durationSec", Number(maxT.toFixed(3)));
            }
          }
        }
      } catch (_) {
        // Native/bound function or restricted toString.
      }
    }

    // Cross-derive missing durationSec or totalFrames when fps is known
    if (meta.fps && meta.totalFrames && meta.durationSec === undefined) {
      meta.durationSec = Number((meta.totalFrames / meta.fps).toFixed(3));
    } else if (meta.fps && meta.durationSec && meta.totalFrames === undefined) {
      meta.totalFrames = Math.round(meta.durationSec * meta.fps);
    }

    if (!meta.aspect && isVerticalAspectHint()) {
      meta.aspect = "9x16";
    }

    return meta;
  }

  function clearMotionProbeTimers() {
    for (let i = 0; i < motionProbeTimers.length; i++) {
      clearTimeout(motionProbeTimers[i]);
    }
    motionProbeTimers = [];
  }

  function probeMotion(forceNotify) {
    const found = typeof window.seekToFrame === "function";
    if (!found) return false;

    motionDetected = true;
    clearMotionProbeTimers();

    const runtimeMeta = extractRuntimeMeta();
    const metrics = detectStageMetrics(true);

    if ((readySent && !motionNotifiedAfterReady) || forceNotify) {
      motionNotifiedAfterReady = true;
      post("bridge:motion-detected", {
        hasSeekToFrame: true,
        runtimeMeta,
        fixedStageSize: metrics.fixedStageSize,
        naturalWidth: metrics.naturalWidth,
        naturalHeight: metrics.naturalHeight,
      });
    }

    if (pendingRestoreSeek && pendingRestoreSeek.gen === seekGen) {
      const pending = pendingRestoreSeek;
      pendingRestoreSeek = null;
      lastRestoreSeekAt = Date.now();
      seekMotion(pending.frame, pending.fps);
    }
    return true;
  }

  function scheduleMotionProbes() {
    clearMotionProbeTimers();
    if (typeof window.seekToFrame === "function") {
      motionDetected = true;
      return;
    }
    const delays = [250, 1000, 2500];
    for (let i = 0; i < delays.length; i++) {
      motionProbeTimers.push(
        setTimeout(() => {
          if (!motionDetected) probeMotion(false);
        }, delays[i])
      );
    }
  }

  window.addEventListener("load", () => {
    if (!motionDetected) {
      probeMotion(false);
    }
  });

  function seekMotion(rawFrame, rawFps, extraFields) {
    const frame = Number.isFinite(Number(rawFrame)) ? Number(rawFrame) : 0;
    const inferredFps =
      (lastSeek && lastSeek.fps) || extractRuntimeMeta().fps || 30;
    const fps =
      Number.isFinite(Number(rawFps)) && Number(rawFps) > 0
        ? Number(rawFps)
        : inferredFps;
    const timeSec = frame / fps;

    if (typeof window.seekToFrame !== "function") {
      post("bridge:motion-state", {
        frame,
        fps,
        timeSec,
        ok: false,
        error: "window.seekToFrame is not defined",
      });
      return false;
    }

    try {
      window.seekToFrame(frame, fps);
      lastSeek = { frame, fps };
      refreshSelectedHighlight();
      post(
        "bridge:motion-state",
        Object.assign({ frame, fps, timeSec, ok: true }, extraFields || null)
      );
      return true;
    } catch (err) {
      post("bridge:motion-state", {
        frame,
        fps,
        timeSec,
        ok: false,
        error: truncate(err && err.message ? err.message : String(err), 300),
      });
      return false;
    }
  }

  function handleRestoreState(payload) {
    if (!payload || typeof payload !== "object") return;

    if (typeof payload.scrollX === "number" || typeof payload.scrollY === "number") {
      try {
        window.scrollTo(
          Number.isFinite(payload.scrollX) ? payload.scrollX : 0,
          Number.isFinite(payload.scrollY) ? payload.scrollY : 0
        );
      } catch (_) {
        // Ignore scroll failures.
      }
    }

    if (typeof payload.inspect === "boolean") {
      setInspectEnabled(payload.inspect);
    }

    if (KIND === "svg" && typeof payload.svgBackdrop === "string") {
      setSvgBackdrop(payload.svgBackdrop);
    }

    if (typeof payload.frame === "number" && Number.isFinite(payload.frame)) {
      const targetFrame = payload.frame;
      const targetFps =
        typeof payload.fps === "number" && payload.fps > 0
          ? payload.fps
          : extractRuntimeMeta().fps || 30;
      const myGen = ++seekGen;

      if (typeof window.seekToFrame === "function") {
        pendingRestoreSeek = null;
        lastRestoreSeekAt = Date.now();
        seekMotion(targetFrame, targetFps);
      } else {
        // Defer for late-loading defer/module stages until DOMContentLoaded or motion probe finds seekToFrame
        pendingRestoreSeek = { frame: targetFrame, fps: targetFps, gen: myGen };
        onDomReadyMicrotask(() => {
          if (myGen === seekGen && typeof window.seekToFrame === "function") {
            pendingRestoreSeek = null;
            probeMotion(false);
            lastRestoreSeekAt = Date.now();
            seekMotion(targetFrame, targetFps);
          }
        });
      }

      // Re-invoke seekToFrame once after document.fonts.ready so font-metric SVG layouts align with 0px drift.
      if (
        document.fonts &&
        document.fonts.ready &&
        typeof document.fonts.ready.then === "function"
      ) {
        document.fonts.ready.then(() => {
          if (myGen !== seekGen) return;
          if (typeof window.seekToFrame !== "function") return;
          seekMotion(targetFrame, targetFps, { fontReady: true });
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 6. DOM Inspector: .scene Pierce, ShadowRoot Scaled Overlay & WCAG 2.1
  // ---------------------------------------------------------------------------
  function ensureInspectorStyle() {
    if (styleEl && styleEl.isConnected) return;
    styleEl = document.createElement("style");
    styleEl.setAttribute("data-hlp-bridge", "1");
    styleEl.textContent = [
      "html[data-hlp-inspect] * { pointer-events: auto !important; cursor: crosshair !important; }",
      "html[data-hlp-inspect] svg * { pointer-events: visiblePainted !important; }",
      "html[data-hlp-inspect] svg foreignObject, html[data-hlp-inspect] svg foreignObject * { pointer-events: auto !important; }",
      "html[data-hlp-inspect] [data-hlp-bridge], html[data-hlp-inspect] [data-hlp-bridge] * { pointer-events: none !important; }",
    ].join("\n");
    const target = document.head || document.documentElement;
    if (target) target.appendChild(styleEl);
  }

  function computeBorderWidthNum() {
    return Math.max(2, Math.round((2 / Math.max(0.05, currentScale)) * 10) / 10);
  }

  function computeBorderWidthCss() {
    return computeBorderWidthNum() + "px";
  }

  function updateOverlayBorderWidths() {
    if (!overlayHost || !overlayShadow) return;
    overlayHost.style.setProperty("--hlp-bw", computeBorderWidthCss());
    if (inspectEnabled && selectedEl && selectedEl.isConnected) {
      positionBox(selectedBox, selectedEl);
    }
    if (inspectEnabled && lastHoverEl && lastHoverEl.isConnected) {
      positionBox(hoverBox, lastHoverEl);
    }
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  const SVG_SHAPE_ATTRS = {
    path: ["d"],
    polygon: ["points"],
    polyline: ["points"],
    circle: ["cx", "cy", "r"],
    ellipse: ["cx", "cy", "rx", "ry"],
    rect: ["x", "y", "width", "height", "rx", "ry"],
    line: ["x1", "y1", "x2", "y2"],
  };

  function ensureOverlayHost() {
    if (overlayHost && overlayHost.isConnected && overlayShadow) return;
    const root = document.documentElement;
    if (!root) return;

    overlayHost = document.createElement("div");
    overlayHost.setAttribute("data-hlp-bridge", "1");
    overlayHost.style.setProperty("position", "fixed", "important");
    overlayHost.style.setProperty("inset", "0", "important");
    overlayHost.style.setProperty("width", "0", "important");
    overlayHost.style.setProperty("height", "0", "important");
    overlayHost.style.setProperty("overflow", "visible", "important");
    overlayHost.style.setProperty("pointer-events", "none", "important");
    overlayHost.style.setProperty("z-index", "2147483647", "important");
    overlayHost.style.setProperty("margin", "0", "important");
    overlayHost.style.setProperty("padding", "0", "important");
    overlayHost.style.setProperty("--hlp-bw", computeBorderWidthCss());
    root.appendChild(overlayHost);

    overlayShadow = overlayHost.attachShadow({ mode: "closed" });
    const shadowStyle = document.createElement("style");
    shadowStyle.textContent = [
      ".hlp-layer {",
      "  position: fixed;",
      "  inset: 0;",
      "  width: 0;",
      "  height: 0;",
      "  overflow: visible;",
      "  pointer-events: none;",
      "  z-index: 2147483647;",
      "  display: none;",
      "}",
      ".hlp-frag {",
      "  position: fixed;",
      "  pointer-events: none;",
      "  box-sizing: border-box;",
      "  margin: 0;",
      "  padding: 0;",
      "  border-style: solid;",
      "  border-width: var(--hlp-bw, 2px);",
      "}",
      ".hlp-hover .hlp-frag {",
      "  border-color: #D97706;",
      "  background: rgba(217, 119, 6, 0.11);",
      "}",
      ".hlp-select .hlp-frag {",
      "  border-color: #1D4ED8;",
      "  background: rgba(29, 78, 216, 0.08);",
      "}",
      ".hlp-svg-ov {",
      "  position: fixed;",
      "  left: 0;",
      "  top: 0;",
      "  width: 100vw;",
      "  height: 100vh;",
      "  overflow: visible;",
      "  pointer-events: none;",
      "}",
    ].join("\n");

    hoverBox = document.createElement("div");
    hoverBox.className = "hlp-layer hlp-hover";

    selectedBox = document.createElement("div");
    selectedBox.className = "hlp-layer hlp-select";

    overlayShadow.appendChild(shadowStyle);
    overlayShadow.appendChild(hoverBox);
    overlayShadow.appendChild(selectedBox);
  }

  function getExactElementRects(el) {
    const out = [];
    if (!el || !el.isConnected) return out;
    try {
      if (typeof el.getClientRects === "function") {
        const list = el.getClientRects();
        for (let i = 0; i < list.length; i++) {
          const r = list[i];
          if (r && (r.width > 0.5 || r.height > 0.5)) {
            out.push(r);
          }
        }
      }
    } catch (_) {
      // fall through
    }
    if (out.length === 0) {
      try {
        const b = el.getBoundingClientRect();
        if (b && (b.width > 0 || b.height > 0)) out.push(b);
      } catch (_) {
        // ignore
      }
    }
    return out;
  }

  function resolveSvgShapeAttr(el, attr, cs) {
    const raw = el.getAttribute(attr);
    if (attr === "d") {
      if (raw !== null && raw.trim() !== "") return raw;
      if (cs && typeof cs.d === "string") {
        const pm = /^path\(\s*(?:"([^"]*)"|'([^']*)')\s*\)$/i.exec(cs.d.trim());
        if (pm) return pm[1] ?? pm[2] ?? null;
      }
      return null;
    }
    if (attr === "points") {
      return raw !== null && raw.trim() !== "" ? raw : null;
    }
    // SVGAnimatedLength attributes (x, y, width, height, rx, ry, cx, cy, r, x1, y1, x2, y2)
    if (raw !== null) {
      if (/[%a-z]/i.test(raw)) {
        try {
          const anim = el[attr];
          if (anim && anim.baseVal && Number.isFinite(anim.baseVal.value)) {
            return String(anim.baseVal.value);
          }
        } catch (_) {
          // fall through to raw attr
        }
      }
      return raw;
    }
    // CSS Geometry Properties fallback (e.g. <circle style="r: 15px">)
    if (cs && typeof cs[attr] === "string") {
      const cv = cs[attr].trim();
      const pxM = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)px$/i.exec(cv);
      if (pxM) return pxM[1];
    }
    return null;
  }

  function hasRenderableSvgShapeGeom(tag, shape) {
    if (tag === "path") return Boolean(shape.getAttribute("d"));
    if (tag === "polygon" || tag === "polyline") return Boolean(shape.getAttribute("points"));
    if (tag === "circle") return parseFloat(shape.getAttribute("r")) > 0;
    if (tag === "ellipse") {
      return parseFloat(shape.getAttribute("rx")) > 0 && parseFloat(shape.getAttribute("ry")) > 0;
    }
    if (tag === "rect") {
      return parseFloat(shape.getAttribute("width")) > 0 && parseFloat(shape.getAttribute("height")) > 0;
    }
    if (tag === "line") {
      const x1 = parseFloat(shape.getAttribute("x1")) || 0;
      const y1 = parseFloat(shape.getAttribute("y1")) || 0;
      const x2 = parseFloat(shape.getAttribute("x2")) || 0;
      const y2 = parseFloat(shape.getAttribute("y2")) || 0;
      return x1 !== x2 || y1 !== y2;
    }
    return true;
  }

  function renderExactSvgBoundary(layer, el, isSelect) {
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    const attrs = SVG_SHAPE_ATTRS[tag];
    if (!attrs || typeof el.getScreenCTM !== "function") return false;
    let ctm;
    try {
      ctm = el.getScreenCTM();
    } catch (_) {
      return false;
    }
    if (!ctm) return false;

    let cs = null;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {
      cs = null;
    }

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "hlp-svg-ov");
    const shape = document.createElementNS(SVG_NS, tag);
    for (let i = 0; i < attrs.length; i++) {
      const val = resolveSvgShapeAttr(el, attrs[i], cs);
      if (val !== null) shape.setAttribute(attrs[i], val);
    }
    if (!hasRenderableSvgShapeGeom(tag, shape)) {
      return false;
    }
    shape.setAttribute(
      "transform",
      "matrix(" + [ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f].join(" ") + ")"
    );
    shape.setAttribute("fill", isSelect ? "rgba(29, 78, 216, 0.12)" : "rgba(217, 119, 6, 0.14)");
    shape.setAttribute("stroke", isSelect ? "#1D4ED8" : "#D97706");
    shape.setAttribute("stroke-width", String(computeBorderWidthNum()));
    shape.setAttribute("vector-effect", "non-scaling-stroke");
    shape.setAttribute("stroke-linejoin", "round");
    svg.appendChild(shape);
    layer.textContent = "";
    layer.appendChild(svg);
    layer.style.display = "block";
    return true;
  }

  function positionBox(layer, el) {
    if (!layer) return;
    if (!el || !el.isConnected) {
      layer.style.display = "none";
      layer.textContent = "";
      return;
    }

    const isSelect = layer === selectedBox;
    if (isSvgElement(el) && renderExactSvgBoundary(layer, el, isSelect)) {
      return;
    }

    const rects = getExactElementRects(el);
    if (rects.length === 0) {
      layer.style.display = "none";
      layer.textContent = "";
      return;
    }

    let radius = "";
    try {
      const cs = window.getComputedStyle(el);
      if (cs && cs.borderRadius && cs.borderRadius !== "0px") {
        radius = cs.borderRadius;
      }
    } catch (_) {
      // ignore
    }

    const fragDom = document.createDocumentFragment();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const d = document.createElement("div");
      d.className = "hlp-frag";
      d.style.left = r.left + "px";
      d.style.top = r.top + "px";
      d.style.width = Math.max(1, r.width) + "px";
      d.style.height = Math.max(1, r.height) + "px";
      if (radius) d.style.borderRadius = radius;
      fragDom.appendChild(d);
    }
    layer.textContent = "";
    layer.appendChild(fragDom);
    layer.style.display = "block";
  }

  function refreshSelectedHighlight() {
    if (!selectedBox) return;
    if (!inspectEnabled || !selectedEl || !selectedEl.isConnected) {
      selectedBox.style.display = "none";
      selectedBox.textContent = "";
      return;
    }
    positionBox(selectedBox, selectedEl);
  }

  function isSvgElement(el) {
    return Boolean(el && el.namespaceURI === "http://www.w3.org/2000/svg");
  }

  function isElementVisibleInTree(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute && cur.hasAttribute("data-hlp-bridge")) return false;
      let cs;
      try {
        cs = window.getComputedStyle(cur);
      } catch (_) {
        return false;
      }
      if (cs.display === "none") return false;
      // CSS visibility is inherited and can be overridden to `visible` by descendants,
      // so only reject hidden/collapse on the target element itself.
      if (cur === el && (cs.visibility === "hidden" || cs.visibility === "collapse")) {
        return false;
      }
      const op = parseFloat(cs.opacity);
      if (Number.isFinite(op) && op <= 0.001) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function isSvgPaintVisible(paintStr, opacityStr) {
    if (!paintStr || paintStr === "none") return false;
    const op = parseFloat(opacityStr);
    if (Number.isFinite(op) && op <= 0.001) return false;
    if (/^\s*url\(/i.test(paintStr)) return true;
    const rgba = parseCssColor(paintStr);
    return Boolean(rgba && rgba[3] > 0.01);
  }

  function isTransparentSvgContainer(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag !== "svg") return false;
    let cs;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {
      return true;
    }
    const bg = parseCssColor(cs.backgroundColor);
    const hasBgImg = Boolean(cs.backgroundImage && cs.backgroundImage !== "none");
    if ((bg && bg[3] > 0.01) || hasBgImg) return false;
    if (
      hasVisibleBorderEdge(cs.borderTopStyle, cs.borderTopWidth, cs.borderTopColor) ||
      hasVisibleBorderEdge(cs.borderRightStyle, cs.borderRightWidth, cs.borderRightColor) ||
      hasVisibleBorderEdge(cs.borderBottomStyle, cs.borderBottomWidth, cs.borderBottomColor) ||
      hasVisibleBorderEdge(cs.borderLeftStyle, cs.borderLeftWidth, cs.borderLeftColor) ||
      hasVisibleBorderEdge(cs.outlineStyle, cs.outlineWidth, cs.outlineColor)
    ) {
      return false;
    }
    if (hasVisibleBoxShadow(cs)) return false;
    return true;
  }

  function isUnpaintedSvgShape(el) {
    if (!isSvgElement(el) || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "svg" || tag === "g" || tag === "image" || tag === "foreignobject") {
      return false;
    }
    let cs;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {
      return false;
    }
    const hasFill = isSvgPaintVisible(cs.fill, cs.fillOpacity);
    const strokeW = parseFloat(cs.strokeWidth);
    const hasStroke =
      isSvgPaintVisible(cs.stroke, cs.strokeOpacity) &&
      (!Number.isFinite(strokeW) || strokeW > 0);
    return !hasFill && !hasStroke;
  }

  const INTERACTIVE_OR_REPLACED_TAGS = {
    img: true,
    picture: true,
    canvas: true,
    video: true,
    audio: true,
    iframe: true,
    object: true,
    embed: true,
    input: true,
    textarea: true,
    select: true,
    button: true,
    a: true,
    hr: true,
    svg: true,
    math: true,
  };

  function hasDirectVisibleText(el) {
    const nodes = el.childNodes;
    if (!nodes) return false;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n && n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) {
        return true;
      }
    }
    return false;
  }

  function hasVisibleBorderEdge(styleVal, widthVal, colorVal) {
    if (!styleVal || styleVal === "none" || styleVal === "hidden") return false;
    if (!(parseFloat(widthVal) > 0)) return false;
    const rgba = parseCssColor(colorVal);
    return Boolean(rgba && rgba[3] > 0.01);
  }

  function isTransparentOverlayWrapper(el) {
    if (!el || isSvgElement(el) || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (INTERACTIVE_OR_REPLACED_TAGS[tag]) return false;
    if (hasDirectVisibleText(el)) return false;
    let cs;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {
      return false;
    }
    if (!cs) return false;
    if (cs.backgroundImage && cs.backgroundImage !== "none") return false;
    const bg = parseCssColor(cs.backgroundColor);
    if (bg && bg[3] > 0.01) return false;
    if (
      hasVisibleBorderEdge(cs.borderTopStyle, cs.borderTopWidth, cs.borderTopColor) ||
      hasVisibleBorderEdge(cs.borderRightStyle, cs.borderRightWidth, cs.borderRightColor) ||
      hasVisibleBorderEdge(cs.borderBottomStyle, cs.borderBottomWidth, cs.borderBottomColor) ||
      hasVisibleBorderEdge(cs.borderLeftStyle, cs.borderLeftWidth, cs.borderLeftColor) ||
      hasVisibleBorderEdge(cs.outlineStyle, cs.outlineWidth, cs.outlineColor)
    ) {
      return false;
    }
    if (hasVisibleBoxShadow(cs)) return false;
    return true;
  }

  function splitCssCommaList(raw) {
    const out = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw.charCodeAt(i);
      if (ch === 40 /* '(' */) depth++;
      else if (ch === 41 /* ')' */ && depth > 0) depth--;
      else if (ch === 44 /* ',' */ && depth === 0) {
        const part = raw.slice(start, i).trim();
        if (part) out.push(part);
        start = i + 1;
      }
    }
    const tail = raw.slice(start).trim();
    if (tail) out.push(tail);
    return out;
  }

  function stripCssFunctions(raw) {
    let s = String(raw || "");
    let prev;
    do {
      prev = s;
      s = s.replace(/[a-zA-Z-]+\([^()]*\)/g, " ");
    } while (s !== prev);
    return s;
  }

  function extractTopLevelColorTokens(layer) {
    const tokens = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i <= layer.length; i++) {
      const ch = i < layer.length ? layer.charCodeAt(i) : 32;
      if (ch === 40 /* '(' */) {
        depth++;
      } else if (ch === 41 /* ')' */ && depth > 0) {
        depth--;
      } else if (depth === 0 && (ch === 32 || ch === 9 || ch === 10 || ch === 13)) {
        const tok = layer.slice(start, i).trim();
        if (tok) tokens.push(tok);
        start = i + 1;
      }
    }
    return tokens;
  }

  function parseShadowLayer(layer, fallbackColorStr) {
    const inset = /\binset\b/i.test(layer);
    const tokens = extractTopLevelColorTokens(layer);
    const lengthRe = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?(?:px)?$/i;
    let colorToken = null;
    const lengths = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (/^inset$/i.test(tok)) continue;
      if (lengthRe.test(tok)) {
        lengths.push(parseFloat(tok) || 0);
      } else if (!colorToken) {
        colorToken = tok;
      }
    }
    if (lengths.length < 2) {
      // Fallback: strip nested functions and parse length tokens
      const stripped = stripCssFunctions(layer)
        .replace(/#[0-9a-f]{3,8}\b/gi, " ")
        .replace(/\binset\b/gi, " ");
      const matches = stripped.match(
        /(?:^|\s)([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)(?:px)?(?=\s|$)/gi
      );
      if (!matches || matches.length < 2) return null;
      lengths.length = 0;
      for (let i = 0; i < matches.length; i++) {
        lengths.push(parseFloat(matches[i]) || 0);
      }
    }
    const rgba = parseCssColor(colorToken || fallbackColorStr || "");
    const alpha = rgba ? rgba[3] : 0;
    return {
      inset,
      ox: lengths[0] || 0,
      oy: lengths[1] || 0,
      blur: lengths.length >= 3 ? Math.max(0, lengths[2] || 0) : 0,
      spread: lengths.length >= 4 ? lengths[3] || 0 : 0,
      alpha,
    };
  }

  function hasVisibleBoxShadow(cs) {
    if (!cs || !cs.boxShadow || cs.boxShadow === "none") return false;
    const layers = splitCssCommaList(cs.boxShadow);
    for (let i = 0; i < layers.length; i++) {
      const parsed = parseShadowLayer(layers[i], cs.color);
      if (!parsed || parsed.alpha <= 0.01) continue;
      if (parsed.ox !== 0 || parsed.oy !== 0 || parsed.blur > 0 || parsed.spread > 0) {
        return true;
      }
    }
    return false;
  }

  function isPointClippedByAncestors(node, clientX, clientY) {
    if (!node || node.nodeType !== 1) return false;
    let nodePos = "static";
    try {
      nodePos = window.getComputedStyle(node).position || "static";
    } catch (_) {
      nodePos = "static";
    }
    const offsetParent = nodePos === "absolute" ? node.offsetParent : null;
    let cur = node.parentElement;
    while (cur && cur.nodeType === 1) {
      if (cur === document.documentElement) break;
      let cs;
      try {
        cs = window.getComputedStyle(cur);
      } catch (_) {
        cur = cur.parentElement;
        continue;
      }
      if (nodePos === "fixed") {
        // position: fixed is only clipped by ancestors that establish a containing block
        const hasCb =
          (cs.transform && cs.transform !== "none") ||
          (cs.filter && cs.filter !== "none") ||
          (cs.perspective && cs.perspective !== "none") ||
          (cs.contain && /\b(?:paint|layout|strict|content)\b/.test(cs.contain));
        if (!hasCb) {
          cur = cur.parentElement;
          continue;
        }
      } else if (
        nodePos === "absolute" &&
        offsetParent &&
        cur !== offsetParent &&
        !cur.contains(offsetParent)
      ) {
        // Ancestor is inside node's containing block; does not clip absolutely positioned child
        // unless it itself contains offsetParent or establishes paint containment.
        const paintClip = cs.contain && /\b(?:paint|strict|content)\b/.test(cs.contain);
        if (!paintClip) {
          cur = cur.parentElement;
          continue;
        }
      }
      const ox = cs.overflowX || cs.overflow || "visible";
      const oy = cs.overflowY || cs.overflow || "visible";
      const clipsX = ox === "hidden" || ox === "clip" || ox === "scroll" || ox === "auto";
      const clipsY = oy === "hidden" || oy === "clip" || oy === "scroll" || oy === "auto";
      if (clipsX || clipsY) {
        try {
          const cr = cur.getBoundingClientRect();
          if (clipsX && (clientX < cr.left || clientX > cr.right)) return true;
          if (clipsY && (clientY < cr.top || clientY > cr.bottom)) return true;
        } catch (_) {
          // ignore
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function pointHitsOuterBoxShadow(el, clientX, clientY, padPx) {
    let cs;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {
      return null;
    }
    if (!cs || !cs.boxShadow || cs.boxShadow === "none") return null;
    const rects = getExactElementRects(el);
    if (rects.length === 0) return null;

    const layers = splitCssCommaList(cs.boxShadow);
    for (let i = 0; i < layers.length; i++) {
      const parsed = parseShadowLayer(layers[i], cs.color);
      if (!parsed || parsed.inset || parsed.alpha <= 0.01) continue;
      const { ox, oy, blur, spread } = parsed;
      if (ox === 0 && oy === 0 && spread <= 0 && blur <= 0) continue;

      const blurPad = Math.min(blur, 6);
      for (let k = 0; k < rects.length; k++) {
        const r = rects[k];
        const sLeft = r.left + ox - spread - blurPad - padPx;
        const sRight = r.right + ox + spread + blurPad + padPx;
        const sTop = r.top + oy - spread - blurPad - padPx;
        const sBottom = r.bottom + oy + spread + blurPad + padPx;
        if (clientX >= sLeft && clientX <= sRight && clientY >= sTop && clientY <= sBottom) {
          return { area: r.width * r.height };
        }
      }
    }
    return null;
  }

  function pointInsideExactFragment(el, clientX, clientY) {
    if (!el || isSvgElement(el)) return true;
    const rects = getExactElementRects(el);
    if (rects.length <= 1) return true;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (
        clientX >= r.left - 1.5 &&
        clientX <= r.right + 1.5 &&
        clientY >= r.top - 1.5 &&
        clientY <= r.bottom + 1.5
      ) {
        return true;
      }
    }
    return false;
  }

  function findBoxShadowHit(containerEl, clientX, clientY) {
    if (!containerEl || !containerEl.children || containerEl.children.length === 0) return null;
    const padPx = Math.min(4, 1.5 / Math.max(0.15, currentScale));
    const queue = [];
    for (let i = 0; i < containerEl.children.length; i++) {
      queue.push(containerEl.children[i]);
    }
    let visited = 0;
    let bestEl = null;
    let bestArea = Infinity;

    while (queue.length > 0 && visited < 300) {
      const node = queue.shift();
      visited++;
      if (!node || node.nodeType !== 1 || isBridgeNode(node)) continue;
      let cs;
      try {
        cs = window.getComputedStyle(node);
      } catch (_) {
        continue;
      }
      if (cs.display === "none") continue;
      const op = parseFloat(cs.opacity);
      if (Number.isFinite(op) && op <= 0.001) continue;

      const selfVisible = cs.visibility !== "hidden" && cs.visibility !== "collapse";
      if (selfVisible && cs.boxShadow && cs.boxShadow !== "none") {
        const hit = pointHitsOuterBoxShadow(node, clientX, clientY, padPx);
        if (
          hit &&
          hit.area <= bestArea &&
          !isPointClippedByAncestors(node, clientX, clientY)
        ) {
          bestArea = hit.area;
          bestEl = node;
        }
      }

      if (node.children && node.children.length > 0) {
        for (let k = 0; k < node.children.length; k++) {
          queue.push(node.children[k]);
        }
      }
    }
    return bestEl;
  }

  function pickInspectTarget(clientX, clientY) {
    if (typeof document.elementsFromPoint !== "function") return null;
    let stack;
    try {
      stack = document.elementsFromPoint(clientX, clientY);
    } catch (_) {
      return null;
    }
    if (!stack || stack.length === 0) return null;

    let wrapperFallback = null;
    let svgFallback = null;
    let rootFallback = null;
    let picked = null;

    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el.nodeType !== 1) continue;
      if (isBridgeNode(el)) continue;
      if (!isElementVisibleInTree(el)) continue;

      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      if (tag === "html" || tag === "body") {
        if (!rootFallback || tag === "body") rootFallback = el;
        continue;
      }

      if (isTransparentSvgContainer(el)) {
        if (!svgFallback) svgFallback = el;
        continue;
      }

      if (isUnpaintedSvgShape(el)) {
        continue;
      }

      if (isTransparentOverlayWrapper(el)) {
        if (!wrapperFallback) wrapperFallback = el;
        continue;
      }

      if (!pointInsideExactFragment(el, clientX, clientY)) {
        continue;
      }

      picked = el;
      break;
    }

    const chosen = picked || wrapperFallback || svgFallback || rootFallback || null;
    // W3C elementsFromPoint ignores painted outer CSS box-shadows; check visible descendants so
    // offset shadow frames (e.g. Neo-Brutalist border slabs) are directly clickable!
    if (chosen && chosen.children && chosen.children.length > 0 && !isSvgElement(chosen)) {
      const shadowTarget = findBoxShadowHit(chosen, clientX, clientY);
      if (shadowTarget) return shadowTarget;
    }
    return chosen;
  }

  function collectClickHitStack(clientX, clientY, primaryTarget) {
    const out = [];
    const seen = new Set();
    const pushEl = (node) => {
      if (!node || node.nodeType !== 1 || seen.has(node) || isBridgeNode(node)) return;
      const tag = node.tagName ? node.tagName.toLowerCase() : "";
      if (tag === "html") return;
      if (!isElementVisibleInTree(node)) return;
      seen.add(node);
      out.push(node);
    };
    if (primaryTarget) pushEl(primaryTarget);
    if (typeof document.elementsFromPoint === "function") {
      try {
        const stack = document.elementsFromPoint(clientX, clientY) || [];
        for (let i = 0; i < stack.length && out.length < 14; i++) {
          const el = stack[i];
          if (!pointInsideExactFragment(el, clientX, clientY)) continue;
          pushEl(el);
        }
      } catch (_) {
        // ignore
      }
    }
    return out;
  }

  function isUniqueSelector(sel) {
    if (!sel) return false;
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (_) {
      return false;
    }
  }

  function buildUniqueSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el === document.documentElement) return "html";
    if (el === document.body) return "body";

    if (el.id) {
      const idSel = "#" + cssEscape(el.id);
      if (isUniqueSelector(idSel)) return idSel;
    }

    const testId = el.getAttribute && el.getAttribute("data-testid");
    if (testId) {
      const tidSel = '[data-testid="' + attrEscape(testId) + '"]';
      if (isUniqueSelector(tidSel)) return tidSel;
    }

    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const tag = cur.tagName.toLowerCase();
      if (cur === document.documentElement) {
        parts.unshift("html");
        break;
      }

      if (cur.id) {
        const idAnchor = "#" + cssEscape(cur.id);
        if (isUniqueSelector(idAnchor)) {
          parts.unshift(idAnchor);
          const candidate = parts.join(" > ");
          if (isUniqueSelector(candidate)) return candidate;
          break;
        }
      }

      let seg = tag;
      const classes = getElementClasses(cur).filter(
        (c) => c && c.indexOf("hlp-") !== 0
      );
      if (classes.length > 0) {
        const picked = classes.slice(0, 2).map((c) => "." + cssEscape(c)).join("");
        seg += picked;
      }

      const parent = cur.parentElement;
      if (parent) {
        let sameTagCount = 0;
        let sameTagIndex = 0;
        const siblings = parent.children;
        for (let i = 0; i < siblings.length; i++) {
          if (siblings[i].tagName === cur.tagName) {
            sameTagCount++;
            if (siblings[i] === cur) sameTagIndex = sameTagCount;
          }
        }
        if (sameTagCount > 1 && sameTagIndex > 0) {
          seg += ":nth-of-type(" + sameTagIndex + ")";
        }
      }

      parts.unshift(seg);
      const candidate = parts.join(" > ");
      if (isUniqueSelector(candidate)) return candidate;

      if (cur === document.body) break;
      cur = parent;
    }

    return parts.join(" > ");
  }

  // --- Color Parsing & WCAG 2.1 Luminance (0.04045 threshold) ---
  function getColorCanvasCtx() {
    if (colorCanvasCtx) return colorCanvasCtx;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      colorCanvasCtx = canvas.getContext("2d", { willReadFrequently: true });
    } catch (_) {
      colorCanvasCtx = null;
    }
    return colorCanvasCtx;
  }

  function parseAlphaToken(tok) {
    if (tok === undefined || tok === null || tok === "") return 1;
    const s = String(tok).trim();
    if (s.endsWith("%")) {
      const pct = parseFloat(s.slice(0, -1));
      return Number.isFinite(pct) ? clamp(pct / 100, 0, 1) : 1;
    }
    const n = parseFloat(s);
    return Number.isFinite(n) ? clamp(n, 0, 1) : 1;
  }

  function parseChannel255(tok) {
    const s = String(tok).trim();
    if (s.endsWith("%")) {
      const pct = parseFloat(s.slice(0, -1));
      return Number.isFinite(pct) ? clamp((pct / 100) * 255, 0, 255) : 0;
    }
    const n = parseFloat(s);
    return Number.isFinite(n) ? clamp(n, 0, 255) : 0;
  }

  function parseCssColor(raw) {
    if (!raw || typeof raw !== "string") return [0, 0, 0, 0];
    const str = raw.trim();
    if (!str || str === "transparent" || str === "none") return [0, 0, 0, 0];

    // Fast path: rgb(r, g, b) / rgba(r, g, b, a)
    const commaMatch =
      /^rgba?\(\s*([\d.]+%?)\s*,\s*([\d.]+%?)\s*,\s*([\d.]+%?)(?:\s*,\s*([\d.]+%?))?\s*\)$/i.exec(
        str
      );
    if (commaMatch) {
      return [
        parseChannel255(commaMatch[1]),
        parseChannel255(commaMatch[2]),
        parseChannel255(commaMatch[3]),
        parseAlphaToken(commaMatch[4]),
      ];
    }

    // Fast path: CSS Color 4 space-separated rgb(r g b / a)
    const spaceMatch =
      /^rgba?\(\s*([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+%?)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(
        str
      );
    if (spaceMatch) {
      return [
        parseChannel255(spaceMatch[1]),
        parseChannel255(spaceMatch[2]),
        parseChannel255(spaceMatch[3]),
        parseAlphaToken(spaceMatch[4]),
      ];
    }

    // Fast path: color(srgb r g b / a)
    const srgbMatch =
      /^color\(\s*srgb\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(
        str
      );
    if (srgbMatch) {
      return [
        clamp(parseFloat(srgbMatch[1]) * 255, 0, 255),
        clamp(parseFloat(srgbMatch[2]) * 255, 0, 255),
        clamp(parseFloat(srgbMatch[3]) * 255, 0, 255),
        parseAlphaToken(srgbMatch[4]),
      ];
    }

    // 1x1 offscreen <canvas> fallback for oklch, oklab, lab, lch, hsl, color-mix, named colors
    const ctx = getColorCanvasCtx();
    if (ctx) {
      try {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "rgba(0, 0, 0, 0)";
        ctx.fillStyle = str;
        ctx.fillRect(0, 0, 1, 1);
        const data = ctx.getImageData(0, 0, 1, 1).data;
        if (data[3] === 0) return [0, 0, 0, 0];
        return [data[0], data[1], data[2], data[3] / 255];
      } catch (_) {
        // Fallback to transparent black.
      }
    }

    return [0, 0, 0, 0];
  }

  function srgbToLinear(c8) {
    const s = clamp(c8 / 255, 0, 1);
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }

  function relativeLuminance(rgb) {
    return (
      0.2126 * srgbToLinear(rgb[0]) +
      0.7152 * srgbToLinear(rgb[1]) +
      0.0722 * srgbToLinear(rgb[2])
    );
  }

  function rgbToString(rgb) {
    return (
      "rgb(" +
      Math.round(clamp(rgb[0], 0, 255)) +
      ", " +
      Math.round(clamp(rgb[1], 0, 255)) +
      ", " +
      Math.round(clamp(rgb[2], 0, 255)) +
      ")"
    );
  }

  function rgbToHex(rgb) {
    const r = Math.round(clamp(rgb[0], 0, 255)).toString(16).padStart(2, "0");
    const g = Math.round(clamp(rgb[1], 0, 255)).toString(16).padStart(2, "0");
    const b = Math.round(clamp(rgb[2], 0, 255)).toString(16).padStart(2, "0");
    return ("#" + r + g + b).toUpperCase();
  }

  function isVisualMediaOrFilledSvg(node) {
    if (!node || !node.tagName) return false;
    const tag = node.tagName.toLowerCase();
    if (tag === "img" || tag === "canvas" || tag === "video") return true;
    if (isSvgElement(node) && tag !== "svg" && tag !== "g") {
      try {
        const cs = window.getComputedStyle(node);
        if (isSvgPaintVisible(cs.fill, cs.fillOpacity)) return true;
      } catch (_) {
        return true;
      }
    }
    return false;
  }

  function srcOver(src, dst) {
    const sa = clamp(src[3], 0, 1);
    const da = clamp(dst[3], 0, 1);
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return [0, 0, 0, 0];
    return [
      (src[0] * sa + dst[0] * da * (1 - sa)) / outA,
      (src[1] * sa + dst[1] * da * (1 - sa)) / outA,
      (src[2] * sa + dst[2] * da * (1 - sa)) / outA,
      outA,
    ];
  }

  function computeContrastMetrics(el, csEl, rect) {
    // Collect ancestor chain from el up to documentElement
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      chain.push(cur);
      cur = cur.parentElement;
    }

    // Foreground color (handle SVG fill/stroke + fillOpacity/strokeOpacity cleanly)
    let bgEstimated = false;
    let fgLayer = parseCssColor(csEl.color);
    if (isSvgElement(el)) {
      let resolvedSvgFg = null;
      const fillStr = csEl.fill || "";
      if (fillStr && fillStr !== "none") {
        if (/^\s*url\(/i.test(fillStr)) {
          bgEstimated = true;
        } else {
          const fRgba = parseCssColor(fillStr);
          const rawFillOp = parseFloat(csEl.fillOpacity);
          const fillOp = Number.isFinite(rawFillOp) ? clamp(rawFillOp, 0, 1) : 1;
          if (fRgba[3] * fillOp > 0.001) {
            resolvedSvgFg = [fRgba[0], fRgba[1], fRgba[2], fRgba[3] * fillOp];
          }
        }
      }
      if (!resolvedSvgFg) {
        const strokeStr = csEl.stroke || "";
        if (strokeStr && strokeStr !== "none") {
          if (/^\s*url\(/i.test(strokeStr)) {
            bgEstimated = true;
          } else {
            const sRgba = parseCssColor(strokeStr);
            const rawStrokeOp = parseFloat(csEl.strokeOpacity);
            const strokeOp = Number.isFinite(rawStrokeOp) ? clamp(rawStrokeOp, 0, 1) : 1;
            if (sRgba[3] * strokeOp > 0.001) {
              resolvedSvgFg = [sRgba[0], sRgba[1], sRgba[2], sRgba[3] * strokeOp];
            }
          }
        }
      }
      if (resolvedSvgFg) {
        fgLayer = resolvedSvgFg;
      }
    }

    // Check for painted sibling/non-ancestor backdrops sitting directly behind `el`
    // in Z-paint order (e.g. absolute-positioned backdrop divs in motion stages).
    const elTag = el.tagName ? el.tagName.toLowerCase() : "";
    const isMediaOrSvg =
      elTag === "img" || elTag === "canvas" || elTag === "video" || isSvgElement(el);
    const chainIndex = new Map();
    for (let i = 0; i < chain.length; i++) {
      chainIndex.set(chain[i], i);
    }

    // Sibling backdrop layers keyed by the ancestor index they sit ABOVE in paint order
    const siblingLayersBeforeAnc = new Map();
    if (isMediaOrSvg) {
      bgEstimated = true;
    } else if (rect && rect.width > 0 && rect.height > 0) {
      const elOwnBg = parseCssColor(csEl.backgroundColor);
      const rawElOp = parseFloat(csEl.opacity);
      const elOwnOp = Number.isFinite(rawElOp) ? clamp(rawElOp, 0, 1) : 1;
      if (elOwnBg[3] * elOwnOp < 0.999) {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        if (
          cx >= 0 &&
          cy >= 0 &&
          cx <= window.innerWidth &&
          cy <= window.innerHeight &&
          typeof document.elementsFromPoint === "function"
        ) {
          try {
            const under = document.elementsFromPoint(cx, cy);
            let seenSelf = false;
            const pendingSibs = [];
            let flushedOpacity = elOwnBg[3] * elOwnOp;
            for (let i = 0; i < under.length; i++) {
              const u = under[i];
              if (u === el) {
                seenSelf = true;
                continue;
              }
              if (!seenSelf || isBridgeNode(u)) continue;
              if (!isElementVisibleInTree(u)) continue;

              if (chainIndex.has(u)) {
                const idx = chainIndex.get(u);
                if (pendingSibs.length > 0) {
                  siblingLayersBeforeAnc.set(idx, pendingSibs.slice());
                  pendingSibs.length = 0;
                }
                const ucs = window.getComputedStyle(u);
                const uBg = parseCssColor(ucs.backgroundColor);
                const rawUOp = parseFloat(ucs.opacity);
                const uOp = Number.isFinite(rawUOp) ? clamp(rawUOp, 0, 1) : 1;
                flushedOpacity = flushedOpacity + uBg[3] * uOp * (1 - flushedOpacity);
                if (flushedOpacity >= 0.999) break;
                continue;
              }

              // Non-ancestor visible element behind `el`
              if (isVisualMediaOrFilledSvg(u)) {
                bgEstimated = true;
                break;
              }
              const ucs = window.getComputedStyle(u);
              if (ucs.backgroundImage && ucs.backgroundImage !== "none") {
                bgEstimated = true;
                break;
              }
              const uBg = parseCssColor(ucs.backgroundColor);
              if (uBg[3] > 0.01) {
                // Compute effective opacity of sibling up to first shared ancestor
                let effOp = 1;
                let sCur = u;
                while (sCur && sCur.nodeType === 1 && !chainIndex.has(sCur)) {
                  try {
                    const scs = sCur === u ? ucs : window.getComputedStyle(sCur);
                    const rOp = parseFloat(scs.opacity);
                    if (Number.isFinite(rOp)) effOp *= clamp(rOp, 0, 1);
                  } catch (_) {
                    // ignore
                  }
                  sCur = sCur.parentElement;
                }
                const sibAlpha = uBg[3] * effOp;
                if (sibAlpha > 0.01) {
                  pendingSibs.push([uBg[0], uBg[1], uBg[2], sibAlpha]);
                  flushedOpacity = flushedOpacity + sibAlpha * (1 - flushedOpacity);
                  if (flushedOpacity >= 0.999) {
                    // Attach to next ancestor or tail of chain
                    let nextAncIdx = chain.length;
                    for (let j = i + 1; j < under.length; j++) {
                      if (chainIndex.has(under[j])) {
                        nextAncIdx = chainIndex.get(under[j]);
                        break;
                      }
                    }
                    siblingLayersBeforeAnc.set(nextAncIdx, pendingSibs.slice());
                    pendingSibs.length = 0;
                    break;
                  }
                }
              }
            }
            if (pendingSibs.length > 0) {
              siblingLayersBeforeAnc.set(chain.length, pendingSibs.slice());
            }
          } catch (_) {
            // Ignore elementsFromPoint failures.
          }
        }
      }
    }

    // Exact CSS Porter-Duff compositing with isolated group opacity walking up from el -> documentElement
    let bgLayer = [0, 0, 0, 0];

    for (let i = 0; i < chain.length; i++) {
      const sibsBefore = siblingLayersBeforeAnc.get(i);
      if (sibsBefore) {
        for (let s = 0; s < sibsBefore.length; s++) {
          bgLayer = srcOver(bgLayer, sibsBefore[s]);
          fgLayer = srcOver(fgLayer, sibsBefore[s]);
        }
      }

      const node = chain[i];
      let cs;
      try {
        cs = node === el ? csEl : window.getComputedStyle(node);
      } catch (_) {
        continue;
      }

      const rawOp = parseFloat(cs.opacity);
      const op = Number.isFinite(rawOp) ? clamp(rawOp, 0, 1) : 1;
      const bgRgba = parseCssColor(cs.backgroundColor);

      if (bgLayer[3] < 0.999) {
        const hasBgImage = Boolean(cs.backgroundImage && cs.backgroundImage !== "none");
        if (hasBgImage) {
          bgEstimated = true;
        }
      }

      bgLayer = srcOver(bgLayer, bgRgba);
      fgLayer = srcOver(fgLayer, bgRgba);

      if (op < 1) {
        bgLayer = [bgLayer[0], bgLayer[1], bgLayer[2], bgLayer[3] * op];
        fgLayer = [fgLayer[0], fgLayer[1], fgLayer[2], fgLayer[3] * op];
      }
    }

    const tailSibs = siblingLayersBeforeAnc.get(chain.length);
    if (tailSibs) {
      for (let s = 0; s < tailSibs.length; s++) {
        bgLayer = srcOver(bgLayer, tailSibs[s]);
        fgLayer = srcOver(fgLayer, tailSibs[s]);
      }
    }

    // Composite over opaque white browser canvas [255, 255, 255, 1]
    const whiteCanvas = [255, 255, 255, 1];
    const bg = srcOver(bgLayer, whiteCanvas);
    const fg = srcOver(fgLayer, whiteCanvas);

    const Lf = relativeLuminance(fg);
    const Lb = relativeLuminance(bg);
    const contrastRatio = Number(
      ((Math.max(Lf, Lb) + 0.05) / (Math.min(Lf, Lb) + 0.05)).toFixed(2)
    );

    const fontPx = parseFloat(csEl.fontSize) || 16;
    const weightNum = parseInt(csEl.fontWeight, 10) || (csEl.fontWeight === "bold" ? 700 : 400);
    const isLargeText = fontPx >= 24 || (weightNum >= 700 && fontPx >= 18.66);

    let wcagLevel = "FAIL";
    if (contrastRatio >= 7) {
      wcagLevel = "AAA";
    } else if (contrastRatio >= 4.5) {
      wcagLevel = "AA";
    } else if (contrastRatio >= 3) {
      wcagLevel = "AA-Large";
    }

    return {
      effectiveBg: rgbToString(bg),
      effectiveColor: rgbToString(fg),
      textBgHex: rgbToHex(bg),
      textFgHex: rgbToHex(fg),
      bgEstimated,
      contrastRatio,
      wcagLevel,
      isLargeText,
    };
  }

  const INLINE_TEXT_TAGS = {
    br: true,
    strong: true,
    b: true,
    em: true,
    i: true,
    u: true,
    s: true,
    mark: true,
    code: true,
    span: true,
    a: true,
    small: true,
    sub: true,
    sup: true,
    abbr: true,
    kbd: true,
    q: true,
    time: true,
    cite: true,
    del: true,
    ins: true,
    wbr: true,
  };

  const NON_TEXT_EDITABLE_TAGS = {
    img: true,
    picture: true,
    svg: true,
    canvas: true,
    video: true,
    audio: true,
    iframe: true,
    object: true,
    embed: true,
    input: true,
    textarea: true,
    select: true,
    hr: true,
    br: true,
    script: true,
    style: true,
  };

  function analyzeTextEditability(el) {
    if (!el || el.nodeType !== 1) {
      return { textEditable: false, hasInlineFormatting: false };
    }
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    if (isSvgElement(el)) {
      const okSvg = tag === "text" || tag === "tspan";
      if (!okSvg) return { textEditable: false, hasInlineFormatting: false };
      const hasSvgChildren = Boolean(el.children && el.children.length > 0);
      return { textEditable: true, hasInlineFormatting: hasSvgChildren };
    }
    if (NON_TEXT_EDITABLE_TAGS[tag]) {
      return { textEditable: false, hasInlineFormatting: false };
    }
    if (!el.children || el.children.length === 0) {
      return { textEditable: true, hasInlineFormatting: false };
    }
    let hasInlineFormatting = false;
    const stack = Array.from(el.children);
    let visited = 0;
    while (stack.length > 0 && visited < 200) {
      const child = stack.pop();
      visited++;
      if (!child || child.nodeType !== 1) continue;
      if (isBridgeNode(child)) continue;
      const ctag = child.tagName ? child.tagName.toLowerCase() : "";
      if (!INLINE_TEXT_TAGS[ctag]) {
        return { textEditable: false, hasInlineFormatting: false };
      }
      if (ctag !== "br" && ctag !== "wbr") {
        hasInlineFormatting = true;
      }
      if (child.children && child.children.length > 0) {
        for (let k = 0; k < child.children.length; k++) {
          stack.push(child.children[k]);
        }
      }
    }
    return { textEditable: stack.length === 0, hasInlineFormatting };
  }

  function isPreformattedWhiteSpace(el) {
    if (!el || el.nodeType !== 1 || isSvgElement(el)) return "";
    try {
      const ws = (window.getComputedStyle(el).whiteSpace || "").toLowerCase();
      if (ws === "pre" || ws === "pre-wrap" || ws === "break-spaces") return "pre";
      if (ws === "pre-line") return "pre-line";
    } catch (_) {
      // ignore
    }
    return "";
  }

  function extractEditableText(el) {
    if (!el || el.nodeType !== 1) return "";
    const wsMode = isPreformattedWhiteSpace(el);
    const parts = [];
    let tspanIndex = 0;

    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        const raw = String(node.nodeValue || "");
        if (wsMode === "pre") {
          parts.push(raw.replace(/\r\n?/g, "\n"));
        } else if (wsMode === "pre-line") {
          parts.push(raw.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " "));
        } else {
          parts.push(raw.replace(/[ \t\r\n]+/g, " "));
        }
        return;
      }
      if (node.nodeType !== 1 || isBridgeNode(node)) return;
      const t = node.tagName ? node.tagName.toLowerCase() : "";
      if (t === "br") {
        parts.push("\n");
        return;
      }
      if (t === "script" || t === "style") return;
      if (isSvgElement(node) && t === "tspan") {
        if (tspanIndex > 0) {
          const dy = node.getAttribute("dy");
          const yAttr = node.getAttribute("y");
          if ((dy !== null && parseFloat(dy) !== 0) || yAttr !== null) {
            parts.push("\n");
          } else {
            parts.push(" ");
          }
        }
        tspanIndex++;
      }
      const kids = node.childNodes;
      for (let i = 0; i < kids.length; i++) {
        walk(kids[i]);
      }
    }
    walk(el);
    const joined = parts.join("");
    if (wsMode === "pre") {
      return joined;
    }
    if (wsMode === "pre-line") {
      return joined.replace(/[ \t]*\n[ \t]*/g, "\n");
    }
    // Trim horizontal spaces/tabs (HTML indentation collapses to spaces), while preserving
    // intentional newlines emitted by explicit <br> or positioned <tspan> elements.
    return joined
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .replace(/^[ \t]+|[ \t]+$/g, "");
  }

  function extractPreviewText(node, maxLen) {
    if (!node || node.nodeType !== 1) return "";
    const out = [];
    let len = 0;
    const limit = (maxLen || 32) + 8;

    function walk(cur) {
      if (!cur || len >= limit) return;
      if (cur.nodeType === 3) {
        const s = String(cur.nodeValue || "").replace(/\s+/g, " ");
        if (s) {
          out.push(s);
          len += s.length;
        }
        return;
      }
      if (cur.nodeType !== 1 || isBridgeNode(cur)) return;
      const t = cur.tagName ? cur.tagName.toLowerCase() : "";
      if (t === "script" || t === "style") return;
      const kids = cur.childNodes;
      for (let i = 0; i < kids.length && len < limit; i++) {
        walk(kids[i]);
      }
    }
    walk(node);
    return truncate(out.join("").replace(/\s+/g, " ").trim(), maxLen || 32);
  }

  function formatLayerLabel(node) {
    if (!node || node.nodeType !== 1) return "";
    const tag = node.tagName ? node.tagName.toLowerCase() : "el";
    if (node.id) return "#" + node.id;
    const cls = getElementClasses(node).filter((c) => c && c.indexOf("hlp-") !== 0);
    return cls.length > 0 ? tag + "." + cls[0] : tag;
  }

  function buildLayersList(el, hitStack, precomputedAncestors, precomputedElSelector) {
    const layers = [];
    if (!el || el.nodeType !== 1) return layers;

    // Group 1: Elements stacked under cursor click point (Z-stack)
    if (Array.isArray(hitStack) && hitStack.length > 1) {
      for (let i = 0; i < hitStack.length; i++) {
        const node = hitStack[i];
        if (!node || node.nodeType !== 1 || !node.isConnected || isBridgeNode(node)) continue;
        layers.push({
          group: "stack",
          depth: 0,
          selector: node === el && precomputedElSelector ? precomputedElSelector : buildUniqueSelector(node),
          label: formatLayerLabel(node),
          tag: node.tagName ? node.tagName.toLowerCase() : "",
          previewText: extractPreviewText(node, 32),
          current: node === el,
        });
      }
    }

    // Group 2: DOM Hierarchy (Ancestors -> Selected -> Visible Direct Children)
    const ancItems = Array.isArray(precomputedAncestors) ? precomputedAncestors : [];
    for (let i = 0; i < ancItems.length; i++) {
      const a = ancItems[i];
      layers.push({
        group: "tree",
        depth: i,
        selector: a.selector,
        label: a.label,
        tag: a.tag || "",
        previewText: "",
        current: false,
      });
    }

    const selDepth = ancItems.length;
    layers.push({
      group: "tree",
      depth: selDepth,
      selector: precomputedElSelector || buildUniqueSelector(el),
      label: formatLayerLabel(el),
      tag: el.tagName ? el.tagName.toLowerCase() : "",
      previewText: extractPreviewText(el, 32),
      current: true,
    });

    if (el.children && el.children.length > 0) {
      let addedKids = 0;
      for (let i = 0; i < el.children.length && addedKids < 20; i++) {
        const kid = el.children[i];
        if (!kid || kid.nodeType !== 1 || isBridgeNode(kid)) continue;
        const ktag = kid.tagName ? kid.tagName.toLowerCase() : "";
        if (ktag === "script" || ktag === "style") continue;
        if (!isElementVisibleInTree(kid)) continue;
        addedKids++;
        layers.push({
          group: "tree",
          depth: selDepth + 1,
          selector: buildUniqueSelector(kid),
          label: formatLayerLabel(kid),
          tag: ktag,
          previewText: extractPreviewText(kid, 32),
          current: false,
        });
      }
    }

    return layers;
  }

  function buildHoverInspectPayload(el) {
    if (!el || el.nodeType !== 1) return null;
    const cs = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const contrast = computeContrastMetrics(el, cs, rect);
    return {
      selector: buildUniqueSelector(el),
      tag: el.tagName ? el.tagName.toLowerCase() : "",
      id: el.id || "",
      classes: getElementClasses(el),
      boundingBox: {
        x: round1(rect.left),
        y: round1(rect.top),
        width: round1(rect.width),
        height: round1(rect.height),
      },
      effectiveColor: contrast.effectiveColor,
      effectiveBg: contrast.effectiveBg,
      textFgHex: contrast.textFgHex,
      textBgHex: contrast.textBgHex,
      bgEstimated: contrast.bgEstimated,
      contrastRatio: contrast.contrastRatio,
      wcagLevel: contrast.wcagLevel,
    };
  }

  const CORE_INSPECTOR_PROPS = new Set([
    "width",
    "height",
    "font-size",
    "line-height",
    "font-weight",
    "color",
    "background-color",
    "display",
    "fill",
  ]);

  function findAuthoredCssValue(el, propName) {
    try {
      const inlineVal = el.style && el.style.getPropertyValue(propName);
      if (inlineVal && inlineVal.trim()) return inlineVal.trim();
    } catch (_) {
      // ignore
    }
    let matched = "";
    try {
      const sheets = document.styleSheets;
      if (sheets && typeof el.matches === "function") {
        let checked = 0;
        for (let s = 0; s < sheets.length && checked < 400; s++) {
          let rules;
          try {
            rules = sheets[s].cssRules;
          } catch (_) {
            continue;
          }
          if (!rules) continue;
          for (let r = 0; r < rules.length && checked < 400; r++) {
            const rule = rules[r];
            if (!rule || rule.type !== 1 || !rule.selectorText || !rule.style) continue;
            checked += 1;
            const raw = rule.style.getPropertyValue(propName);
            if (!raw || !raw.trim()) continue;
            try {
              if (el.matches(rule.selectorText)) {
                matched = raw.trim();
              }
            } catch (_) {
              // ignore unsupported selector
            }
          }
        }
      }
    } catch (_) {
      // ignore
    }
    if (matched) return matched;
    try {
      const attrVal = el.getAttribute && el.getAttribute(propName);
      if (attrVal && attrVal.trim()) return attrVal.trim();
    } catch (_) {
      // ignore
    }
    return "";
  }

  function extractActiveEffects(el, cs) {
    const effects = [];
    const seen = new Set();
    const pushEffect = (item) => {
      if (!item || !item.prop || seen.has(item.prop)) return;
      seen.add(item.prop);
      effects.push(item);
    };

    if (!el || !cs) return effects;
    const tag = (el.tagName || "").toLowerCase();
    const isSvg = isSvgElement(el);
    const isSvgRoot = isSvg && tag === "svg";
    const isCssBox = !isSvg || isSvgRoot;

    // 1. Box Shadow (HTML & <svg> root only; never on SVG vector primitives)
    if (isCssBox && hasVisibleBoxShadow(cs)) {
      pushEffect({
        prop: "box-shadow",
        value: cs.boxShadow,
        offValue: "none",
        source: "computed",
      });
    }

    // 2. Text Shadow (HTML text elements)
    if (!isSvg && cs.textShadow && cs.textShadow !== "none") {
      pushEffect({
        prop: "text-shadow",
        value: cs.textShadow,
        offValue: "none",
        source: "computed",
      });
    }

    // 3. SVG Stroke & Paint (SVG vector primitives)
    if (isSvg && !isSvgRoot) {
      const strokeVal = cs.stroke || "";
      const strokeVisible =
        strokeVal &&
        strokeVal !== "none" &&
        (/^url\(/i.test(strokeVal) || parseCssColor(strokeVal)[3] > 0.01);
      if (strokeVisible) {
        const sw = cs.strokeWidth || "1px";
        const sDash =
          cs.strokeDasharray && cs.strokeDasharray !== "none"
            ? cs.strokeDasharray
            : "";
        const sOp = parseFloat(cs.strokeOpacity);
        pushEffect({
          prop: "stroke",
          value: strokeVal,
          offValue: "none",
          source: "computed",
          meta: {
            width: sw,
            dasharray: sDash,
            opacity: Number.isFinite(sOp) ? Math.round(sOp * 100) : 100,
          },
        });
        seen.add("stroke-width");
        seen.add("stroke-dasharray");
        seen.add("stroke-opacity");
      }
      const fillOp = parseFloat(cs.fillOpacity);
      if (Number.isFinite(fillOp) && fillOp < 0.999) {
        pushEffect({
          prop: "fill-opacity",
          value: String(round1(fillOp * 100) / 100),
          offValue: "1",
          source: "computed",
        });
      }
      const strokeOp = parseFloat(cs.strokeOpacity);
      if (!strokeVisible && Number.isFinite(strokeOp) && strokeOp < 0.999) {
        pushEffect({
          prop: "stroke-opacity",
          value: String(round1(strokeOp * 100) / 100),
          offValue: "1",
          source: "computed",
        });
      }
    }

    // 4. Borders, Radius & Outline (HTML & <svg> root)
    if (isCssBox) {
      const sides = [
        ["top", cs.borderTopWidth, cs.borderTopStyle, cs.borderTopColor],
        ["right", cs.borderRightWidth, cs.borderRightStyle, cs.borderRightColor],
        ["bottom", cs.borderBottomWidth, cs.borderBottomStyle, cs.borderBottomColor],
        ["left", cs.borderLeftWidth, cs.borderLeftStyle, cs.borderLeftColor],
      ];
      const activeSides = [];
      for (let i = 0; i < sides.length; i++) {
        const [sideName, wStr, stStr, cStr] = sides[i];
        const wNum = parseFloat(wStr);
        if (
          Number.isFinite(wNum) &&
          wNum > 0.05 &&
          stStr &&
          stStr !== "none" &&
          stStr !== "hidden" &&
          parseCssColor(cStr)[3] > 0.01
        ) {
          activeSides.push({
            side: sideName,
            val: `${wStr} ${stStr} ${cStr}`,
          });
        }
      }
      if (
        activeSides.length === 4 &&
        activeSides.every((s) => s.val === activeSides[0].val)
      ) {
        pushEffect({
          prop: "border",
          value: activeSides[0].val,
          offValue: "none",
          source: "computed",
        });
        seen.add("border-top");
        seen.add("border-right");
        seen.add("border-bottom");
        seen.add("border-left");
        seen.add("border-width");
        seen.add("border-style");
        seen.add("border-color");
        for (let i = 0; i < sides.length; i++) {
          const sn = sides[i][0];
          seen.add(`border-${sn}-width`);
          seen.add(`border-${sn}-style`);
          seen.add(`border-${sn}-color`);
        }
      } else {
        for (let i = 0; i < activeSides.length; i++) {
          const sn = activeSides[i].side;
          pushEffect({
            prop: `border-${sn}`,
            value: activeSides[i].val,
            offValue: "none",
            source: "computed",
          });
          seen.add(`border-${sn}-width`);
          seen.add(`border-${sn}-style`);
          seen.add(`border-${sn}-color`);
        }
      }

      const br = String(cs.borderRadius || "").trim();
      if (br && !/^(?:0(?:px|%|em|rem)?\s*)+$/i.test(br)) {
        pushEffect({
          prop: "border-radius",
          value: br,
          offValue: "0px",
          source: "computed",
        });
        seen.add("border-top-left-radius");
        seen.add("border-top-right-radius");
        seen.add("border-bottom-right-radius");
        seen.add("border-bottom-left-radius");
      }

      const outW = parseFloat(cs.outlineWidth);
      if (
        cs.outlineStyle &&
        cs.outlineStyle !== "none" &&
        Number.isFinite(outW) &&
        outW > 0.05 &&
        parseCssColor(cs.outlineColor)[3] > 0.01
      ) {
        pushEffect({
          prop: "outline",
          value: `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}`,
          offValue: "none",
          source: "computed",
        });
        seen.add("outline-width");
        seen.add("outline-style");
        seen.add("outline-color");
      }
    }

    // 5. Opacity, Filter, Backdrop-Filter, Blend Mode, Transform, Clip-Path, Background-Image
    const op = parseFloat(cs.opacity);
    if (Number.isFinite(op) && op < 0.999) {
      pushEffect({
        prop: "opacity",
        value: String(Math.round(op * 100) / 100),
        offValue: "1",
        source: "computed",
      });
    }

    if (cs.filter && cs.filter !== "none") {
      pushEffect({
        prop: "filter",
        value: cs.filter,
        offValue: "none",
        source: "computed",
      });
    }

    if (isCssBox) {
      const bf = cs.backdropFilter || cs.webkitBackdropFilter || "";
      if (bf && bf !== "none") {
        pushEffect({
          prop: "backdrop-filter",
          value: bf,
          offValue: "none",
          source: "computed",
        });
      }
    }

    if (cs.mixBlendMode && cs.mixBlendMode !== "normal") {
      pushEffect({
        prop: "mix-blend-mode",
        value: cs.mixBlendMode,
        offValue: "normal",
        source: "computed",
      });
    }

    if (cs.transform && cs.transform !== "none") {
      const authoredTf = findAuthoredCssValue(el, "transform");
      pushEffect({
        prop: "transform",
        value: authoredTf || cs.transform,
        offValue: "none",
        source: "computed",
      });
    }

    if (cs.clipPath && cs.clipPath !== "none") {
      pushEffect({
        prop: "clip-path",
        value: cs.clipPath,
        offValue: "none",
        source: "computed",
      });
    }

    if (isCssBox && cs.backgroundImage && cs.backgroundImage !== "none") {
      const authoredBgImg = findAuthoredCssValue(el, "background-image");
      pushEffect({
        prop: "background-image",
        value: authoredBgImg || cs.backgroundImage,
        offValue: "none",
        source: "computed",
      });
    }

    // 6. Any additional inline styles explicitly authored (e.g. via + Style)
    // Parse raw `style` attribute directly so CSSOM shorthand expansion never dumps
    // 13 default longhands (background-position-x, border-image-slice, etc.).
    const OFF_VALUES_TO_SKIP = {
      "box-shadow": "none",
      "text-shadow": "none",
      filter: "none",
      "backdrop-filter": "none",
      "-webkit-backdrop-filter": "none",
      stroke: "none",
      border: "none",
      "border-top": "none",
      "border-right": "none",
      "border-bottom": "none",
      "border-left": "none",
      outline: "none",
      "border-radius": "0px",
      opacity: "1",
      "fill-opacity": "1",
      "stroke-opacity": "1",
      "mix-blend-mode": "normal",
      transform: "none",
      "clip-path": "none",
      "background-image": "none",
    };
    try {
      const rawStyleAttr = (el.getAttribute && el.getAttribute("style")) || "";
      if (rawStyleAttr.trim()) {
        const decls = [];
        let cur = "";
        let depth = 0;
        let quote = "";
        for (let i = 0; i < rawStyleAttr.length; i++) {
          const ch = rawStyleAttr[i];
          if (quote) {
            cur += ch;
            if (ch === "\\" && i + 1 < rawStyleAttr.length) {
              cur += rawStyleAttr[++i];
            } else if (ch === quote) {
              quote = "";
            }
          } else if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
          } else if (ch === "(") {
            depth += 1;
            cur += ch;
          } else if (ch === ")" && depth > 0) {
            depth -= 1;
            cur += ch;
          } else if (ch === ";" && depth === 0) {
            if (cur.trim()) decls.push(cur.trim());
            cur = "";
          } else {
            cur += ch;
          }
        }
        if (cur.trim()) decls.push(cur.trim());

        for (let i = 0; i < decls.length && effects.length < 24; i++) {
          const colon = decls[i].indexOf(":");
          if (colon <= 0) continue;
          const rawProp = decls[i].slice(0, colon).trim();
          const prop = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
          const val = decls[i].slice(colon + 1).replace(/\s*!important\s*$/i, "").trim();
          if (!prop || !val || seen.has(prop) || CORE_INSPECTOR_PROPS.has(prop)) continue;
          if (prop === "background" && !/(?:gradient|url)\(/i.test(val)) continue;
          if (OFF_VALUES_TO_SKIP[prop] && val.toLowerCase() === OFF_VALUES_TO_SKIP[prop]) {
            continue;
          }
          if (prop.startsWith("-webkit-") && seen.has(prop.slice(8))) continue;
          pushEffect({
            prop,
            value: val,
            offValue: OFF_VALUES_TO_SKIP[prop] ?? "",
            source: "inline",
          });
        }
      }
    } catch (_) {
      // ignore
    }

    return effects;
  }

  function isSafeCssMutation(prop, val) {
    const raw = String(prop || "").trim();
    if (!raw) return false;
    const isCustom = raw.startsWith("--");
    if (isCustom) {
      if (!/^--[a-zA-Z0-9_-]{1,64}$/.test(raw)) return false;
    } else {
      if (!/^[a-z][a-z0-9-]{0,48}$/.test(raw)) return false;
      if (raw === "behavior" || raw === "-moz-binding") return false;
    }
    const v = val == null ? "" : String(val).trim();
    if (!v) return true;
    if (v.length > 2048) return false;
    const normalized = v.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
    if (/(?:javascript:|vbscript:|data:text\/html|expression\(|-moz-binding)/i.test(normalized)) {
      return false;
    }
    if (isCustom) return true;
    try {
      if (typeof CSS !== "undefined" && typeof CSS.supports === "function") {
        return CSS.supports(raw, v);
      }
    } catch (_) {
      // fall through
    }
    return true;
  }

  function buildDomInspectPayload(el, hitStack) {
    if (!el || el.nodeType !== 1) return null;
    const cs = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const contrast = computeContrastMetrics(el, cs, rect);
    const exactRects = getExactElementRects(el);
    const textCaps = analyzeTextEditability(el);

    let rawText = "";
    try {
      rawText =
        (typeof el.innerText === "string" && el.innerText.trim()
          ? el.innerText
          : el.textContent) || "";
    } catch (_) {
      rawText = el.textContent || "";
    }
    const textSnippet = truncate(rawText.replace(/\s+/g, " ").trim(), MAX_TEXT_LEN);
    const textValue = truncate(extractEditableText(el), 4096);

    let rawHtml = "";
    try {
      rawHtml = el.outerHTML || "";
    } catch (_) {
      rawHtml = "<" + el.tagName.toLowerCase() + ">";
    }
    const outerHtmlSnippet = truncate(rawHtml.replace(/\s+/g, " ").trim(), MAX_HTML_LEN);
    const outerHtmlFull = truncate(rawHtml, 16384);
    const hasElementChildren = Boolean(el.children && el.children.length > 0);
    const isDirty = originalSnapshots.has(el);

    const elSelector = buildUniqueSelector(el);
    const ancEntries = [];
    let anc = el.parentElement;
    while (anc && anc.nodeType === 1 && ancEntries.length < 6) {
      const atag = anc.tagName ? anc.tagName.toLowerCase() : "";
      if (atag === "html") break;
      ancEntries.unshift({
        selector: buildUniqueSelector(anc),
        label: formatLayerLabel(anc),
        tag: atag,
      });
      if (atag === "body") break;
      anc = anc.parentElement;
    }
    const ancestors = ancEntries.map((a) => ({ selector: a.selector, label: a.label }));

    return {
      selector: elSelector,
      tag: el.tagName ? el.tagName.toLowerCase() : "",
      id: el.id || "",
      classes: getElementClasses(el),
      ancestors,
      layers: buildLayersList(el, hitStack, ancEntries, elSelector),
      fragmentCount: exactRects.length,
      boundingBox: {
        x: round1(rect.left),
        y: round1(rect.top),
        width: round1(rect.width),
        height: round1(rect.height),
      },
      fontSize: cs.fontSize || "",
      fontFamily: cs.fontFamily || "",
      fontWeight: cs.fontWeight || "",
      lineHeight: cs.lineHeight || "",
      color: cs.color || "",
      backgroundColor: cs.backgroundColor || "",
      boxShadow: cs.boxShadow || "none",
      effects: extractActiveEffects(el, cs),
      effectiveBg: contrast.effectiveBg,
      effectiveColor: contrast.effectiveColor,
      bgEstimated: contrast.bgEstimated,
      contrastRatio: contrast.contrastRatio,
      wcagLevel: contrast.wcagLevel,
      isLargeText: contrast.isLargeText,
      textSnippet,
      textValue,
      textEditable: textCaps.textEditable,
      hasInlineFormatting: textCaps.hasInlineFormatting,
      outerHtmlSnippet,
      outerHtmlFull,
      hasElementChildren,
      isDirty,
    };
  }

  // ---------------------------------------------------------------------------
  // 6b. Live DOM Mutation, Safe Outer HTML Swap & Reset (0 ms Visual Editing)
  // ---------------------------------------------------------------------------
  const originalSnapshots = new WeakMap();

  function camelToKebabCss(prop) {
    return String(prop || "")
      .trim()
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase();
  }

  function ensureElementSnapshot(el) {
    let snap = originalSnapshots.get(el);
    if (!snap) {
      let origOuter = "";
      let origInner = "";
      try {
        origOuter = el.outerHTML || "";
      } catch (_) {
        origOuter = "";
      }
      try {
        origInner = el.innerHTML || "";
      } catch (_) {
        origInner = "";
      }
      const origSel = buildUniqueSelector(el);
      snap = {
        origOuterHtml: origOuter,
        origInnerHtml: origInner,
        origStyleAttr: el.getAttribute("style"),
        origText: el.textContent || "",
        origSelector: origSel,
        knownSelectors: new Set(origSel ? [origSel] : []),
        isSvg: isSvgElement(el),
        structuralReplace: false,
        childrenMutated: false,
      };
      originalSnapshots.set(el, snap);
    }
    return snap;
  }

  const DISALLOWED_LIVE_TAGS = {
    script: true,
    object: true,
    embed: true,
    base: true,
  };

  const URI_CHECK_ATTRS = {
    href: true,
    "xlink:href": true,
    src: true,
    action: true,
    formaction: true,
    poster: true,
    data: true,
  };

  function isUnsafeLiveUri(rawVal) {
    const compact = String(rawVal || "")
      .replace(/[\u0000-\u0020]+/g, "")
      .toLowerCase();
    return (
      compact.startsWith("javascript:") ||
      compact.startsWith("vbscript:") ||
      /^data:text\/html/i.test(compact)
    );
  }

  function validateSafeFragmentTree(rootEl) {
    const stack = [rootEl];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || node.nodeType !== 1) continue;
      const tag = node.tagName ? node.tagName.toLowerCase() : "";
      if (DISALLOWED_LIVE_TAGS[tag]) {
        return "<" + tag + "> tags are disallowed in live editor";
      }
      if (tag === "meta" && node.hasAttribute("http-equiv")) {
        return "<meta http-equiv> is disallowed in live editor";
      }
      const attrs = node.attributes;
      if (attrs) {
        for (let i = 0; i < attrs.length; i++) {
          const a = attrs[i];
          const aname = a.name.toLowerCase();
          if (/^on[a-z]+$/i.test(aname)) {
            return 'Inline event handler "' + a.name + '" is disallowed in live editor';
          }
          if (aname === "srcdoc") {
            return 'Attribute "srcdoc" is disallowed in live editor';
          }
          if (URI_CHECK_ATTRS[aname] && isUnsafeLiveUri(a.value)) {
            return 'Unsafe URI in "' + a.name + '" is disallowed in live editor';
          }
        }
      }
      if (tag === "template" && node.content && node.content.children) {
        for (let k = 0; k < node.content.children.length; k++) {
          stack.push(node.content.children[k]);
        }
      }
      if (node.children && node.children.length > 0) {
        for (let k = 0; k < node.children.length; k++) {
          stack.push(node.children[k]);
        }
      }
    }
    return null;
  }

  function parseSingleElementFragment(rawHtml, asSvg, skipXssCheck) {
    if (typeof rawHtml !== "string") {
      return { ok: false, error: "Invalid HTML input" };
    }
    const trimmed = rawHtml.trim();
    if (!trimmed) {
      return { ok: false, parsePending: true, error: "Waiting for markup…" };
    }
    if (trimmed.length > 65536) {
      return { ok: false, error: "Outer HTML exceeds 64 KiB limit" };
    }
    if (!trimmed.startsWith("<") || !trimmed.endsWith(">")) {
      return { ok: false, parsePending: true, error: "Waiting for closing >" };
    }
    if (!skipXssCheck && /<script\b/i.test(trimmed)) {
      return { ok: false, error: "<script> tags are disallowed in live editor" };
    }

    try {
      if (asSvg) {
        const doc = new DOMParser().parseFromString(
          '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
            trimmed +
            "</svg>",
          "image/svg+xml"
        );
        let rootCandidate = null;
        if (!doc.querySelector("parsererror")) {
          const rootSvg = doc.documentElement;
          if (!rootSvg || rootSvg.children.length !== 1) {
            return {
              ok: false,
              parsePending: true,
              error: "Outer HTML must contain a single root element",
            };
          }
          rootCandidate = document.importNode(rootSvg.children[0], true);
        } else {
          // HTML5-friendly SVG fallback (handles <foreignObject> containing HTML void tags like <br>/<img> or HTML entities)
          const openNameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(trimmed);
          if (!openNameMatch) {
            return { ok: false, parsePending: true, error: "Invalid SVG syntax — waiting for valid tag" };
          }
          const tagName = openNameMatch[1];
          const isSelfClose = /\/\s*>$/.test(trimmed);
          if (!isSelfClose) {
            const closeTagRe = new RegExp(
              "</" + tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*>$",
              "i"
            );
            if (!closeTagRe.test(trimmed)) {
              return { ok: false, parsePending: true, error: "Waiting for </" + tagName + ">" };
            }
          }
          const tpl = document.createElement("template");
          tpl.innerHTML = "<svg>" + trimmed + "</svg>";
          const wrapSvg = tpl.content.firstElementChild;
          if (!wrapSvg || wrapSvg.children.length !== 1) {
            return {
              ok: false,
              parsePending: true,
              error: "Invalid SVG syntax — waiting for single root element",
            };
          }
          rootCandidate = wrapSvg.children[0];
        }

        if (!skipXssCheck) {
          const xssErr = validateSafeFragmentTree(rootCandidate);
          if (xssErr) return { ok: false, error: xssErr };
        }
        return { ok: true, element: rootCandidate };
      }

      // Guard against obviously unclosed opening tag before swapping
      const openNameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(trimmed);
      if (!openNameMatch) {
        return { ok: false, parsePending: true, error: "Waiting for valid tag name…" };
      }
      const tagName = openNameMatch[1].toLowerCase();
      if (tagName === "html" || tagName === "body" || tagName === "head") {
        return { ok: false, error: "Cannot replace <" + tagName + "> root element via Outer HTML" };
      }
      const voidSet = {
        area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1,
        input: 1, link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1,
      };
      const isSelfClose = /\/\s*>$/.test(trimmed) || Boolean(voidSet[tagName]);
      if (!isSelfClose) {
        const closeTagRe = new RegExp("</" + tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*>$", "i");
        if (!closeTagRe.test(trimmed)) {
          return { ok: false, parsePending: true, error: "Waiting for </" + tagName + ">" };
        }
      }

      const tpl = document.createElement("template");
      tpl.innerHTML = trimmed;
      const children = tpl.content.children;
      if (!children || children.length !== 1) {
        return { ok: false, parsePending: true, error: "Outer HTML must resolve to 1 root element" };
      }
      const el = children[0];
      if (!skipXssCheck) {
        const xssErr = validateSafeFragmentTree(el);
        if (xssErr) return { ok: false, error: xssErr };
      }
      return { ok: true, element: el };
    } catch (err) {
      return { ok: false, parsePending: true, error: String(err && err.message ? err.message : err) };
    }
  }

  function resolveEditableTarget(selector) {
    const sel = typeof selector === "string" ? selector.trim() : "";
    if (selectedEl && selectedEl.isConnected) {
      if (!sel) return selectedEl;
      try {
        if (buildUniqueSelector(selectedEl) === sel) return selectedEl;
      } catch (_) {
        // ignore
      }
      const snap = originalSnapshots.get(selectedEl);
      if (snap && (snap.origSelector === sel || (snap.knownSelectors && snap.knownSelectors.has(sel)))) {
        return selectedEl;
      }
      // If selector resolves to selectedEl itself (e.g. equivalent selector), accept it;
      // otherwise reject mismatch so stale debounced edits never overwrite a newly selected element.
      try {
        const matched = document.querySelector(sel);
        if (matched === selectedEl) return selectedEl;
      } catch (_) {
        // ignore
      }
      return null;
    }
    if (sel) {
      try {
        const found = document.querySelector(sel);
        if (found && !isBridgeNode(found)) {
          selectedEl = found;
          return found;
        }
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function isStrokedOnlySvg(el) {
    if (!isSvgElement(el) || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "line") return true;
    let cs;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {
      return false;
    }
    if (!cs) return false;
    const hasFill = isSvgPaintVisible(cs.fill, cs.fillOpacity);
    const strokeW = parseFloat(cs.strokeWidth);
    const hasStroke =
      isSvgPaintVisible(cs.stroke, cs.strokeOpacity) &&
      (!Number.isFinite(strokeW) || strokeW > 0);
    return !hasFill && hasStroke;
  }

  function handleMutateElement(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const el = resolveEditableTarget(p.selector);
    if (!el) {
      post("bridge:element-mutated", {
        ok: false,
        requestId: p.requestId || null,
        error: "Target element is no longer selected or in the document",
      });
      return;
    }

    const snap = ensureElementSnapshot(el);

    // Branch A: Outer HTML live replacement
    if (typeof p.outerHtml === "string") {
      if (el === document.body || el === document.documentElement) {
        post("bridge:element-mutated", {
          ok: false,
          requestId: p.requestId || null,
          error: "Cannot replace <" + el.tagName.toLowerCase() + "> root element via Outer HTML",
        });
        return;
      }
      const parsed = parseSingleElementFragment(p.outerHtml, isSvgElement(el), false);
      if (!parsed.ok) {
        post("bridge:element-mutated", {
          ok: false,
          parsePending: Boolean(parsed.parsePending),
          requestId: p.requestId || null,
          error: parsed.error || "Invalid Outer HTML",
        });
        return;
      }
      const nextEl = parsed.element;
      try {
        el.replaceWith(nextEl);
      } catch (err) {
        post("bridge:element-mutated", {
          ok: false,
          requestId: p.requestId || null,
          error: "Failed to replace element: " + String(err && err.message ? err.message : err),
        });
        return;
      }
      snap.structuralReplace = true;
      originalSnapshots.set(nextEl, snap);
      if (Array.isArray(lastHitStack)) {
        const idx = lastHitStack.indexOf(el);
        if (idx !== -1) lastHitStack[idx] = nextEl;
      }
      selectedEl = nextEl;
      const nextSel = buildUniqueSelector(nextEl);
      if (nextSel && snap.knownSelectors) snap.knownSelectors.add(nextSel);
      if (selectedBox && inspectEnabled) {
        positionBox(selectedBox, nextEl);
      }
      const record = buildDomInspectPayload(nextEl, lastHitStack);
      post("bridge:element-mutated", {
        ok: true,
        source: "outerHtml",
        requestId: p.requestId || null,
        isDirty: true,
        origOuterHtml: snap.origOuterHtml,
        currentOuterHtml: nextEl.outerHTML || "",
        record,
      });
      return;
    }

    // Branch B: Style & Text live mutation (Universal safe CSS via CSS.supports)
    let autoDisplay = null;
    let autoFill = null;
    let autoStroke = null;
    let rejectedProp = null;
    if (p.style && typeof p.style === "object") {
      const isSvg = isSvgElement(el);
      const svgStrokedOnly = isSvg ? isStrokedOnlySvg(el) : false;
      const keys = Object.keys(p.style);
      for (let i = 0; i < keys.length; i++) {
        const rawKey = String(keys[i] || "").trim();
        const kebab = rawKey.startsWith("--") ? rawKey : camelToKebabCss(rawKey);
        const val = p.style[keys[i]] == null ? "" : String(p.style[keys[i]]).trim();
        if (!isSafeCssMutation(kebab, val)) {
          rejectedProp = kebab || rawKey;
          continue;
        }
        if ((kebab === "width" || kebab === "height") && val && !isSvg) {
          try {
            if (window.getComputedStyle(el).display === "inline") {
              el.style.setProperty("display", "inline-block");
              autoDisplay = "inline-block";
            }
          } catch (_) {
            // ignore
          }
        }
        if (isSvg && kebab === "color") {
          if (svgStrokedOnly) {
            if (val) {
              el.style.setProperty("stroke", val);
              autoStroke = val;
            } else {
              el.style.removeProperty("stroke");
              autoStroke = "";
            }
          } else {
            if (val) {
              el.style.setProperty("color", val);
              el.style.setProperty("fill", val);
              autoFill = val;
            } else {
              el.style.removeProperty("color");
              el.style.removeProperty("fill");
              autoFill = "";
            }
          }
          continue;
        }
        if (val) {
          el.style.setProperty(kebab, val);
        } else {
          el.style.removeProperty(kebab);
        }
      }
    }

    let replacedChildren = false;
    if (typeof p.text === "string") {
      const caps = analyzeTextEditability(el);
      if (!caps.textEditable) {
        post("bridge:element-mutated", {
          ok: false,
          requestId: p.requestId || null,
          error: "Container has layout child elements — edit via Outer HTML",
        });
        return;
      }
      const wsMode = isPreformattedWhiteSpace(el);
      replacedChildren =
        Boolean(el.children && el.children.length > 0) ||
        (!isSvgElement(el) && wsMode !== "pre" && p.text.indexOf("\n") !== -1);
      snap.childrenMutated = true;
      if (isSvgElement(el) || wsMode === "pre") {
        el.textContent = p.text;
      } else if (p.text.indexOf("\n") !== -1) {
        const lines = p.text.split(/\r?\n/);
        el.textContent = "";
        const frag = document.createDocumentFragment();
        for (let i = 0; i < lines.length; i++) {
          if (i > 0) frag.appendChild(document.createElement("br"));
          if (lines[i].length > 0) frag.appendChild(document.createTextNode(lines[i]));
        }
        el.appendChild(frag);
      } else {
        el.textContent = p.text;
      }
    }

    if (p.style && typeof p.style === "object" && Object.keys(p.style).length > 0 && rejectedProp && typeof p.text !== "string") {
      const anyApplied = Object.keys(p.style).some((k) => {
        const kb = String(k).trim().startsWith("--") ? String(k).trim() : camelToKebabCss(k);
        const v = p.style[k] == null ? "" : String(p.style[k]).trim();
        return isSafeCssMutation(kb, v);
      });
      if (!anyApplied) {
        post("bridge:element-mutated", {
          ok: false,
          source: "style",
          rejectedProp,
          requestId: p.requestId || null,
          error: `Unsupported or unsafe CSS property/value: ${rejectedProp}`,
        });
        return;
      }
    }

    if (selectedBox && inspectEnabled) {
      positionBox(selectedBox, el);
    }
    const record = buildDomInspectPayload(el, lastHitStack);
    post("bridge:element-mutated", {
      ok: true,
      source: typeof p.text === "string" ? "text" : "style",
      requestId: p.requestId || null,
      isDirty: true,
      autoDisplay,
      autoFill,
      autoStroke,
      replacedChildren,
      origOuterHtml: snap.origOuterHtml,
      currentOuterHtml: el.outerHTML || "",
      record,
    });
  }

  function handleResetElement(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const el = resolveEditableTarget(p.selector);
    if (!el) {
      post("bridge:element-mutated", {
        ok: false,
        reset: true,
        error: "No selected element",
      });
      return;
    }
    const snap = originalSnapshots.get(el);
    if (!snap) {
      post("bridge:element-mutated", {
        ok: false,
        reset: true,
        isDirty: false,
        error: "Original snapshot unavailable — element was not edited or was replaced by page script",
      });
      return;
    }

    let restoredEl = el;
    if (!snap.structuralReplace) {
      // Restore in-place so live JS references (e.g. cached motion stage scenes), event listeners,
      // and child element state are never detached or destroyed!
      if (snap.origStyleAttr === null) el.removeAttribute("style");
      else el.setAttribute("style", snap.origStyleAttr);

      if (snap.childrenMutated) {
        if (snap.isSvg) {
          const parsedSvg = parseSingleElementFragment(snap.origOuterHtml, true, true);
          if (parsedSvg.ok && parsedSvg.element) {
            try {
              el.replaceChildren.apply(el, Array.from(parsedSvg.element.childNodes));
            } catch (_) {
              el.textContent = snap.origText;
            }
          } else {
            el.textContent = snap.origText;
          }
        } else {
          try {
            el.innerHTML = snap.origInnerHtml;
          } catch (_) {
            el.textContent = snap.origText;
          }
        }
      }
    } else {
      // Node was replaced via Outer HTML; reconstruct original node from snapshot
      const parsed = parseSingleElementFragment(snap.origOuterHtml, snap.isSvg, true);
      if (parsed.ok && parsed.element) {
        try {
          el.replaceWith(parsed.element);
          restoredEl = parsed.element;
        } catch (_) {
          if (snap.origStyleAttr === null) el.removeAttribute("style");
          else el.setAttribute("style", snap.origStyleAttr);
          try {
            el.innerHTML = snap.origInnerHtml;
          } catch (_e) {
            el.textContent = snap.origText;
          }
        }
      } else {
        if (snap.origStyleAttr === null) el.removeAttribute("style");
        else el.setAttribute("style", snap.origStyleAttr);
        try {
          el.innerHTML = snap.origInnerHtml;
        } catch (_) {
          el.textContent = snap.origText;
        }
      }
    }

    if (restoredEl !== el && Array.isArray(lastHitStack)) {
      const idx = lastHitStack.indexOf(el);
      if (idx !== -1) lastHitStack[idx] = restoredEl;
    }
    originalSnapshots.delete(el);
    originalSnapshots.delete(restoredEl);
    selectedEl = restoredEl;
    if (selectedBox && inspectEnabled) {
      positionBox(selectedBox, restoredEl);
    }
    post("bridge:element-mutated", {
      ok: true,
      reset: true,
      isDirty: false,
      origOuterHtml: snap.origOuterHtml,
      currentOuterHtml: restoredEl.outerHTML || "",
      record: buildDomInspectPayload(restoredEl, lastHitStack),
    });
  }

  function onInspectPointerMove(ev) {
    if (!inspectEnabled) return;
    pendingPointer = { x: ev.clientX, y: ev.clientY };
    if (hoverRafId) return;
    hoverRafId = window.requestAnimationFrame(() => {
      hoverRafId = 0;
      if (!inspectEnabled || !pendingPointer) return;
      const pt = pendingPointer;
      pendingPointer = null;
      const target = pickInspectTarget(pt.x, pt.y);
      if (!target) {
        if (hoverBox) hoverBox.style.display = "none";
        if (lastHoverEl !== null) {
          lastHoverEl = null;
          post("bridge:hover", null);
        }
        return;
      }
      positionBox(hoverBox, target);
      if (target !== lastHoverEl) {
        lastHoverEl = target;
        post("bridge:hover", buildHoverInspectPayload(target));
      }
    });
  }

  function onInspectPointerDown(ev) {
    if (!inspectEnabled) return;
    ev.preventDefault();
    ev.stopPropagation();
  }

  function onInspectClick(ev) {
    if (!inspectEnabled) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const target = pickInspectTarget(ev.clientX, ev.clientY);
    if (!target) return;
    const hitStack = collectClickHitStack(ev.clientX, ev.clientY, target);
    lastHitStack = hitStack;
    selectedEl = target;
    positionBox(selectedBox, target);
    post("bridge:select", buildDomInspectPayload(target, hitStack));
  }

  function onInspectPointerLeave() {
    if (!inspectEnabled) return;
    if (hoverBox) hoverBox.style.display = "none";
    if (lastHoverEl !== null) {
      lastHoverEl = null;
      post("bridge:hover", null);
    }
  }

  function onViewportChange() {
    if (!inspectEnabled) return;
    if (!selectedEl && !lastHoverEl) return;
    if (scrollRafId) return;
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = 0;
      refreshSelectedHighlight();
      if (hoverBox && lastHoverEl && lastHoverEl.isConnected) {
        positionBox(hoverBox, lastHoverEl);
      } else if (hoverBox && !lastHoverEl) {
        hoverBox.style.display = "none";
        hoverBox.textContent = "";
      }
    });
  }

  function onPageScroll() {
    if (!port || !readySent) return;
    if (pageScrollTimer) return;
    pageScrollTimer = setTimeout(() => {
      pageScrollTimer = 0;
      post("bridge:scroll", {
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
      });
    }, 120);
  }
  window.addEventListener("scroll", onPageScroll, { passive: true });

  function setInspectEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === inspectEnabled) return;
    inspectEnabled = next;

    const root = document.documentElement;
    if (inspectEnabled) {
      ensureInspectorStyle();
      ensureOverlayHost();
      if (root) root.setAttribute("data-hlp-inspect", "1");
      document.addEventListener("pointermove", onInspectPointerMove, true);
      window.addEventListener("pointerdown", onInspectPointerDown, true);
      window.addEventListener("mousedown", onInspectPointerDown, true);
      window.addEventListener("click", onInspectClick, true);
      if (root) root.addEventListener("pointerleave", onInspectPointerLeave);
      window.addEventListener("scroll", onViewportChange, true);
      window.addEventListener("resize", onViewportChange);
    } else {
      if (root) root.removeAttribute("data-hlp-inspect");
      document.removeEventListener("pointermove", onInspectPointerMove, true);
      window.removeEventListener("pointerdown", onInspectPointerDown, true);
      window.removeEventListener("mousedown", onInspectPointerDown, true);
      window.removeEventListener("click", onInspectClick, true);
      if (root) root.removeEventListener("pointerleave", onInspectPointerLeave);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange);
      if (hoverRafId) {
        window.cancelAnimationFrame(hoverRafId);
        hoverRafId = 0;
      }
      if (scrollRafId) {
        window.cancelAnimationFrame(scrollRafId);
        scrollRafId = 0;
      }
      pendingPointer = null;
      lastHoverEl = null;
      lastHitStack = null;
      selectedEl = null;
      if (hoverBox) {
        hoverBox.style.display = "none";
        hoverBox.textContent = "";
      }
      if (selectedBox) {
        selectedBox.style.display = "none";
        selectedBox.textContent = "";
      }
    }
  }

  function setSvgBackdrop(mode) {
    if (mode !== "light" && mode !== "checker" && mode !== "dark") return;
    if (document.documentElement && document.documentElement.dataset) {
      document.documentElement.dataset.hlpSvgBg = mode;
      if (document.documentElement.hasAttribute("data-svg-backdrop")) {
        document.documentElement.dataset.svgBackdrop = mode;
      }
    }
    if (document.body && document.body.dataset && document.body.hasAttribute("data-svg-backdrop")) {
      document.body.dataset.svgBackdrop = mode;
    }
  }

  // ---------------------------------------------------------------------------
  // 7. Same-Origin SSE Live-Reload & CSS Hot-Swap (D-04, D-07, D-13)
  // ---------------------------------------------------------------------------
  function currentStateSnapshot() {
    return {
      scrollX: Math.round(window.scrollX || 0),
      scrollY: Math.round(window.scrollY || 0),
      frame: lastSeek ? lastSeek.frame : null,
      fps: lastSeek ? lastSeek.fps : null,
    };
  }

  function normalizeRelPath(p) {
    return String(p || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
  }

  function emitInspectRefreshIfSelected() {
    if (selectedEl && selectedEl.isConnected) {
      post("bridge:inspect-refresh", {
        record: buildDomInspectPayload(selectedEl, lastHitStack),
      });
    }
  }

  function hotSwapStylesheets(relPath, changedAt) {
    const links = Array.from(
      document.querySelectorAll(
        'link[rel~="stylesheet"]:not([data-hlp-bridge]):not([data-hlp-pending])'
      )
    );
    if (links.length === 0) return false;

    const normTarget = normalizeRelPath(relPath);
    const version = String(changedAt || Date.now());
    const matched = [];

    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (!link.href) continue;
      let parsed;
      try {
        parsed = new URL(link.href, window.location.href);
      } catch (_) {
        continue;
      }
      if (parsed.origin !== window.location.origin) continue;

      if (!normTarget) {
        matched.push({ link, parsed });
      } else {
        let decodedPath = parsed.pathname;
        try {
          decodedPath = decodeURIComponent(parsed.pathname);
        } catch (_) {
          decodedPath = parsed.pathname;
        }
        const pathNorm = decodedPath.replace(/\\/g, "/");
        if (
          pathNorm.endsWith("/" + normTarget) ||
          pathNorm === "/" + normTarget ||
          pathNorm.endsWith("/" + normTarget.split("/").pop())
        ) {
          matched.push({ link, parsed });
        }
      }
    }

    // If relPath didn't match a specific link (e.g. imported partial), fall back to swapping all same-origin links
    if (matched.length === 0) {
      for (let i = 0; i < links.length; i++) {
        const link = links[i];
        if (!link.href) continue;
        try {
          const parsed = new URL(link.href, window.location.href);
          if (parsed.origin === window.location.origin) {
            matched.push({ link, parsed });
          }
        } catch (_) {
          continue;
        }
      }
    }

    if (matched.length === 0) return false;

    let remaining = matched.length;
    let notified = false;
    function markDone() {
      remaining--;
      if (remaining <= 0 && !notified) {
        notified = true;
        refreshSelectedHighlight();
        emitInspectRefreshIfSelected();
        post(
          "bridge:file-changed",
          Object.assign(
            {
              action: "css-swapped",
              kind: "css",
              relPath: relPath || "",
              changedAt: changedAt || Date.now(),
            },
            currentStateSnapshot()
          )
        );
      }
    }

    for (let i = 0; i < matched.length; i++) {
      const item = matched[i];
      const oldLink = item.link;

      // Cancel any superseded in-flight clone for this link so rapid consecutive saves never duplicate <link> tags
      const prevSwap = activeLinkSwaps.get(oldLink);
      if (prevSwap && typeof prevSwap.cancel === "function") {
        prevSwap.cancel();
      }

      const nextUrl = new URL(item.parsed.href);
      nextUrl.searchParams.set("hlp_v", version);

      const newLink = oldLink.cloneNode(true);
      newLink.setAttribute("data-hlp-pending", "1");
      newLink.href = nextUrl.href;

      let swapped = false;
      let cancelled = false;
      const finalizeSwap = () => {
        if (swapped || cancelled) return;
        swapped = true;
        clearTimeout(fallbackTimer);
        activeLinkSwaps.delete(oldLink);
        newLink.removeAttribute("data-hlp-pending");
        if (oldLink.parentNode) {
          try {
            oldLink.parentNode.removeChild(oldLink);
          } catch (_) {
            // Already removed.
          }
        }
        markDone();
      };

      const cancelSwap = () => {
        if (swapped || cancelled) return;
        cancelled = true;
        clearTimeout(fallbackTimer);
        newLink.removeEventListener("load", finalizeSwap);
        newLink.removeEventListener("error", finalizeSwap);
        if (newLink.parentNode) {
          try {
            newLink.parentNode.removeChild(newLink);
          } catch (_) {
            // ignore
          }
        }
      };

      const fallbackTimer = setTimeout(finalizeSwap, 1500);
      activeLinkSwaps.set(oldLink, { cancel: cancelSwap });
      newLink.addEventListener("load", finalizeSwap, { once: true });
      newLink.addEventListener("error", finalizeSwap, { once: true });

      if (oldLink.parentNode) {
        oldLink.parentNode.insertBefore(newLink, oldLink.nextSibling);
      } else {
        clearTimeout(fallbackTimer);
        activeLinkSwaps.delete(oldLink);
        markDone();
      }
    }

    return true;
  }

  function handleSseChange(rawData) {
    let data;
    try {
      data = JSON.parse(rawData);
    } catch (_) {
      return;
    }
    if (!data || typeof data !== "object") return;

    const kind = String(data.kind || "html");
    const relPath = String(data.relPath || "");
    const changedAt = data.changedAt || Date.now();

    if (kind === "css") {
      if (hotSwapStylesheets(relPath, changedAt)) {
        return;
      }
      // No <link rel="stylesheet"> to swap (e.g. CSS @import inside <style>)
      post(
        "bridge:file-changed",
        Object.assign(
          { action: "reload-needed", kind, relPath, changedAt },
          currentStateSnapshot()
        )
      );
      if (!port && window.parent === window) window.location.reload();
      return;
    }

    if (kind === "style-inline" && Array.isArray(data.styles)) {
      const styleNodes = Array.from(
        document.querySelectorAll("style:not([data-hlp-bridge])")
      );
      if (styleNodes.length === data.styles.length) {
        for (let i = 0; i < styleNodes.length; i++) {
          styleNodes[i].textContent = String(data.styles[i] ?? "");
        }
        refreshSelectedHighlight();
        emitInspectRefreshIfSelected();
        post(
          "bridge:file-changed",
          Object.assign(
            { action: "style-patched", kind, relPath, changedAt },
            currentStateSnapshot()
          )
        );
        return;
      }
      post(
        "bridge:file-changed",
        Object.assign(
          { action: "reload-needed", kind, relPath, changedAt },
          currentStateSnapshot()
        )
      );
      if (!port && window.parent === window) window.location.reload();
      return;
    }

    post(
      "bridge:file-changed",
      Object.assign(
        { action: "reload-needed", kind, relPath, changedAt },
        currentStateSnapshot()
      )
    );
    if (!port && window.parent === window) window.location.reload();
  }

  function closeSse() {
    if (!eventSource) return;
    try {
      eventSource.close();
    } catch (_) {
      // Ignore close errors.
    }
    eventSource = null;
  }

  function openSse() {
    if (!liveReloadEnabled || ssePausedByServer || !SSE_URL) return;
    if (document.visibilityState === "hidden") return;
    if (eventSource) return;

    try {
      const es = new EventSource(SSE_URL);
      eventSource = es;

      es.addEventListener("change", (ev) => {
        if (es !== eventSource) return;
        handleSseChange(ev.data);
      });

      es.addEventListener("hlp-paused", () => {
        if (es !== eventSource) return;
        ssePausedByServer = true;
        closeSse();
        post(
          "bridge:file-changed",
          Object.assign(
            {
              action: "sse-paused",
              kind: "paused",
              relPath: "",
              changedAt: Date.now(),
            },
            currentStateSnapshot()
          )
        );
      });

      es.addEventListener("error", () => {
        if (es !== eventSource) return;
        if (ssePausedByServer || !liveReloadEnabled || es.readyState === 2) {
          closeSse();
        }
      });
    } catch (_) {
      // Graceful degradation under user CSP (e.g. connect-src 'none').
      eventSource = null;
    }
  }

  function setLiveReload(enabled) {
    liveReloadEnabled = Boolean(enabled);
    if (liveReloadEnabled) {
      ssePausedByServer = false;
      openSse();
    } else {
      closeSse();
    }
  }

  function cleanupBridgeLifecycle() {
    closeSse();
    clearMotionProbeTimers();
    if (hoverRafId) {
      window.cancelAnimationFrame(hoverRafId);
      hoverRafId = 0;
    }
    if (scrollRafId) {
      window.cancelAnimationFrame(scrollRafId);
      scrollRafId = 0;
    }
    if (pageScrollTimer) {
      clearTimeout(pageScrollTimer);
      pageScrollTimer = 0;
    }
    if (port) {
      try {
        port.onmessage = null;
        port.close();
      } catch (_) {
        // Ignore close errors.
      }
      port = null;
    }
  }

  window.addEventListener("pagehide", cleanupBridgeLifecycle);
  window.addEventListener("beforeunload", cleanupBridgeLifecycle);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      closeSse();
    } else if (liveReloadEnabled && !ssePausedByServer) {
      openSse();
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Inverted MessageChannel Handshake & Command Dispatch (D-05)
  // ---------------------------------------------------------------------------
  function onDomReadyMicrotask(fn) {
    if (document.readyState !== "loading") {
      Promise.resolve().then(fn);
      return;
    }
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        Promise.resolve().then(fn);
      },
      { once: true }
    );
  }

  function emitReady(activePort) {
    if (!activePort || activePort !== port) return;
    const hasSeek = typeof window.seekToFrame === "function";
    if (hasSeek) {
      motionDetected = true;
      clearMotionProbeTimers();
    } else {
      scheduleMotionProbes();
    }

    const runtimeMeta = extractRuntimeMeta();
    const metrics = detectStageMetrics(hasSeek);
    const snapshot = currentStateSnapshot();

    readySent = true;
    post("bridge:ready", {
      sid: SID,
      kind: KIND,
      title: document.title || "",
      url: window.location.href,
      readyState: document.readyState,
      naturalWidth: metrics.naturalWidth,
      naturalHeight: metrics.naturalHeight,
      fixedStageSize: metrics.fixedStageSize,
      hasSeekToFrame: hasSeek,
      runtimeMeta,
      earlyErrors: earlyErrors.slice(),
      scrollX: snapshot.scrollX,
      scrollY: snapshot.scrollY,
      inspect: inspectEnabled,
      liveReload: liveReloadEnabled,
    });
  }

  function onPortMessage(ev) {
    const msg = ev ? ev.data : null;
    if (!msg || typeof msg !== "object" || msg.channel !== CHANNEL) return;
    const type = msg.type;
    const payload = msg.payload || {};

    switch (type) {
      case "bridge:viewport-scale": {
        currentScale = normalizeScale(
          typeof payload === "number" ? payload : payload.scale
        );
        updateOverlayBorderWidths();
        break;
      }
      case "bridge:inspect-mode": {
        const flag =
          typeof payload === "boolean"
            ? payload
            : typeof payload.enabled === "boolean"
              ? payload.enabled
              : Boolean(payload.inspect);
        setInspectEnabled(flag);
        break;
      }
      case "bridge:clear-selection": {
        selectedEl = null;
        lastHitStack = null;
        if (selectedBox) {
          selectedBox.style.display = "none";
          selectedBox.textContent = "";
        }
        break;
      }
      case "bridge:select-selector": {
        const sel = payload && typeof payload.selector === "string" ? payload.selector.trim() : "";
        if (!sel) break;
        try {
          const found = document.querySelector(sel);
          if (found && found.nodeType === 1 && !isBridgeNode(found)) {
            selectedEl = found;
            const preservedStack =
              Array.isArray(lastHitStack) && lastHitStack.includes(found)
                ? lastHitStack.filter((n) => n && n.isConnected)
                : null;
            if (!preservedStack) lastHitStack = null;
            if (inspectEnabled) {
              ensureOverlayHost();
              positionBox(selectedBox, found);
            }
            post("bridge:select", buildDomInspectPayload(found, preservedStack));
          }
        } catch (_) {
          // Ignore invalid selector
        }
        break;
      }
      case "bridge:hover-selector": {
        const sel = payload && typeof payload.selector === "string" ? payload.selector.trim() : "";
        if (!sel) {
          lastHoverEl = null;
          if (hoverBox) {
            hoverBox.style.display = "none";
            hoverBox.textContent = "";
          }
          break;
        }
        try {
          const found = document.querySelector(sel);
          if (found && found.nodeType === 1 && !isBridgeNode(found)) {
            lastHoverEl = found;
            ensureOverlayHost();
            positionBox(hoverBox, found);
          }
        } catch (_) {
          // Ignore invalid selector
        }
        break;
      }
      case "bridge:mutate-element": {
        handleMutateElement(payload);
        break;
      }
      case "bridge:reset-element": {
        handleResetElement(payload);
        break;
      }
      case "bridge:motion-seek": {
        const reqFrame = Number.isFinite(Number(payload.frame)) ? Number(payload.frame) : 0;
        const reqFps =
          Number.isFinite(Number(payload.fps)) && Number(payload.fps) > 0
            ? Number(payload.fps)
            : (lastSeek && lastSeek.fps) || extractRuntimeMeta().fps || 30;
        if (
          lastSeek &&
          lastSeek.frame === reqFrame &&
          lastSeek.fps === reqFps &&
          Date.now() - lastRestoreSeekAt < 1000
        ) {
          // Ignore redundant echo right after late restore seek so document.fonts.ready re-seek stays active
          break;
        }
        seekGen++;
        seekMotion(payload.frame, payload.fps);
        break;
      }
      case "bridge:restore-state": {
        handleRestoreState(payload);
        break;
      }
      case "bridge:live-toggle": {
        const flag =
          typeof payload === "boolean" ? payload : Boolean(payload.enabled);
        setLiveReload(flag);
        break;
      }
      case "bridge:svg-backdrop": {
        if (KIND === "svg" || typeof payload.mode === "string") {
          setSvgBackdrop(payload.mode);
        }
        break;
      }
      default:
        break;
    }
  }

  window.addEventListener("message", (ev) => {
    if (!ev || window.parent === window || ev.source !== window.parent) return;
    const data = ev.data;
    if (!data || typeof data !== "object") return;
    if (data.channel !== CHANNEL || data.type !== "hlp:init") return;
    if (!NONCE || data.nonce !== NONCE) return;
    if (!ev.ports || !ev.ports[0]) return;

    // Close any previous MessagePort cleanly
    if (port) {
      try {
        port.onmessage = null;
        port.close();
      } catch (_) {
        // Ignore close errors.
      }
    }

    const nextPort = ev.ports[0];
    port = nextPort;
    readySent = false;
    motionNotifiedAfterReady = false;

    nextPort.onmessage = onPortMessage;
    nextPort.start();

    currentScale = normalizeScale(data.scale || 1);
    updateOverlayBorderWidths();

    if (typeof data.inspect === "boolean") {
      setInspectEnabled(data.inspect);
    }
    if (KIND === "svg" && typeof data.svgBackdrop === "string") {
      setSvgBackdrop(data.svgBackdrop);
    }
    setLiveReload(data.liveReload === true);

    onDomReadyMicrotask(() => {
      emitReady(nextPort);
    });
  });

  // Standalone top-level fallback (no parent shell to send hlp:init): honor data-hlp-live="1"
  if (window.parent === window && INITIAL_LIVE_ATTR === "1") {
    onDomReadyMicrotask(() => {
      if (!port && !liveReloadEnabled) {
        setLiveReload(true);
      }
    });
  }
})();
