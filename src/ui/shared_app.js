import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const BRIDGE_CHANNEL = "hlp-bridge/v1";

const VIEWPORT_PRESETS = {
  fit: { id: "fit", label: "Fit", w: null, h: null },
  desktop: { id: "desktop", label: "Desk", w: 1440, h: 900 },
  "16:9": { id: "16:9", label: "16:9", w: 1920, h: 1080 },
  "9:16": { id: "9:16", label: "9:16", w: 1080, h: 1920 },
  "1:1": { id: "1:1", label: "1:1", w: 1080, h: 1080 },
};

const SVG_BACKDROPS = ["checker", "light", "dark"];
const AUX_PANE_RESULT_SCHEMA = z
  .object({ isError: z.boolean().optional() })
  .passthrough();

function escHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function formatNum(n, digits = 0) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  return digits > 0 ? num.toFixed(digits) : String(Math.round(num));
}

function padFrame(n, width) {
  const s = String(Math.max(0, Math.round(Number(n) || 0)));
  return s.padStart(Math.max(4, width), "0");
}

function normalizePreset(v) {
  if (!v) return null;
  const s = String(v).trim().toLowerCase();
  if (s === "fit" || s === "auto") return "fit";
  if (s === "desktop" || s === "desk" || s === "1440x900") return "desktop";
  if (s === "16:9" || s === "16x9" || s === "1920x1080") return "16:9";
  if (s === "9:16" || s === "9x16" || s === "1080x1920") return "9:16";
  if (s === "1:1" || s === "1x1" || s === "1080x1080") return "1:1";
  return null;
}

function withCacheBust(rawUrl) {
  try {
    const u = new URL(rawUrl, window.location.href);
    u.searchParams.set("_r", String(Date.now()));
    return u.toString();
  } catch {
    const sep = rawUrl.includes("?") ? "&" : "?";
    return `${rawUrl}${sep}_r=${Date.now()}`;
  }
}

function parseRgbOrHex(raw, fallbackHex) {
  const s = String(raw || "").trim();
  let r = null;
  let g = null;
  let b = null;

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
  if (rgbMatch) {
    r = clamp(Math.round(Number(rgbMatch[1])), 0, 255);
    g = clamp(Math.round(Number(rgbMatch[2])), 0, 255);
    b = clamp(Math.round(Number(rgbMatch[3])), 0, 255);
  } else {
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (hexMatch) {
      let h = hexMatch[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
    }
  }

  if (r === null || g === null || b === null) {
    return { hex: s || fallbackHex, lum: null };
  }
  const hex =
    "#" +
    [r, g, b]
      .map((ch) => ch.toString(16).padStart(2, "0").toUpperCase())
      .join("");
  const lin = (c8) => {
    const u = c8 / 255;
    return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return { hex, lum };
}

function normalizeInspectRecord(msg) {
  if (!msg || typeof msg !== "object") return null;
  const rect = msg.boundingBox || msg.rect || msg.box || msg.bounds || {};
  const typo = msg.typography || msg.font || {};
  const c = msg.contrast || msg.colors || {};
  const ratioRaw = c.ratio ?? msg.contrastRatio ?? msg.cr;
  const ratio = Number.isFinite(Number(ratioRaw)) ? Number(ratioRaw) : null;
  const rawLevel = String(
    c.level || c.grade || msg.wcagLevel || msg.wcag || ""
  ).trim();
  const level =
    rawLevel ||
    (ratio == null
      ? "N/A"
      : ratio >= 7
        ? "AAA"
        : ratio >= 4.5
          ? "AA"
          : ratio >= 3
            ? "AA-Large"
            : "FAIL");

  const fgParsed = parseRgbOrHex(
    c.fgHex ?? c.fg ?? msg.fgHex ?? msg.textFgHex ?? msg.effectiveColor ?? msg.color,
    "#000000"
  );
  const bgParsed = parseRgbOrHex(
    c.bgHex ?? c.bg ?? msg.bgHex ?? msg.textBgHex ?? msg.effectiveBg ?? msg.backgroundColor,
    "#FFFFFF"
  );

  return {
    tag: String(msg.tag || msg.tagName || "el").toLowerCase(),
    id: msg.id ? String(msg.id) : "",
    classes: Array.isArray(msg.classes)
      ? msg.classes
      : typeof msg.className === "string" && msg.className.trim()
        ? msg.className.trim().split(/\s+/)
        : [],
    selector: String(msg.selector || msg.cssSelector || msg.tag || "element"),
    x: Number(rect.x ?? msg.x ?? 0),
    y: Number(rect.y ?? msg.y ?? 0),
    width: Number(rect.width ?? rect.w ?? msg.width ?? 0),
    height: Number(rect.height ?? rect.h ?? msg.height ?? 0),
    fontSize: String(typo.fontSize ?? msg.fontSize ?? ""),
    lineHeight: String(typo.lineHeight ?? msg.lineHeight ?? ""),
    fontFamily: String(typo.fontFamily ?? msg.fontFamily ?? ""),
    fontWeight: String(typo.fontWeight ?? msg.fontWeight ?? ""),
    fgHex: fgParsed.hex,
    bgHex: bgParsed.hex,
    lFg: c.lFg ?? c.fgLuminance ?? msg.lFg ?? fgParsed.lum,
    lBg: c.lBg ?? c.bgLuminance ?? msg.lBg ?? bgParsed.lum,
    ratio,
    level,
    bgEstimated: Boolean(c.bgEstimated ?? msg.bgEstimated),
    textSnippet: String(msg.textSnippet ?? msg.text ?? "").trim(),
    textValue: String(msg.textValue ?? msg.textSnippet ?? msg.text ?? ""),
    textEditable:
      typeof msg.textEditable === "boolean"
        ? msg.textEditable
        : !Boolean(msg.hasElementChildren),
    hasInlineFormatting: Boolean(msg.hasInlineFormatting),
    fragmentCount: Number(msg.fragmentCount) || 1,
    outerHtml: String(
      msg.outerHtmlSnippet ?? msg.outerHtml ?? msg.outerHTML ?? msg.htmlSnippet ?? ""
    ).trim(),
    outerHtmlFull: String(
      msg.outerHtmlFull ?? msg.outerHtml ?? msg.outerHTML ?? msg.outerHtmlSnippet ?? ""
    ).trim(),
    hasElementChildren: Boolean(msg.hasElementChildren),
    isDirty: Boolean(msg.isDirty),
    boxShadow: String(msg.boxShadow || "none"),
    effects: Array.isArray(msg.effects)
      ? msg.effects
          .filter((ef) => ef && typeof ef.prop === "string" && ef.prop)
          .map((ef) => ({
            prop: String(ef.prop),
            value: String(ef.value ?? ""),
            offValue: ef.offValue === undefined ? "" : String(ef.offValue),
            source: ef.source === "inline" ? "inline" : "computed",
            meta: ef.meta && typeof ef.meta === "object" ? { ...ef.meta } : null,
          }))
      : [],
    ancestors: Array.isArray(msg.ancestors)
      ? msg.ancestors
          .filter((a) => a && typeof a.selector === "string" && a.selector)
          .map((a) => ({ selector: String(a.selector), label: String(a.label || a.selector) }))
      : [],
    layers: Array.isArray(msg.layers)
      ? msg.layers
          .filter((l) => l && typeof l.selector === "string" && l.selector)
          .map((l) => ({
            group: l.group === "stack" ? "stack" : "tree",
            depth: Number(l.depth) || 0,
            selector: String(l.selector),
            label: String(l.label || l.selector),
            tag: String(l.tag || ""),
            previewText: String(l.previewText || ""),
            current: Boolean(l.current),
          }))
      : [],
  };
}

function parsePxNumber(raw) {
  const m = /^-?\d+(?:\.\d+)?/.exec(String(raw ?? "").trim());
  return m ? m[0] : "";
}

function toValidHex6(raw, fallback = "#000000") {
  const s = String(raw || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    const h = s.slice(1);
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toUpperCase();
  }
  const parsed = parseRgbOrHex(s, fallback);
  return /^#[0-9a-f]{6}$/i.test(parsed.hex) ? parsed.hex.toUpperCase() : fallback;
}

function splitCssTopLevelCommas(raw) {
  const out = [];
  let depth = 0;
  let start = 0;
  const s = String(raw || "");
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 40) depth++;
    else if (ch === 41 && depth > 0) depth--;
    else if (ch === 44 && depth === 0) {
      const part = s.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function cleanShadowPx(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || Math.abs(num) < 0.05) return 0;
  return Math.round(num * 10) / 10;
}

let shadowColorCanvasCtx = null;

function resolveCssColorToHexAlpha(rawColor) {
  const token = String(rawColor || "").trim();
  if (!token) return null;
  try {
    if (!shadowColorCanvasCtx) {
      const c = document.createElement("canvas");
      c.width = 1;
      c.height = 1;
      shadowColorCanvasCtx = c.getContext("2d", { willReadFrequently: true });
    }
    const ctx = shadowColorCanvasCtx;
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    const sentinel = "rgb(1, 2, 3)";
    ctx.fillStyle = sentinel;
    const before = ctx.fillStyle;
    ctx.fillStyle = token;
    if (ctx.fillStyle === before && token.toLowerCase() !== sentinel) {
      return null;
    }
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    const hex =
      "#" +
      [d[0], d[1], d[2]]
        .map((ch) => ch.toString(16).padStart(2, "0").toUpperCase())
        .join("");
    return { hex, alpha: clamp(Math.round((d[3] / 255) * 100), 0, 100) };
  } catch {
    return null;
  }
}

function parseShadowColor(rawLayer) {
  const rgbaComma = /rgba?\(\s*([\d.]+%?)\s*,\s*([\d.]+%?)\s*,\s*([\d.]+%?)(?:\s*,\s*([\d.]+%?))?\s*\)/i.exec(rawLayer);
  const rgbaSpace = !rgbaComma
    ? /rgba?\(\s*([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+%?)(?:\s*\/\s*([\d.]+%?))?\s*\)/i.exec(rawLayer)
    : null;
  const rgbaM = rgbaComma || rgbaSpace;
  if (rgbaM) {
    const parseCh = (tok) => {
      const n = tok.endsWith("%") ? (parseFloat(tok) / 100) * 255 : Number(tok);
      return clamp(Math.round(Number.isFinite(n) ? n : 0), 0, 255);
    };
    const r = parseCh(rgbaM[1]);
    const g = parseCh(rgbaM[2]);
    const b = parseCh(rgbaM[3]);
    let a = 1;
    if (rgbaM[4] !== undefined) {
      a = rgbaM[4].endsWith("%") ? parseFloat(rgbaM[4]) / 100 : parseFloat(rgbaM[4]);
      if (!Number.isFinite(a)) a = 1;
    }
    const hex = "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0").toUpperCase()).join("");
    return { hex, alpha: clamp(Math.round(a * 100), 0, 100) };
  }

  const hexM = /#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b/i.exec(rawLayer);
  if (hexM) {
    const h = hexM[1];
    if (h.length === 4) {
      const hex = `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toUpperCase();
      const a = parseInt(h[3] + h[3], 16) / 255;
      return { hex, alpha: clamp(Math.round(a * 100), 0, 100) };
    }
    if (h.length === 8) {
      const hex = `#${h.slice(0, 6)}`.toUpperCase();
      const a = parseInt(h.slice(6, 8), 16) / 255;
      return { hex, alpha: clamp(Math.round(a * 100), 0, 100) };
    }
    return { hex: toValidHex6(hexM[0], "#0F172A"), alpha: 100 };
  }

  // CSS Color 4 functions (oklch, oklab, lab, lch, hsl, hwb, color, color-mix)
  const fnM = /(?:oklch|oklab|lab|lch|hsla?|hwb|color-mix|color)\((?:[^()]|\([^()]*\))*\)/i.exec(rawLayer);
  if (fnM) {
    const resolved = resolveCssColorToHexAlpha(fnM[0]);
    if (resolved) return resolved;
  }

  // Named CSS colors (e.g. black, rebeccapurple, transparent)
  const wordTokens = String(rawLayer || "").match(/\b[a-zA-Z]{3,}\b/g) || [];
  for (const word of wordTokens) {
    const lower = word.toLowerCase();
    if (lower === "inset" || lower === "none" || lower === "px") continue;
    if (lower === "transparent") return { hex: "#000000", alpha: 0 };
    const resolved = resolveCssColorToHexAlpha(word);
    if (resolved) return resolved;
  }

  return { hex: "#0F172A", alpha: 100 };
}

function stripCssFunctions(raw) {
  let s = String(raw || "");
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/[a-zA-Z-]+\([^()]*\)/g, " ");
    if (next === s) break;
    s = next;
  }
  return s;
}

function parseBoxShadowLayers(rawCss) {
  const s = String(rawCss || "").trim();
  if (!s || s === "none") return [];
  const parts = splitCssTopLevelCommas(s);
  const layers = [];
  for (const part of parts) {
    const inset = /\binset\b/i.test(part);
    const { hex, alpha } = parseShadowColor(part);
    const stripped = stripCssFunctions(part)
      .replace(/#[0-9a-f]{3,8}\b/gi, " ")
      .replace(/\binset\b/gi, " ");
    const nums = stripped.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:px)?/gi) || [];
    const x = cleanShadowPx(parseFloat(nums[0] ?? 0));
    const y = cleanShadowPx(parseFloat(nums[1] ?? 0));
    const blur = Math.max(0, cleanShadowPx(parseFloat(nums[2] ?? 0)));
    const spread = cleanShadowPx(parseFloat(nums[3] ?? 0));
    layers.push({ inset, x, y, blur, spread, hex, alpha });
  }
  return layers;
}

function serializeColorAlpha(hex, alphaPct = 100) {
  const hex6 = toValidHex6(hex, "#0F172A");
  const aPct = clamp(Math.round(Number(alphaPct ?? 100)), 0, 100);
  if (aPct >= 100) return hex6;
  const r = parseInt(hex6.slice(1, 3), 16);
  const g = parseInt(hex6.slice(3, 5), 16);
  const b = parseInt(hex6.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${Number((aPct / 100).toFixed(2))})`;
}

function serializeShadowLayers(layers, hasSpread = true) {
  if (!Array.isArray(layers) || layers.length === 0) return "none";
  return layers
    .map((l) => {
      const x = cleanShadowPx(l.x);
      const y = cleanShadowPx(l.y);
      const blur = Math.max(0, cleanShadowPx(l.blur));
      const colorStr = serializeColorAlpha(l.hex, l.alpha);
      if (!hasSpread) {
        return `${x}px ${y}px ${blur}px ${colorStr}`;
      }
      const spread = cleanShadowPx(l.spread);
      return `${l.inset ? "inset " : ""}${x}px ${y}px ${blur}px ${spread}px ${colorStr}`;
    })
    .join(", ");
}

function serializeBoxShadowLayers(layers) {
  return serializeShadowLayers(layers, true);
}

function formatShadowSummary(layer, hasSpread = true) {
  if (!layer) return "none";
  if (!hasSpread) return `${layer.x} ${layer.y} ${layer.blur}px`;
  return `${layer.inset ? "inset " : ""}${layer.x} ${layer.y} ${layer.blur} ${layer.spread}px`;
}

function miniSwatchShadowCss(layer, hasSpread = true) {
  if (!layer) return "none";
  const sx = clamp(layer.x, -5, 5);
  const sy = clamp(layer.y, -5, 5);
  const sb = clamp(layer.blur, 0, 8);
  const ss = hasSpread ? clamp(layer.spread, -3, 3) : 0;
  return serializeShadowLayers([{ ...layer, x: sx, y: sy, blur: sb, spread: ss }], hasSpread);
}

const BORDER_STYLES = ["solid", "dashed", "dotted", "double", "groove", "ridge", "inset", "outset"];
const BLEND_MODES = [
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
];

function parseBorderSpec(raw) {
  const s = String(raw || "").trim();
  const { hex, alpha } = parseShadowColor(s);
  const stripped = stripCssFunctions(s).replace(/#[0-9a-f]{3,8}\b/gi, " ");
  const wM = /([-+]?(?:\d+\.?\d*|\.\d+))px/i.exec(stripped);
  const width = wM ? Math.max(0, cleanShadowPx(parseFloat(wM[1]))) : 1;
  const styleM = /\b(solid|dashed|dotted|double|groove|ridge|inset|outset)\b/i.exec(stripped);
  const style = styleM ? styleM[1].toLowerCase() : "solid";
  return { width, style, hex, alpha };
}

function parseFilterFunctions(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "none") return [];
  const fns = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    const start = i;
    while (i < s.length && /[a-zA-Z0-9_-]/.test(s[i])) i += 1;
    const name = s.slice(start, i).toLowerCase();
    if (!name || s[i] !== "(") {
      // Unparseable token -> fall back to raw list
      return [];
    }
    let depth = 0;
    const argStart = i + 1;
    while (i < s.length) {
      if (s[i] === "(") depth += 1;
      else if (s[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          const args = s.slice(argStart, i).trim();
          fns.push({ name, args, raw: s.slice(start, i + 1) });
          i += 1;
          break;
        }
      }
      i += 1;
    }
    if (depth !== 0) return [];
  }
  return fns;
}

function serializeFilterFunctions(fns) {
  if (!Array.isArray(fns) || fns.length === 0) return "none";
  return fns.map((f) => `${f.name}(${f.args})`).join(" ");
}

function parseSingleColorToken(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s)) {
    return parseShadowColor(s);
  }
  if (/^(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\([^()]*(?:\([^()]*\)[^()]*)*\)$/i.test(s)) {
    return parseShadowColor(s);
  }
  if (/^[a-z]{3,20}$/i.test(s) && s.toLowerCase() !== "none" && s.toLowerCase() !== "auto" && s.toLowerCase() !== "normal" && s.toLowerCase() !== "inherit") {
    return resolveCssColorToHexAlpha(s);
  }
  return null;
}

function formatEffectTitle(prop) {
  if (prop.startsWith("--")) return prop;
  return prop.replace(/-/g, " ");
}

function effectsSignature(el) {
  const list = Array.isArray(el?.effects) ? el.effects : [];
  return list
    .map((ef) => {
      if (ef.prop === "box-shadow" || ef.prop === "text-shadow") {
        return `${ef.prop}:${parseBoxShadowLayers(ef.value).length}`;
      }
      if (ef.prop === "filter" || ef.prop === "backdrop-filter") {
        const fns = parseFilterFunctions(ef.value);
        return `${ef.prop}:${fns.map((f) => f.name).join(",") || "raw"}`;
      }
      return ef.prop;
    })
    .join("|");
}

function wcagClass(level) {
  const norm = String(level || "").toUpperCase();
  if (norm === "AAA") return "level-aaa";
  if (norm === "AA") return "level-aa";
  if (norm.includes("LARGE")) return "level-aa-large";
  return "level-fail";
}

function formatInspectMarkdown(el, state) {
  const fileLabel = state.filePath || state.title || "Preview Document";
  const scalePct = Math.round((state.scale || 1) * 100);
  const ratioStr = el.ratio != null ? `${el.ratio.toFixed(2)}:1 (${el.level})` : el.level;
  const lumParts = [];
  if (el.lFg != null && Number.isFinite(Number(el.lFg))) {
    lumParts.push(`L_fg=${Number(el.lFg).toFixed(3)}`);
  }
  if (el.lBg != null && Number.isFinite(Number(el.lBg))) {
    lumParts.push(`L_bg=${Number(el.lBg).toFixed(3)}`);
  }
  const lumNote = lumParts.length ? ` (${lumParts.join(", ")})` : "";
  const estNote = el.bgEstimated ? " *(background estimated)*" : "";
  const lines = [
    "### Inspected Preview Element",
    `- **File**: \`${fileLabel}\``,
    `- **Selector**: \`${el.selector}\``,
    `- **Viewport**: \`${state.viewport}\` (${scalePct}%)`,
    `- **Bounding Box**: \`x=${formatNum(el.x)}, y=${formatNum(el.y)}, ${formatNum(el.width)}×${formatNum(el.height)} px\``,
    `- **Typography**: \`${el.fontSize || "auto"} / ${el.lineHeight || "normal"}\`, weight \`${el.fontWeight || "400"}\`, \`${el.fontFamily || "inherit"}\``,
    `- **Colors & WCAG 2.1 Contrast**: \`${el.fgHex}\` on \`${el.bgHex}\` — **${ratioStr}**${lumNote}${estNote}`,
  ];
  if (state.hasSeekToFrame) {
    lines.push(
      `- **Motion Frame**: \`f ${Math.round(state.frame)}/${state.totalFrames} @ ${state.fps} fps\``
    );
  }
  if (el.textSnippet) {
    lines.push(`- **Text**: "${el.textSnippet.replace(/\s+/g, " ").slice(0, 200)}"`);
  }
  if (el.outerHtml) {
    lines.push("- **Outer HTML**:", "```html", el.outerHtml.slice(0, 800), "```");
  }
  const le = state.liveEdit;
  if (le?.dirty && le.origRecord) {
    lines.push("", "### Live Sidebar Edits (Before → After)");
    const orig = le.origRecord;
    if (orig.fgHex !== el.fgHex) {
      lines.push(`- **Color (FG)**: \`${orig.fgHex}\` → \`${el.fgHex}\``);
    }
    if (orig.bgHex !== el.bgHex) {
      lines.push(`- **Background (BG)**: \`${orig.bgHex}\` → \`${el.bgHex}\``);
    }
    if (orig.fontSize !== el.fontSize) {
      lines.push(`- **Font Size**: \`${orig.fontSize}\` → \`${el.fontSize}\``);
    }
    if (orig.lineHeight !== el.lineHeight) {
      lines.push(`- **Line Height**: \`${orig.lineHeight}\` → \`${el.lineHeight}\``);
    }
    if (orig.fontWeight !== el.fontWeight) {
      lines.push(`- **Font Weight**: \`${orig.fontWeight}\` → \`${el.fontWeight}\``);
    }
    if (formatNum(orig.width) !== formatNum(el.width) || formatNum(orig.height) !== formatNum(el.height)) {
      lines.push(
        `- **Box Size**: \`${formatNum(orig.width)}×${formatNum(orig.height)} px\` → \`${formatNum(el.width)}×${formatNum(el.height)} px\``
      );
    }
    if (orig.textSnippet !== el.textSnippet) {
      lines.push(`- **Text**: "${orig.textSnippet}" → "${el.textSnippet}"`);
    }
    const origEffMap = new Map(
      (Array.isArray(orig.effects) ? orig.effects : []).map((ef) => [ef.prop, ef.value])
    );
    const curEffMap = new Map(
      (Array.isArray(el.effects) ? el.effects : []).map((ef) => [ef.prop, ef.value])
    );
    const allEffProps = new Set([...origEffMap.keys(), ...curEffMap.keys()]);
    if ((orig.boxShadow || "none") !== (el.boxShadow || "none")) {
      allEffProps.add("box-shadow");
    }
    for (const prop of allEffProps) {
      const beforeVal =
        prop === "box-shadow"
          ? origEffMap.get(prop) || orig.boxShadow || "none"
          : origEffMap.get(prop) || "none";
      const afterVal =
        prop === "box-shadow"
          ? curEffMap.get(prop) || el.boxShadow || "none"
          : curEffMap.get(prop) || "none";
      if (beforeVal !== afterVal) {
        lines.push(`- **${prop}**: \`${beforeVal}\` → \`${afterVal}\``);
      }
    }
    if (le.origOuterHtml && el.outerHtmlFull && le.origOuterHtml !== el.outerHtmlFull) {
      lines.push("- **Updated Outer HTML**:", "```html", el.outerHtmlFull.slice(0, 1200), "```");
    }
  }
  return lines.join("\n");
}

function formatEditPrompt(el, state) {
  const target = state.filePath || state.title || "this HTML file";
  if (state.liveEdit?.dirty) {
    return `Apply my live visual edits to \`${el.selector}\` in \`${target}\` (updating the cleanest CSS rule/variable or markup in source):\n\n${formatInspectMarkdown(el, state)}`;
  }
  return `Update the element \`${el.selector}\` in \`${target}\`:\n\n${formatInspectMarkdown(el, state)}`;
}

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below when iframe clipboard permission is restricted
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function readStandaloneTestPayload() {
  if (window.__HLP_TEST_PAYLOAD__ && typeof window.__HLP_TEST_PAYLOAD__ === "object") {
    return window.__HLP_TEST_PAYLOAD__;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("testSession");
    if (!raw) return null;
    if (raw.trim().startsWith("{")) {
      return JSON.parse(raw);
    }
    const resolved = new URL(raw, window.location.href);
    return {
      mode: "preview",
      url: resolved.toString(),
      origin: resolved.origin,
      bridgeNonce: params.get("nonce") || "",
      title: params.get("title") || resolved.pathname.split("/").pop() || "Preview",
      filePath: params.get("filePath") || null,
      fileUri: params.get("fileUri") || null,
      kind: params.get("kind") || (resolved.pathname.endsWith(".svg") ? "svg" : "html"),
      viewport: params.get("viewport") || undefined,
      inspect: params.get("inspect") === "1",
      liveReload: params.has("liveReload") ? params.get("liveReload") === "1" : undefined,
      inlineHeight: params.has("inlineHeight") ? Number(params.get("inlineHeight")) : undefined,
      frame: params.has("frame") ? Number(params.get("frame")) : undefined,
      fps: params.has("fps") ? Number(params.get("fps")) : undefined,
      durationSec: params.has("durationSec") ? Number(params.get("durationSec")) : undefined,
    };
  } catch {
    return null;
  }
}

export function mountPreviewApp(options = {}) {
  const mode = options.mode === "inline" ? "inline" : "pane";
  const isPane = mode === "pane";
  const defaultLiveReload =
    typeof options.liveReload === "boolean" ? options.liveReload : isPane;
  const autoResize =
    typeof options.autoResize === "boolean" ? options.autoResize : !isPane;

  document.documentElement.classList.remove("mode-pane", "mode-inline");
  document.body.classList.remove("mode-pane", "mode-inline");
  document.documentElement.classList.add(`mode-${mode}`);
  document.body.classList.add(`mode-${mode}`);

  const root = document.getElementById("app") || document.body;

  const state = {
    mode,
    app: null,
    connected: false,
    standalone: window.parent === window,
    caps: {},
    hostContext: null,
    viewMode: "empty", // "empty" | "preview" | "picker" | "error"
    errorText: "",

    // Active preview session
    sessionId: null,
    url: "",
    origin: "",
    bridgeNonce: "",
    filePath: null,
    fileUri: null,
    rootDir: null,
    title: "ISCV Live Preview",
    kind: "html",
    aspectParam: null,
    motionHint: null,

    // Viewport & scaling
    viewport: "fit",
    viewportPinned: false,
    detectedStageSize: null,
    scale: 1,
    inlineHeight: 420,
    svgBackdrop: "checker",

    // Live reload & bridge channel
    liveReload: defaultLiveReload,
    ssePaused: false,
    port: null,
    bridgeReady: false,
    loadEpoch: 0,
    handshakeRetryTimer: null,
    pendingRestore: null,
    lastScrollX: 0,
    lastScrollY: 0,
    recoveringOriginKey: null,

    // Inspector & Drawer
    inspect: isPane,
    hoverEl: null,
    selectedEl: null,
    contextAttached: false,
    drawerOpen: isPane,
    drawerTab: "inspector", // "inspector" | "files" | "errors"
    layersOpen: false,
    shadowLayerIdx: 0,
    addStyleOpen: false,
    effectsRenderedSig: "",
    files: [],
    filesScanned: false,
    fileQuery: "",
    errors: [],
    liveEditBaselines: new Map(),
    liveEdit: {
      dirty: false,
      origRecord: null,
      origOuterHtml: "",
      origDiskOuterHtml: "",
      diskOuterHtml: "",
      diskElementId: "",
      styles: {},
      text: undefined,
      outerHtmlEdited: false,
      syncToFile: false,
      syncStatus: "idle", // "idle" | "syncing" | "saved" | "dynamic" | "error"
      syncNote: "",
      outerDebounceTimer: null,
      syncDebounceTimer: null,
    },

    // Motion stage scrubber (D-08)
    hasSeekToFrame: false,
    fps: 30,
    durationSec: 10,
    totalFrames: 300,
    frame: 0,
    playing: false,
    loop: true,
    playRafId: 0,
    playLastTs: 0,
    playFracFrame: 0,

    // Layout / UI timers
    resizeRafId: 0,
    toastTimer: null,
    livePulseTimer: null,
  };

  // ==========================================================================
  // Shell Markup
  // ==========================================================================
  root.innerHTML = `
    <div class="shell-root" id="shellRoot">
      <header class="topbar" id="topbar">
        <div class="topbar-left">
          ${
            isPane
              ? `<button class="btn" id="btnFiles" type="button" title="Browse Workspace Files">Files</button>`
              : `<span class="brand-mark" aria-hidden="true"></span>`
          }
          <span class="doc-title" id="docTitle" title="ISCV Live Preview">ISCV Live Preview</span>
          <span class="kind-badge" id="kindBadge" hidden>HTML</span>
          <span class="scale-badge" id="scaleBadge" hidden>100%</span>
        </div>
        <div class="topbar-right">
          <button class="btn live-pill" id="btnLive" type="button" title="Toggle Auto Live-Reload" aria-pressed="${String(defaultLiveReload)}">
            <span class="live-dot" aria-hidden="true"></span>
            <span id="liveLabel">${defaultLiveReload ? "Live" : "Off"}</span>
          </button>
          <button class="btn btn-icon" id="btnReload" type="button" title="Reload Preview" aria-label="Reload Preview">&#x21BB;</button>
          <div class="seg-group" id="viewportGroup" role="group" aria-label="Viewport Preset">
            <button class="seg-btn active" type="button" data-vp="fit" title="Fit to container" aria-pressed="true">Fit</button>
            <button class="seg-btn" type="button" data-vp="desktop" title="Desktop 1440×900" aria-pressed="false">Desk</button>
            <button class="seg-btn" type="button" data-vp="16:9" title="Landscape 1920×1080" aria-pressed="false">16:9</button>
            <button class="seg-btn" type="button" data-vp="9:16" title="Portrait 1080×1920" aria-pressed="false">9:16</button>
            <button class="seg-btn" type="button" data-vp="1:1" title="Square 1080×1080" aria-pressed="false">1:1</button>
          </div>
          <button class="btn" id="btnSvgBg" type="button" title="Cycle SVG Backdrop" hidden>BG: Checker</button>
          <button class="btn" id="btnInspect" type="button" title="Toggle Click-to-Agent DOM Inspector">Inspect</button>
          ${
            isPane
              ? `<button class="btn" id="btnErrors" type="button" title="Console & Runtime Errors" hidden>Errors <span class="count-chip" id="errCountBadge">0</span></button>`
              : ""
          }
          <button class="btn" id="btnSource" type="button" title="Open Source File in Editor" hidden>Source</button>
        </div>
      </header>

      <div class="workspace-grid" id="workspaceGrid">
        <div class="stage-viewport" id="stageViewport">
          <div class="stage-frame is-fit" id="stageFrame" hidden>
            <iframe
              class="stage-iframe"
              id="stageIframe"
              title="ISCV Live Preview Stage"
              referrerpolicy="no-referrer"
            ></iframe>
          </div>
          <div class="hover-hud" id="hoverHud" hidden></div>
          <div class="toast" id="toast" hidden role="status" aria-live="polite"></div>
          <div class="stage-overlay" id="stageOverlay">
            <div class="empty-card" id="overlayCard"></div>
          </div>
        </div>

        ${
          isPane
            ? `
        <aside class="drawer" id="drawer" aria-label="Inspector and Workspace Tools">
          <div class="drawer-header">
            <div class="drawer-tabs" role="tablist">
              <button class="drawer-tab active" type="button" role="tab" aria-selected="true" data-tab="inspector" id="tabBtnInspector">Inspect</button>
              <button class="drawer-tab" type="button" role="tab" aria-selected="false" data-tab="files" id="tabBtnFiles">Files</button>
              <button class="drawer-tab" type="button" role="tab" aria-selected="false" data-tab="errors" id="tabBtnErrors">
                Errors <span class="count-chip" id="tabErrCount" hidden>0</span>
              </button>
            </div>
            <button class="btn btn-icon btn-sm" id="btnCloseDrawer" type="button" title="Close Panel" aria-label="Close Panel">&times;</button>
          </div>
          <div class="drawer-body" id="drawerBody"></div>
        </aside>`
            : `
        <div class="inline-inspect-strip" id="inlineInspectStrip" hidden></div>`
        }
      </div>

      <footer class="scrubber-bar" id="scrubberBar" hidden>
        <div class="scrubber-controls">
          <button class="btn btn-sm" id="btnPlay" type="button" title="Play / Pause (Space)" aria-label="Play">&#9654;</button>
          <button class="btn btn-sm" id="btnStepBack" type="button" title="Previous Frame (Left Arrow)">-1f</button>
          <button class="btn btn-sm" id="btnStepFwd" type="button" title="Next Frame (Right Arrow)">+1f</button>
          <button class="btn btn-sm active" id="btnLoop" type="button" title="Toggle Playback Loop" aria-pressed="true">Loop</button>
        </div>
        <input class="scrubber-slider" id="scrubberSlider" type="range" min="0" max="300" step="1" value="0" aria-label="Timeline Frame" />
        <span class="timecode" id="timecode">f 0000/0300 &bull; 0.00s/10.00s</span>
        <div class="scrubber-params">
          <select class="mini-select" id="selFps" title="Frames Per Second" aria-label="FPS">
            <option value="24">24 fps</option>
            <option value="30" selected>30 fps</option>
            <option value="60">60 fps</option>
          </select>
          <input class="mini-number" id="inpDuration" type="number" min="0.5" max="3600" step="0.1" value="10.0" title="Stage Duration (seconds)" aria-label="Duration seconds" />
          <span class="unit-label">s</span>
        </div>
      </footer>
    </div>
  `;

  const dom = {
    shellRoot: document.getElementById("shellRoot"),
    topbar: document.getElementById("topbar"),
    docTitle: document.getElementById("docTitle"),
    kindBadge: document.getElementById("kindBadge"),
    scaleBadge: document.getElementById("scaleBadge"),
    btnFiles: document.getElementById("btnFiles"),
    btnLive: document.getElementById("btnLive"),
    liveLabel: document.getElementById("liveLabel"),
    btnReload: document.getElementById("btnReload"),
    viewportGroup: document.getElementById("viewportGroup"),
    btnSvgBg: document.getElementById("btnSvgBg"),
    btnInspect: document.getElementById("btnInspect"),
    btnErrors: document.getElementById("btnErrors"),
    errCountBadge: document.getElementById("errCountBadge"),
    btnSource: document.getElementById("btnSource"),
    workspaceGrid: document.getElementById("workspaceGrid"),
    stageViewport: document.getElementById("stageViewport"),
    stageFrame: document.getElementById("stageFrame"),
    stageIframe: document.getElementById("stageIframe"),
    hoverHud: document.getElementById("hoverHud"),
    stageOverlay: document.getElementById("stageOverlay"),
    overlayCard: document.getElementById("overlayCard"),
    drawer: document.getElementById("drawer"),
    drawerBody: document.getElementById("drawerBody"),
    btnCloseDrawer: document.getElementById("btnCloseDrawer"),
    tabBtnInspector: document.getElementById("tabBtnInspector"),
    tabBtnFiles: document.getElementById("tabBtnFiles"),
    tabBtnErrors: document.getElementById("tabBtnErrors"),
    tabErrCount: document.getElementById("tabErrCount"),
    inlineInspectStrip: document.getElementById("inlineInspectStrip"),
    scrubberBar: document.getElementById("scrubberBar"),
    btnPlay: document.getElementById("btnPlay"),
    btnStepBack: document.getElementById("btnStepBack"),
    btnStepFwd: document.getElementById("btnStepFwd"),
    btnLoop: document.getElementById("btnLoop"),
    scrubberSlider: document.getElementById("scrubberSlider"),
    timecode: document.getElementById("timecode"),
    selFps: document.getElementById("selFps"),
    inpDuration: document.getElementById("inpDuration"),
    toast: document.getElementById("toast"),
  };

  // ==========================================================================
  // UI Helpers & Toast
  // ==========================================================================

  function showToast(text, kind = "info", durationMs = 3200) {
    dom.toast.textContent = text;
    dom.toast.setAttribute("data-kind", kind);
    dom.toast.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      dom.toast.hidden = true;
    }, durationMs);
  }

  function postToBridge(type, payload = {}) {
    if (!state.port) return false;
    try {
      state.port.postMessage({
        channel: BRIDGE_CHANNEL,
        type,
        payload,
      });
      return true;
    } catch {
      return false;
    }
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    state.hostContext = { ...(state.hostContext || {}), ...ctx };
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (ctx.styles?.css?.fonts) {
      applyHostFonts(ctx.styles.css.fonts);
    }
    scheduleLayout();
  }

  // ==========================================================================
  // Topbar, Live Badge & Error Counter Rendering
  // ==========================================================================

  function updateLiveBadge(overrideText = null, overrideClass = null) {
    dom.btnLive.classList.remove("is-live", "is-paused", "is-pulse", "is-reloading");
    if (overrideText) {
      dom.liveLabel.textContent = overrideText;
      if (overrideClass) dom.btnLive.classList.add(overrideClass);
      return;
    }
    if (state.ssePaused) {
      dom.btnLive.classList.add("is-paused");
      dom.liveLabel.textContent = "Paused (click to resume)";
      return;
    }
    if (state.liveReload) {
      dom.btnLive.classList.add("is-live");
      dom.liveLabel.textContent = "Live";
    } else {
      dom.liveLabel.textContent = "Off";
    }
  }

  function pulseLiveBadge(label, cls = "is-pulse", ms = 1800) {
    clearTimeout(state.livePulseTimer);
    updateLiveBadge(label, cls);
    state.livePulseTimer = setTimeout(() => {
      updateLiveBadge();
    }, ms);
  }

  function updateTopbar() {
    dom.docTitle.textContent = state.title || "ISCV Live Preview";
    dom.docTitle.title = state.filePath || state.title || "ISCV Live Preview";

    if (state.viewMode === "preview") {
      dom.kindBadge.hidden = false;
      if (state.hasSeekToFrame) {
        dom.kindBadge.textContent = "STAGE";
        dom.kindBadge.classList.add("is-stage");
      } else {
        dom.kindBadge.textContent = (state.kind || "html").toUpperCase();
        dom.kindBadge.classList.remove("is-stage");
      }
    } else {
      dom.kindBadge.hidden = true;
    }

    const preset = VIEWPORT_PRESETS[state.viewport] || VIEWPORT_PRESETS.fit;
    for (const btn of dom.viewportGroup.querySelectorAll(".seg-btn")) {
      const isAct = btn.dataset.vp === preset.id;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-pressed", String(isAct));
    }

    const box = getEffectiveStageBox(preset);
    if (state.viewMode === "preview" && box) {
      dom.scaleBadge.hidden = false;
      dom.scaleBadge.textContent = `${Math.round(state.scale * 100)}%`;
      dom.scaleBadge.title = `${preset.label} ${box.w}×${box.h} scaled to ${Math.round(state.scale * 100)}%`;
    } else {
      dom.scaleBadge.hidden = true;
    }

    dom.btnInspect.classList.toggle("active", state.inspect);
    dom.btnInspect.setAttribute("aria-pressed", String(state.inspect));

    const isSvg = state.viewMode === "preview" && state.kind === "svg";
    dom.btnSvgBg.hidden = !isSvg;
    if (isSvg) {
      const lbl =
        state.svgBackdrop === "light"
          ? "BG: Light"
          : state.svgBackdrop === "dark"
            ? "BG: Dark"
            : "BG: Checker";
      dom.btnSvgBg.textContent = lbl;
    }

    dom.btnSource.hidden = !state.fileUri;
    dom.btnLive.setAttribute("aria-pressed", String(state.liveReload && !state.ssePaused));
    updateLiveBadge();
    updateErrorBadges();
  }

  function updateErrorBadges() {
    const count = state.errors.length;
    if (dom.btnErrors && dom.errCountBadge) {
      dom.btnErrors.hidden = count === 0;
      dom.btnErrors.classList.toggle("btn-danger", count > 0);
      dom.errCountBadge.textContent = String(count);
    }
    if (dom.tabErrCount) {
      dom.tabErrCount.hidden = count === 0;
      dom.tabErrCount.textContent = String(count);
    }
  }

  // ==========================================================================
  // Viewport Scaling & Stage Layout (D-02, D-03, D-09)
  // ==========================================================================

  function applyStageBackdrop() {
    dom.stageFrame.classList.remove("bg-checker", "bg-light", "bg-dark");
    if (state.kind === "svg") {
      dom.stageFrame.classList.add(`bg-${state.svgBackdrop}`);
    }
  }

  function getEffectiveStageBox(preset) {
    if (preset?.w && preset?.h) {
      return { w: preset.w, h: preset.h };
    }
    if (
      preset?.id === "fit" &&
      state.detectedStageSize &&
      state.detectedStageSize.width > 0 &&
      state.detectedStageSize.height > 0
    ) {
      return { w: state.detectedStageSize.width, h: state.detectedStageSize.height };
    }
    return null;
  }

  function layoutStage() {
    if (state.viewMode !== "preview") return;
    const preset = VIEWPORT_PRESETS[state.viewport] || VIEWPORT_PRESETS.fit;
    const box = getEffectiveStageBox(preset);
    const vp = dom.stageViewport;
    const frame = dom.stageFrame;
    const iframe = dom.stageIframe;
    if (!vp || !frame || !iframe) return;

    applyStageBackdrop();

    if (!isPane) {
      // D-09: Inline Mode NEVER reads container height to compute scale!
      // Subtract active fixed chrome heights from 780 px cap so scrubber & inspect strip never clip.
      const hostMaxH = state.hostContext?.containerDimensions?.maxHeight ?? 800;
      const shellCap = Math.min(780, hostMaxH);
      const topH = dom.topbar ? Math.ceil(dom.topbar.getBoundingClientRect().height) || 38 : 38;
      const scrubH =
        dom.scrubberBar && !dom.scrubberBar.hidden
          ? Math.ceil(dom.scrubberBar.getBoundingClientRect().height) || 36
          : 0;
      const stripH =
        dom.inlineInspectStrip && !dom.inlineInspectStrip.hidden
          ? Math.ceil(dom.inlineInspectStrip.getBoundingClientRect().height) || 72
          : 0;
      const chromeH = topH + scrubH + stripH + 4;
      const requestedH = clamp(Number(state.inlineHeight) || 480, 180, 660);
      const maxStageH = Math.max(150, Math.min(requestedH, shellCap - chromeH));
      const availW = Math.max(200, vp.clientWidth || window.innerWidth || 640);

      if (!box) {
        state.scale = 1;
        vp.style.height = `${maxStageH}px`;
        frame.classList.add("is-fit");
        frame.style.width = "100%";
        frame.style.height = `${maxStageH}px`;
        iframe.style.width = "100%";
        iframe.style.height = "100%";
        iframe.style.transform = "none";
      } else {
        const pad = 16;
        const s = clamp(
          Math.min((availW - pad) / box.w, (maxStageH - pad) / box.h),
          0.05,
          2
        );
        const scaledW = Math.max(80, Math.floor(box.w * s));
        const scaledH = Math.max(60, Math.floor(box.h * s));
        state.scale = s;
        vp.style.height = `${Math.min(maxStageH, scaledH + pad)}px`;
        frame.classList.remove("is-fit");
        frame.style.width = `${scaledW}px`;
        frame.style.height = `${scaledH}px`;
        iframe.style.width = `${box.w}px`;
        iframe.style.height = `${box.h}px`;
        iframe.style.transform = `scale(${s})`;
      }
    } else {
      // Pane Mode: Fill available stage viewport cell strictly without overflow
      const availW = Math.max(80, vp.clientWidth);
      const availH = Math.max(80, vp.clientHeight);

      if (!box) {
        state.scale = 1;
        frame.classList.add("is-fit");
        frame.style.width = `${availW}px`;
        frame.style.height = `${availH}px`;
        iframe.style.width = "100%";
        iframe.style.height = "100%";
        iframe.style.transform = "none";
      } else {
        const pad = 16;
        const s = clamp(
          Math.min((availW - pad) / box.w, (availH - pad) / box.h),
          0.05,
          2
        );
        const scaledW = Math.max(60, Math.floor(box.w * s));
        const scaledH = Math.max(60, Math.floor(box.h * s));
        state.scale = s;
        frame.classList.remove("is-fit");
        frame.style.width = `${scaledW}px`;
        frame.style.height = `${scaledH}px`;
        iframe.style.width = `${box.w}px`;
        iframe.style.height = `${box.h}px`;
        iframe.style.transform = `scale(${s})`;
      }
    }

    updateTopbar();
    if (state.bridgeReady) {
      postToBridge("bridge:viewport-scale", { scale: state.scale });
    }
  }

  function scheduleLayout() {
    if (state.resizeRafId) return;
    state.resizeRafId = requestAnimationFrame(() => {
      state.resizeRafId = 0;
      layoutStage();
    });
  }

  async function setViewportPreset(nextVp, userTriggered = false) {
    const normalized = normalizePreset(nextVp) || "fit";
    const prevVp = state.viewport;
    state.viewport = normalized;
    if (userTriggered) {
      state.viewportPinned = true;
    }
    scheduleLayout();

    // Responsive ?aspect= sync for dual-aspect motion stages
    const supportsAspect = Boolean(state.motionHint?.supportsAspectParam);
    const isAspectFlip =
      userTriggered &&
      supportsAspect &&
      state.filePath &&
      (normalized === "16:9" || normalized === "9:16") &&
      normalized !== prevVp;

    if (isAspectFlip && state.app && state.connected) {
      const nextAspect = normalized === "9:16" ? "9x16" : "16x9";
      if (nextAspect !== state.aspectParam) {
        try {
          pulseLiveBadge(`Switching ${normalized}…`, "is-reloading", 4000);
          const res = await state.app.callServerTool({
            name: "iscv_preview_select_file",
            arguments: {
              filePath: state.filePath,
              rootDir: state.rootDir || undefined,
              aspectParam: nextAspect,
              viewport: normalized,
            },
          });
          if (res?.structuredContent) {
            await applyPayload(res.structuredContent);
          }
        } catch (err) {
          showToast(`Aspect switch failed: ${err?.message || err}`, "error");
        }
      }
    }
  }

  // ==========================================================================
  // Hover HUD (Unscaled Outer Shell — D-03)
  // ==========================================================================

  function renderHoverHud() {
    const el = state.hoverEl;
    if (!el || !state.inspect || state.viewMode !== "preview") {
      dom.hoverHud.hidden = true;
      return;
    }
    const idPart = el.id ? `#${el.id}` : "";
    const clsPart = el.classes.length ? `.${el.classes.slice(0, 2).join(".")}` : "";
    const crText =
      el.ratio != null ? `${el.ratio.toFixed(2)}:1 ${el.level}` : el.level;

    dom.hoverHud.innerHTML = `
      <span class="hover-hud-tag">&lt;${escHtml(el.tag + idPart + clsPart)}&gt;</span>
      <span class="hover-hud-sep">&bull;</span>
      <span class="hover-hud-dim">${formatNum(el.width)}&times;${formatNum(el.height)}</span>
      <span class="hover-hud-sep">&bull;</span>
      <span class="wcag-badge ${wcagClass(el.level)}">CR ${escHtml(crText)}</span>
    `;
    dom.hoverHud.hidden = false;
  }

  // ==========================================================================
  // Inspector Actions (Capability-Gated — D-14)
  // ==========================================================================

  function flashButtonLabel(btn, tempText, durationMs = 1500) {
    if (!btn || !(btn instanceof HTMLElement)) return;
    if (!btn.dataset.origLabel) {
      btn.dataset.origLabel = btn.textContent || "";
    }
    btn.textContent = tempText;
    clearTimeout(btn._hlpFlashTimer);
    btn._hlpFlashTimer = setTimeout(() => {
      if (btn.isConnected && btn.dataset.origLabel) {
        btn.textContent = btn.dataset.origLabel;
      }
    }, durationMs);
  }

  async function handleAttachToPrompt(ev) {
    const btn = ev?.currentTarget || null;
    if (!state.selectedEl) return;
    if (!state.app || !state.connected || !state.caps?.updateModelContext) {
      const ok = await copyToClipboard(formatInspectMarkdown(state.selectedEl, state));
      flashButtonLabel(btn, ok ? "Copied ✓" : "Host Required");
      showToast(
        ok
          ? "Open in Antigravity Side Pane to attach context — copied Markdown instead"
          : "Open inside Antigravity Side Pane (iscv_preview_open) to attach context",
        "warn"
      );
      return;
    }
    try {
      const text = formatInspectMarkdown(state.selectedEl, state);
      await state.app.updateModelContext({
        content: [{ type: "text", text }],
      });
      state.contextAttached = true;
      renderInspectorUI();
      showToast("Attached element spec to next prompt", "success");
    } catch (err) {
      showToast(`Attach failed: ${err?.message || err}`, "error");
    }
  }

  async function handleClearModelContext(ev) {
    const btn = ev?.currentTarget || null;
    if (!state.app || !state.connected || !state.caps?.updateModelContext) {
      flashButtonLabel(btn, "Host Required");
      showToast("Open inside Antigravity Side Pane to manage prompt context", "warn");
      return;
    }
    try {
      await state.app.updateModelContext({ content: [] });
      state.contextAttached = false;
      renderInspectorUI();
      showToast("Cleared attached prompt context", "info");
    } catch (err) {
      showToast(`Clear context failed: ${err?.message || err}`, "error");
    }
  }

  async function handleAskAgentToEdit(ev) {
    const btn = ev?.currentTarget || null;
    if (!state.selectedEl) return;
    if (!state.app || !state.connected || !state.caps?.message) {
      const ok = await copyToClipboard(formatEditPrompt(state.selectedEl, state));
      flashButtonLabel(btn, ok ? "Copied ✓" : "Host Required");
      showToast(
        ok
          ? "Open in Antigravity Side Pane to send directly — copied prompt instead"
          : "Open inside Antigravity Side Pane to message the agent",
        "warn"
      );
      return;
    }
    try {
      const res = await state.app.sendMessage({
        role: "user",
        content: [{ type: "text", text: formatEditPrompt(state.selectedEl, state) }],
      });
      if (res?.isError) {
        showToast("Host declined sending edit request", "warn");
      } else {
        flashButtonLabel(btn, "Sent ✓");
        showToast("Sent element details to agent", "success");
      }
    } catch (err) {
      showToast(`Send failed: ${err?.message || err}`, "error");
    }
  }

  async function handleCopyMarkdown(ev) {
    const btn = ev?.currentTarget || null;
    if (!state.selectedEl) return;
    const ok = await copyToClipboard(formatInspectMarkdown(state.selectedEl, state));
    flashButtonLabel(btn, ok ? "Copied ✓" : "Copy Blocked");
    showToast(ok ? "Copied element Markdown" : "Clipboard blocked by host", ok ? "success" : "warn");
  }

  async function handleCopySelector(ev) {
    const btn = ev?.currentTarget || null;
    if (!state.selectedEl) return;
    const ok = await copyToClipboard(state.selectedEl.selector);
    flashButtonLabel(btn, ok ? "Copied ✓" : "Blocked");
    showToast(ok ? "Copied selector" : "Clipboard blocked by host", ok ? "success" : "warn");
  }

  async function handleOpenSource() {
    if (!state.fileUri) return;
    if (state.app && state.connected) {
      try {
        const res = await state.app.request(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri: state.fileUri },
          },
          AUX_PANE_RESULT_SCHEMA
        );
        if (!res?.isError) {
          showToast("Opened source file", "success");
          return;
        }
      } catch {
        // Fall through cleanly to clipboard copy fallback
      }
    }
    const ok = await copyToClipboard(state.filePath || state.fileUri);
    showToast(
      ok
        ? "Host file opener unavailable — copied path to clipboard"
        : "Host file opener unavailable",
      "info"
    );
  }

  // ==========================================================================
  // Drawer (Pane) & Compact Inspector Strip (Inline)
  // ==========================================================================

  function openDrawer(tab) {
    if (!isPane) return;
    if (tab) state.drawerTab = tab;
    state.drawerOpen = true;
    dom.workspaceGrid.classList.add("drawer-open");
    renderDrawer();
    scheduleLayout();
  }

  function closeDrawer() {
    if (!isPane) return;
    state.drawerOpen = false;
    dom.workspaceGrid.classList.remove("drawer-open");
    if (dom.btnFiles) dom.btnFiles.classList.remove("active");
    scheduleLayout();
  }

  function renderDrawer() {
    if (!isPane || !dom.drawerBody) return;
    if (dom.btnFiles) {
      dom.btnFiles.classList.toggle(
        "active",
        state.drawerOpen && state.drawerTab === "files"
      );
    }
    dom.tabBtnInspector.classList.toggle("active", state.drawerTab === "inspector");
    dom.tabBtnInspector.setAttribute("aria-selected", String(state.drawerTab === "inspector"));
    dom.tabBtnFiles.classList.toggle("active", state.drawerTab === "files");
    dom.tabBtnFiles.setAttribute("aria-selected", String(state.drawerTab === "files"));
    dom.tabBtnErrors.classList.toggle("active", state.drawerTab === "errors");
    dom.tabBtnErrors.setAttribute("aria-selected", String(state.drawerTab === "errors"));

    if (state.drawerTab === "inspector") {
      renderInspectorDrawerBody(dom.drawerBody);
    } else if (state.drawerTab === "files") {
      renderFilesDrawerBody(dom.drawerBody);
    } else {
      renderErrorsDrawerBody(dom.drawerBody);
    }
  }

  // ==========================================================================
  // Live Sidebar Editing & Opt-In Source File Sync (0 ms DOM + Safe Patch)
  // ==========================================================================

  function saveLiveEditBaseline(selector, prevSelector = null) {
    if (!selector) return;
    const le = state.liveEdit;
    const existing =
      (prevSelector && state.liveEditBaselines.get(prevSelector)) ||
      state.liveEditBaselines.get(selector);
    const entry = {
      origRecord: existing?.origRecord || (le.origRecord ? { ...le.origRecord } : null),
      origOuterHtml: existing?.origOuterHtml || le.origOuterHtml || "",
      origDiskOuterHtml: le.origDiskOuterHtml || existing?.origDiskOuterHtml || "",
      diskOuterHtml: le.diskOuterHtml || existing?.diskOuterHtml || "",
      diskElementId: le.diskElementId || existing?.diskElementId || "",
    };
    if (prevSelector && prevSelector !== selector) {
      state.liveEditBaselines.delete(prevSelector);
    }
    state.liveEditBaselines.set(selector, entry);
  }

  function resetLiveEditTracker(record = null) {
    const le = state.liveEdit;
    clearTimeout(le.outerDebounceTimer);
    clearTimeout(le.syncDebounceTimer);
    le.outerDebounceTimer = null;
    le.syncDebounceTimer = null;

    const saved =
      record?.isDirty && record.selector
        ? state.liveEditBaselines.get(record.selector)
        : null;
    if (record?.selector && !record.isDirty) {
      state.liveEditBaselines.delete(record.selector);
    }

    le.dirty = Boolean(record?.isDirty);
    le.origRecord = saved?.origRecord
      ? { ...saved.origRecord }
      : record
        ? { ...record }
        : null;
    le.origOuterHtml = saved?.origOuterHtml || record?.outerHtmlFull || "";
    le.origDiskOuterHtml = saved?.origDiskOuterHtml || "";
    le.diskOuterHtml = saved?.diskOuterHtml || record?.outerHtmlFull || "";
    le.diskElementId = saved?.diskElementId || record?.id || le.origRecord?.id || "";
    le.styles = {};
    le.text = undefined;
    le.outerHtmlEdited = false;
    le.syncStatus = "idle";
    le.syncNote = "";
  }

  async function checkElementPatchability(el) {
    const le = state.liveEdit;
    if (!le.syncToFile || !el || !state.app || !state.connected || !state.filePath) return;
    const targetSelector = el.selector;
    try {
      const res = await state.app.callServerTool({
        name: "iscv_preview_control",
        arguments: {
          action: "check_patch",
          sessionId: state.sessionId || undefined,
          filePath: state.filePath,
          elementId: le.diskElementId || le.origRecord?.id || el.id || undefined,
          origOuterHtml: le.diskOuterHtml || undefined,
        },
      });
      if (state.selectedEl?.selector !== targetSelector) return;
      const sc = res?.structuredContent || {};
      if (sc.ok && sc.matched) {
        le.syncStatus = "idle";
        le.syncNote = "";
      } else {
        le.syncStatus = "dynamic";
        le.syncNote = sc.message || "Dynamic DOM — use Apply via Agent";
      }
    } catch {
      if (state.selectedEl?.selector !== targetSelector) return;
      le.syncStatus = "idle";
    }
    updateSyncStatusChip();
  }

  function updateSyncStatusChip() {
    const chip = document.getElementById("syncStatusChip");
    if (!chip) return;
    const le = state.liveEdit;
    chip.className = "sync-status-chip";
    if (!le.syncToFile) {
      chip.textContent = "Preview only";
      return;
    }
    if (le.syncStatus === "syncing") {
      chip.classList.add("is-syncing");
      chip.textContent = "Syncing…";
    } else if (le.syncStatus === "saved") {
      chip.classList.add("is-saved");
      chip.textContent = "Saved to file ✓";
    } else if (le.syncStatus === "dynamic") {
      chip.classList.add("is-warn");
      chip.textContent = "Dynamic DOM → Apply via Agent";
      chip.title = le.syncNote || "Element is created/updated by script — use Apply via Agent.";
    } else if (le.syncStatus === "error") {
      chip.classList.add("is-error");
      chip.textContent = le.syncNote || "Sync failed";
    } else {
      chip.classList.add("is-ready");
      chip.textContent = "Auto-sync ON";
    }
  }

  function buildSyncPatchRequest(forceResetToOrig = false) {
    const le = state.liveEdit;
    const el = state.selectedEl;
    if (!le.syncToFile || !el || !state.filePath) return null;

    const args = {
      action: "patch_element",
      sessionId: state.sessionId || undefined,
      filePath: state.filePath,
      elementId: le.diskElementId || le.origRecord?.id || el.id || undefined,
      origOuterHtml: le.diskOuterHtml || undefined,
    };

    const resetTarget = le.origDiskOuterHtml || le.origOuterHtml;
    if (forceResetToOrig && resetTarget) {
      args.newOuterHtml = resetTarget;
    } else if (le.outerHtmlEdited && el.outerHtmlFull) {
      args.newOuterHtml = el.outerHtmlFull;
    } else {
      if (Object.keys(le.styles).length > 0) {
        args.stylePatch = { ...le.styles };
      }
      if (typeof le.text === "string") {
        args.textPatch = le.text;
      }
      if (!args.stylePatch && args.textPatch === undefined && el.outerHtmlFull) {
        args.newOuterHtml = el.outerHtmlFull;
      }
    }

    return {
      args,
      selector: el.selector,
      nextElementId: forceResetToOrig ? le.origRecord?.id || "" : el.id || le.diskElementId || "",
      sentOuter: Boolean(args.newOuterHtml),
      forceResetToOrig,
      filePath: state.filePath,
    };
  }

  async function executeSyncPatchRequest(req) {
    if (!req) return;
    const le = state.liveEdit;
    const isCurrent = () =>
      state.filePath === req.filePath && state.selectedEl?.selector === req.selector;

    if (!state.app || !state.connected) {
      if (isCurrent()) {
        le.syncStatus = "error";
        le.syncNote = "Antigravity host required";
        updateSyncStatusChip();
      }
      return;
    }

    if (isCurrent()) {
      le.syncStatus = "syncing";
      updateSyncStatusChip();
    }

    try {
      const res = await state.app.callServerTool({
        name: "iscv_preview_control",
        arguments: req.args,
      });
      const sc = res?.structuredContent || {};
      if (sc.ok && sc.matched) {
        const baseline = state.liveEditBaselines.get(req.selector);
        const applyDiskFields = (target) => {
          if (!target) return;
          if (typeof sc.originalOuterHtml === "string" && sc.originalOuterHtml && !target.origDiskOuterHtml) {
            target.origDiskOuterHtml = sc.originalOuterHtml;
          }
          if (typeof sc.replacedOuterHtml === "string" && sc.replacedOuterHtml) {
            target.diskOuterHtml = sc.replacedOuterHtml;
          } else if (sc.outerHtmlTruncated) {
            target.diskOuterHtml = "";
          }
          if (req.nextElementId) {
            target.diskElementId = req.nextElementId;
          }
        };
        if (!req.forceResetToOrig && baseline) {
          applyDiskFields(baseline);
        }
        if (isCurrent()) {
          applyDiskFields(le);
          if (req.sentOuter) {
            le.outerHtmlEdited = false;
            le.styles = {};
            le.text = undefined;
          }
          le.syncStatus = "saved";
          le.syncNote = `Saved via ${sc.strategy || "match"}`;
          if (!req.forceResetToOrig) {
            saveLiveEditBaseline(req.selector);
          }
        }
      } else if (isCurrent()) {
        if (
          sc.reason === "dynamic-dom" ||
          sc.reason === "ambiguous-match" ||
          sc.reason === "inline-buffer-only"
        ) {
          le.syncStatus = "dynamic";
          le.syncNote = sc.message || "Dynamic DOM — use Apply via Agent";
        } else {
          le.syncStatus = "error";
          le.syncNote = sc.message || res?.content?.[0]?.text || "Patch failed";
        }
      }
    } catch (err) {
      if (isCurrent()) {
        le.syncStatus = "error";
        le.syncNote = err?.message || String(err);
      }
    }
    if (isCurrent()) {
      updateSyncStatusChip();
    }
  }

  async function syncCurrentEditToFile(forceResetToOrig = false) {
    const req = buildSyncPatchRequest(forceResetToOrig);
    if (!req) return;
    await executeSyncPatchRequest(req);
  }

  function flushPendingSyncToFile() {
    const le = state.liveEdit;
    if (!le.syncDebounceTimer) return;
    clearTimeout(le.syncDebounceTimer);
    le.syncDebounceTimer = null;
    if (!le.syncToFile) return;
    const req = buildSyncPatchRequest(false);
    if (req) {
      executeSyncPatchRequest(req);
    }
  }

  function scheduleFileSync(delayMs = 450) {
    const le = state.liveEdit;
    if (!le.syncToFile) return;
    clearTimeout(le.syncDebounceTimer);
    le.syncDebounceTimer = setTimeout(() => {
      le.syncDebounceTimer = null;
      syncCurrentEditToFile(false);
    }, delayMs);
  }

  function sendLiveStylePatch(styleDelta) {
    if (!state.selectedEl) return;
    const le = state.liveEdit;
    Object.assign(le.styles, styleDelta);
    le.dirty = true;
    postToBridge("bridge:mutate-element", {
      selector: state.selectedEl.selector,
      style: styleDelta,
    });
  }

  function sendLiveTextPatch(nextText) {
    if (!state.selectedEl) return;
    const le = state.liveEdit;
    le.text = nextText;
    le.dirty = true;
    postToBridge("bridge:mutate-element", {
      selector: state.selectedEl.selector,
      text: nextText,
    });
  }

  function scheduleLiveOuterHtmlPatch(rawHtml) {
    if (!state.selectedEl) return;
    const le = state.liveEdit;
    const statusEl = document.getElementById("outerHtmlStatus");
    if (statusEl) {
      statusEl.textContent = "Typing…";
      statusEl.className = "outer-status is-pending";
    }
    clearTimeout(le.outerDebounceTimer);
    le.outerDebounceTimer = setTimeout(() => {
      le.outerDebounceTimer = null;
      if (!state.selectedEl) return;
      le.outerHtmlEdited = true;
      le.styles = {};
      le.text = undefined;
      postToBridge("bridge:mutate-element", {
        selector: state.selectedEl.selector,
        outerHtml: rawHtml,
      });
    }, 240);
  }

  function handleResetElement() {
    if (!state.selectedEl) return;
    postToBridge("bridge:reset-element", {
      selector: state.selectedEl.selector,
    });
  }

  /**
   * Update Inspector readouts in-place on `bridge:element-mutated` WITHOUT
   * replacing innerHTML so active inputs/sliders/textareas NEVER lose focus.
   */
  function updateInspectorLiveReadouts(el) {
    if (!el || !isPane || !state.drawerOpen || state.drawerTab !== "inspector") return;
    const active = document.activeElement;
    const le = state.liveEdit;

    const selCode = document.getElementById("selCode");
    if (selCode) selCode.textContent = el.selector;

    const btnReset = document.getElementById("btnResetEdit");
    if (btnReset) btnReset.hidden = !le.dirty;

    const btnAttach = document.getElementById("btnAttachCtx");
    if (btnAttach) {
      btnAttach.textContent = le.dirty
        ? state.contextAttached
          ? "Diff Attached ✓"
          : "Attach Diff to Prompt"
        : state.contextAttached
          ? "Attached ✓ (Re-Attach)"
          : "Attach to Prompt";
    }
    const btnAsk = document.getElementById("btnAskEdit");
    if (btnAsk) {
      btnAsk.textContent = le.dirty ? "Ask Agent to Apply" : "Ask Agent to Edit";
    }

    const edW = document.getElementById("edWidth");
    if (edW && active !== edW) edW.value = formatNum(el.width);
    const edH = document.getElementById("edHeight");
    if (edH && active !== edH) edH.value = formatNum(el.height);
    const boxPos = document.getElementById("boxPosSub");
    if (boxPos) boxPos.textContent = `x ${formatNum(el.x)}, y ${formatNum(el.y)}`;

    const edFs = document.getElementById("edFontSize");
    if (edFs && active !== edFs) edFs.value = parsePxNumber(el.fontSize);
    const edLh = document.getElementById("edLineHeight");
    if (edLh && active !== edLh) edLh.value = parsePxNumber(el.lineHeight);
    const edFw = document.getElementById("edFontWeight");
    if (edFw && active !== edFw) edFw.value = String(el.fontWeight || "400");

    const fgHex = toValidHex6(el.fgHex, "#0F172A");
    const bgHex = toValidHex6(el.bgHex, "#FFFFFF");
    const swatch = document.getElementById("contrastSwatch");
    if (swatch) {
      swatch.style.color = fgHex;
      swatch.style.background = bgHex;
    }
    const crEl = document.getElementById("contrastRatioVal");
    if (crEl) crEl.textContent = el.ratio != null ? `${el.ratio.toFixed(2)}:1` : "N/A";
    const badgeEl = document.getElementById("wcagBadgeEl");
    if (badgeEl) {
      badgeEl.textContent = el.level;
      badgeEl.className = `wcag-badge ${wcagClass(el.level)}`;
    }
    const edFgColor = document.getElementById("edFgColor");
    if (edFgColor && active !== edFgColor) edFgColor.value = fgHex.toLowerCase();
    const edFgHex = document.getElementById("edFgHex");
    if (edFgHex && active !== edFgHex) edFgHex.value = fgHex;
    const edBgColor = document.getElementById("edBgColor");
    if (edBgColor && active !== edBgColor) edBgColor.value = bgHex.toLowerCase();
    const edBgHex = document.getElementById("edBgHex");
    if (edBgHex && active !== edBgHex) edBgHex.value = bgHex;

    const fgLum = document.getElementById("fgLumVal");
    if (fgLum) fgLum.textContent = el.lFg != null && Number.isFinite(Number(el.lFg)) ? Number(el.lFg).toFixed(3) : "—";
    const bgLum = document.getElementById("bgLumVal");
    if (bgLum) bgLum.textContent = el.lBg != null && Number.isFinite(Number(el.lBg)) ? Number(el.lBg).toFixed(3) : "—";

    const edText = document.getElementById("edText");
    if (edText && active !== edText && el.textEditable) {
      edText.value = el.textValue;
    }

    const effectsSection = document.getElementById("effectsSection");
    if (effectsSection) {
      const nextSig = effectsSignature(el);
      if (nextSig !== state.effectsRenderedSig) {
        renderEffectsSection(effectsSection, el);
      } else {
        updateEffectsReadouts(effectsSection, el, active);
      }
    }

    const textHintEl = document.getElementById("textHintStatus");
    if (textHintEl) {
      textHintEl.textContent = !el.textEditable
        ? "Layout container — edit Outer HTML"
        : el.hasInlineFormatting
          ? "Replaces inline tags • Enter = <br>"
          : "Live • Enter = new line";
      textHintEl.className =
        el.textEditable && el.hasInlineFormatting ? "outer-status is-warn" : "outer-status";
    }

    const edOuter = document.getElementById("edOuterHtml");
    if (edOuter && active !== edOuter) {
      edOuter.value = el.outerHtmlFull || el.outerHtml || "";
    }
    const outerStatus = document.getElementById("outerHtmlStatus");
    if (outerStatus) {
      outerStatus.textContent = le.dirty ? "Live synced ✓" : "";
      outerStatus.className = le.dirty ? "outer-status is-ok" : "outer-status";
    }
    updateSyncStatusChip();
  }

  function updateEffectsReadouts(sectionEl, el, active) {
    const list = Array.isArray(el?.effects) ? el.effects : [];
    for (const ef of list) {
      if (ef.prop === "box-shadow") {
        const sLayers = parseBoxShadowLayers(ef.value);
        const sIdx = clamp(state.shadowLayerIdx || 0, 0, Math.max(0, sLayers.length - 1));
        const curS = sLayers[sIdx] || null;
        const swatchS = sectionEl.querySelector("#shadowSwatch");
        if (swatchS) swatchS.style.boxShadow = miniSwatchShadowCss(curS, true);
        const sumS = sectionEl.querySelector("#shadowSummaryVal");
        if (sumS) sumS.textContent = formatShadowSummary(curS, true);
        if (curS) {
          const setIfIdle = (id, val) => {
            const inp = sectionEl.querySelector(`#${id}`);
            if (inp && active !== inp) inp.value = String(val);
          };
          setIfIdle("edShadowX", curS.x);
          setIfIdle("edShadowY", curS.y);
          setIfIdle("edShadowBlur", curS.blur);
          setIfIdle("edShadowSpread", curS.spread);
          setIfIdle("edShadowColor", curS.hex.toLowerCase());
          setIfIdle("edShadowHex", curS.hex);
          setIfIdle("edShadowAlpha", curS.alpha);
          const si = sectionEl.querySelector("#edShadowInset");
          if (si && active !== si) si.checked = Boolean(curS.inset);
        }
        continue;
      }

      const card = sectionEl.querySelector(`[data-eff-card="${CSS.escape(ef.prop)}"]`);
      if (!card) continue;

      if (ef.prop === "opacity" || ef.prop === "fill-opacity" || ef.prop === "stroke-opacity") {
        const pct = clamp(Math.round(parseFloat(ef.value) * 100), 0, 100);
        const rng = card.querySelector("[data-eff-range]");
        const num = card.querySelector("[data-eff-pct]");
        if (rng && active !== rng) rng.value = String(pct);
        if (num && active !== num) num.value = String(pct);
      } else if (ef.prop === "stroke") {
        const parsed = parseShadowColor(ef.value);
        const sw = parsePxNumber(ef.meta?.width || "1px") || "1";
        const opPct = clamp(Math.round(Number(ef.meta?.opacity ?? 100)), 0, 100);
        const swEl = card.querySelector("[data-stroke-swatch]");
        if (swEl) swEl.style.border = `${Math.max(1, Math.min(4, Number(sw) || 1))}px solid ${parsed.hex}`;
        const cInp = card.querySelector("[data-stroke-color]");
        const hInp = card.querySelector("[data-stroke-hex]");
        const wInp = card.querySelector("[data-stroke-width]");
        const aInp = card.querySelector("[data-stroke-alpha]");
        const dInp = card.querySelector("[data-stroke-dash]");
        if (cInp && active !== cInp) cInp.value = parsed.hex.toLowerCase();
        if (hInp && active !== hInp) hInp.value = parsed.hex;
        if (wInp && active !== wInp) wInp.value = String(sw);
        if (aInp && active !== aInp) aInp.value = String(opPct);
        if (dInp && active !== dInp) dInp.value = String(ef.meta?.dasharray || "");
      } else if (ef.prop === "border" || /^border-(?:top|right|bottom|left)$/.test(ef.prop) || ef.prop === "outline") {
        const b = parseBorderSpec(ef.value);
        const swEl = card.querySelector("[data-border-swatch]");
        if (swEl) swEl.style.border = `${Math.max(1, Math.min(4, b.width))}px ${b.style} ${serializeColorAlpha(b.hex, b.alpha)}`;
        const wInp = card.querySelector("[data-border-width]");
        const sInp = card.querySelector("[data-border-style]");
        const cInp = card.querySelector("[data-border-color]");
        const hInp = card.querySelector("[data-border-hex]");
        const aInp = card.querySelector("[data-border-alpha]");
        if (wInp && active !== wInp) wInp.value = String(b.width);
        if (sInp && active !== sInp) sInp.value = b.style;
        if (cInp && active !== cInp) cInp.value = b.hex.toLowerCase();
        if (hInp && active !== hInp) hInp.value = b.hex;
        if (aInp && active !== aInp) aInp.value = String(b.alpha);
      } else if (ef.prop === "mix-blend-mode") {
        const sel = card.querySelector("[data-blend-select]");
        if (sel && active !== sel) sel.value = ef.value.toLowerCase();
      } else if (ef.prop === "border-radius") {
        const num = card.querySelector("[data-radius-num]");
        const txt = card.querySelector("[data-eff-raw]");
        if (num && active !== num) num.value = parsePxNumber(ef.value);
        if (txt && active !== txt) txt.value = ef.value;
      } else {
        const txt = card.querySelector("[data-eff-raw]");
        if (txt && active !== txt) txt.value = ef.value;
        const cp = card.querySelector("[data-eff-color]");
        const parsedC = parseSingleColorToken(ef.value);
        if (cp && parsedC && active !== cp) cp.value = parsedC.hex.toLowerCase();
      }
    }
  }

  function renderEffectsSection(sectionEl, el) {
    if (!sectionEl || !el) return;
    const effects = Array.isArray(el.effects) ? el.effects : [];
    state.effectsRenderedSig = effectsSignature(el);

    sectionEl.innerHTML = `
      <div class="inspect-label">
        <span>Effects &amp; Styles</span>
        <button class="btn btn-sm ${state.addStyleOpen ? "active" : ""}" type="button" id="btnAddStyle" title="Add any CSS property (e.g. filter, opacity, border, box-shadow, stroke, transform)">+ Style</button>
      </div>
      ${
        state.addStyleOpen
          ? `<div class="add-style-bar" id="addStyleBar">
              <input class="effect-val-input add-style-prop" id="inpAddStyleProp" type="text" placeholder="property (e.g. filter)" aria-label="CSS property name" spellcheck="false" />
              <input class="effect-val-input add-style-val" id="inpAddStyleVal" type="text" placeholder="value (e.g. blur(4px))" aria-label="CSS property value" spellcheck="false" />
              <button class="btn btn-primary btn-sm" type="button" id="btnApplyAddStyle">Add</button>
            </div>`
          : ""
      }
      <div class="effects-stack" id="effectsList"></div>
    `;

    sectionEl.querySelector("#btnAddStyle")?.addEventListener("click", () => {
      state.addStyleOpen = !state.addStyleOpen;
      renderEffectsSection(sectionEl, state.selectedEl || el);
      if (state.addStyleOpen) {
        sectionEl.querySelector("#inpAddStyleProp")?.focus();
      }
    });

    if (state.addStyleOpen) {
      const inpProp = sectionEl.querySelector("#inpAddStyleProp");
      const inpVal = sectionEl.querySelector("#inpAddStyleVal");
      const commitNewStyle = () => {
        let rawProp = (inpProp?.value || "").trim();
        let rawVal = (inpVal?.value || "").trim();
        if (!rawProp) return;
        // Support pasting "filter: blur(4px);" directly into property field
        const colonIdx = rawProp.indexOf(":");
        if (colonIdx > 0 && !rawVal) {
          rawVal = rawProp.slice(colonIdx + 1).replace(/;+\s*$/, "").trim();
          rawProp = rawProp.slice(0, colonIdx).trim();
        }
        rawVal = rawVal.replace(/;+\s*$/, "").trim();
        if (!rawProp || !rawVal) {
          showToast("Enter both a CSS property and value (e.g. filter: blur(4px))", "warn");
          return;
        }
        const cleanProp = rawProp.startsWith("--")
          ? rawProp
          : rawProp.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
        state.addStyleOpen = false;
        sendLiveStylePatch({ [cleanProp]: rawVal });
      };
      sectionEl.querySelector("#btnApplyAddStyle")?.addEventListener("click", commitNewStyle);
      inpProp?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          if (inpProp.value.includes(":") || (inpVal?.value || "").trim()) commitNewStyle();
          else inpVal?.focus();
        } else if (ev.key === "Escape") {
          state.addStyleOpen = false;
          renderEffectsSection(sectionEl, state.selectedEl || el);
        }
      });
      inpVal?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commitNewStyle();
        } else if (ev.key === "Escape") {
          state.addStyleOpen = false;
          renderEffectsSection(sectionEl, state.selectedEl || el);
        }
      });
    }

    const listEl = sectionEl.querySelector("#effectsList");
    if (!listEl || effects.length === 0) return;

    for (const ef of effects) {
      const cardWrap = document.createElement("div");

      // 1. Shadow Card (box-shadow / text-shadow)
      if (ef.prop === "box-shadow" || ef.prop === "text-shadow") {
        const isBox = ef.prop === "box-shadow";
        const sLayers = parseBoxShadowLayers(ef.value);
        if (sLayers.length === 0) continue;
        const sIdx = isBox ? clamp(state.shadowLayerIdx || 0, 0, sLayers.length - 1) : 0;
        if (isBox) state.shadowLayerIdx = sIdx;
        const curS = sLayers[sIdx];
        cardWrap.className = "contrast-card shadow-card effect-card";
        if (isBox) cardWrap.id = "edBoxShadow";
        cardWrap.dataset.effCard = ef.prop;
        cardWrap.innerHTML = `
          <div class="effect-card-head">
            <span class="effect-card-title">
              <span class="shadow-swatch" ${isBox ? 'id="shadowSwatch"' : "data-shadow-swatch"} style="box-shadow:${escHtml(miniSwatchShadowCss(curS, isBox))};"></span>
              <span>${escHtml(formatEffectTitle(ef.prop))}</span>
            </span>
            <div style="display:flex;gap:4px;align-items:center;">
              ${
                sLayers.length > 1
                  ? `<select class="card-select shadow-layer-select" ${isBox ? 'id="edShadowLayer"' : "data-shadow-layer"} aria-label="Shadow layer">
                      ${sLayers
                        .map((_, i) => `<option value="${i}" ${i === sIdx ? "selected" : ""}>L${i + 1}/${sLayers.length}</option>`)
                        .join("")}
                    </select>`
                  : ""
              }
              <button class="btn btn-sm" type="button" ${isBox ? 'id="btnClearShadow"' : "data-eff-off"} title="Remove ${escHtml(ef.prop)}">None</button>
            </div>
          </div>
          <div class="contrast-top">
            <span class="shadow-summary" ${isBox ? 'id="shadowSummaryVal"' : "data-shadow-summary"}>${escHtml(formatShadowSummary(curS, isBox))}</span>
            ${
              isBox
                ? `<label class="shadow-inset-toggle" title="Toggle inset shadow">
                    <input type="checkbox" id="edShadowInset" ${curS.inset ? "checked" : ""} />
                    <span>Inset</span>
                  </label>`
                : ""
            }
          </div>
          <div class="inline-edit-row">
            <label class="mini-field"><span>X</span><input class="card-num-input" ${isBox ? 'id="edShadowX"' : "data-sh-x"} type="number" step="1" value="${escHtml(String(curS.x))}" aria-label="${escHtml(ef.prop)} X offset px" /></label>
            <label class="mini-field"><span>Y</span><input class="card-num-input" ${isBox ? 'id="edShadowY"' : "data-sh-y"} type="number" step="1" value="${escHtml(String(curS.y))}" aria-label="${escHtml(ef.prop)} Y offset px" /></label>
            <label class="mini-field"><span>B</span><input class="card-num-input" ${isBox ? 'id="edShadowBlur"' : "data-sh-b"} type="number" min="0" step="1" value="${escHtml(String(curS.blur))}" aria-label="${escHtml(ef.prop)} blur px" /></label>
            ${
              isBox
                ? `<label class="mini-field"><span>S</span><input class="card-num-input" id="edShadowSpread" type="number" step="1" value="${escHtml(String(curS.spread))}" aria-label="Shadow spread px" /></label>`
                : ""
            }
          </div>
          <div class="color-edit-item">
            <span class="color-edit-lbl">CL</span>
            <input class="color-picker-input" ${isBox ? 'id="edShadowColor"' : "data-sh-color"} type="color" value="${escHtml(curS.hex.toLowerCase())}" aria-label="${escHtml(ef.prop)} color" />
            <input class="hex-input" ${isBox ? 'id="edShadowHex"' : "data-sh-hex"} type="text" value="${escHtml(curS.hex)}" maxlength="9" aria-label="${escHtml(ef.prop)} hex" />
            <label class="shadow-alpha-field"><span>&alpha;</span><input class="card-num-input shadow-alpha-input" ${isBox ? 'id="edShadowAlpha"' : "data-sh-alpha"} type="number" min="0" max="100" step="5" value="${escHtml(String(curS.alpha))}" aria-label="${escHtml(ef.prop)} opacity percent" /><span>%</span></label>
          </div>
        `;
        let localIdx = sIdx;
        const emitShadowUpdate = (patchFn) => {
          const curEf = (state.selectedEl?.effects || []).find((x) => x.prop === ef.prop);
          const rawStr = curEf ? curEf.value : isBox ? state.selectedEl?.boxShadow : ef.value;
          const layers = parseBoxShadowLayers(rawStr);
          if (layers.length === 0) return;
          const idx = clamp(isBox ? state.shadowLayerIdx || 0 : localIdx, 0, layers.length - 1);
          patchFn(layers[idx]);
          const nextCss = serializeShadowLayers(layers, isBox);
          const sw = cardWrap.querySelector(isBox ? "#shadowSwatch" : "[data-shadow-swatch]");
          if (sw) sw.style.boxShadow = miniSwatchShadowCss(layers[idx], isBox);
          const sum = cardWrap.querySelector(isBox ? "#shadowSummaryVal" : "[data-shadow-summary]");
          if (sum) sum.textContent = formatShadowSummary(layers[idx], isBox);
          sendLiveStylePatch({ [ef.prop]: nextCss });
        };

        cardWrap.querySelector(isBox ? "#edShadowLayer" : "[data-shadow-layer]")?.addEventListener("change", (ev) => {
          localIdx = Number(ev.target.value) || 0;
          if (isBox) state.shadowLayerIdx = localIdx;
          renderEffectsSection(sectionEl, state.selectedEl || el);
        });
        cardWrap.querySelector(isBox ? "#btnClearShadow" : "[data-eff-off]")?.addEventListener("click", () => {
          sendLiveStylePatch({ [ef.prop]: "none" });
        });
        cardWrap.querySelector("#edShadowInset")?.addEventListener("change", (ev) => {
          emitShadowUpdate((l) => { l.inset = Boolean(ev.target.checked); });
        });
        cardWrap.querySelector(isBox ? "#edShadowX" : "[data-sh-x]")?.addEventListener("input", (ev) => {
          const n = parseFloat(ev.target.value);
          if (Number.isFinite(n)) emitShadowUpdate((l) => { l.x = n; });
        });
        cardWrap.querySelector(isBox ? "#edShadowY" : "[data-sh-y]")?.addEventListener("input", (ev) => {
          const n = parseFloat(ev.target.value);
          if (Number.isFinite(n)) emitShadowUpdate((l) => { l.y = n; });
        });
        cardWrap.querySelector(isBox ? "#edShadowBlur" : "[data-sh-b]")?.addEventListener("input", (ev) => {
          const n = parseFloat(ev.target.value);
          if (Number.isFinite(n) && n >= 0) emitShadowUpdate((l) => { l.blur = n; });
        });
        cardWrap.querySelector("#edShadowSpread")?.addEventListener("input", (ev) => {
          const n = parseFloat(ev.target.value);
          if (Number.isFinite(n)) emitShadowUpdate((l) => { l.spread = n; });
        });
        const shColor = cardWrap.querySelector(isBox ? "#edShadowColor" : "[data-sh-color]");
        const shHex = cardWrap.querySelector(isBox ? "#edShadowHex" : "[data-sh-hex]");
        shColor?.addEventListener("input", () => {
          const hex = shColor.value.toUpperCase();
          if (shHex) shHex.value = hex;
          emitShadowUpdate((l) => { l.hex = hex; });
        });
        shHex?.addEventListener("input", () => {
          const v = shHex.value.trim();
          if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v)) {
            const hex6 = toValidHex6(v, "#0F172A");
            if (shColor) shColor.value = hex6.toLowerCase();
            emitShadowUpdate((l) => { l.hex = hex6; });
          }
        });
        cardWrap.querySelector(isBox ? "#edShadowAlpha" : "[data-sh-alpha]")?.addEventListener("input", (ev) => {
          const n = parseFloat(ev.target.value);
          if (Number.isFinite(n)) emitShadowUpdate((l) => { l.alpha = clamp(n, 0, 100); });
        });
        listEl.appendChild(cardWrap);
        continue;
      }

      // 2. SVG Stroke Card
      if (ef.prop === "stroke") {
        const parsed = parseShadowColor(ef.value);
        const sw = parsePxNumber(ef.meta?.width || "1px") || "1";
        const opPct = clamp(Math.round(Number(ef.meta?.opacity ?? 100)), 0, 100);
        const dash = String(ef.meta?.dasharray || "");
        cardWrap.className = "contrast-card effect-card";
        cardWrap.dataset.effCard = "stroke";
        cardWrap.innerHTML = `
          <div class="effect-card-head">
            <span class="effect-card-title">
              <span class="effect-swatch-line" data-stroke-swatch style="border:${Math.max(1, Math.min(4, Number(sw) || 1))}px solid ${escHtml(parsed.hex)};"></span>
              <span>Stroke</span>
            </span>
            <button class="btn btn-sm" type="button" data-eff-off title="Remove stroke">None</button>
          </div>
          <div class="color-edit-item">
            <span class="color-edit-lbl">CL</span>
            <input class="color-picker-input" data-stroke-color type="color" value="${escHtml(parsed.hex.toLowerCase())}" aria-label="Stroke color" />
            <input class="hex-input" data-stroke-hex type="text" value="${escHtml(parsed.hex)}" maxlength="9" aria-label="Stroke hex" />
            <label class="shadow-alpha-field"><span>&alpha;</span><input class="card-num-input shadow-alpha-input" data-stroke-alpha type="number" min="0" max="100" step="5" value="${escHtml(String(opPct))}" aria-label="Stroke opacity percent" /><span>%</span></label>
          </div>
          <div class="inline-edit-row">
            <label class="mini-field"><span>W</span><input class="card-num-input" data-stroke-width type="number" min="0" step="0.5" value="${escHtml(String(sw))}" aria-label="Stroke width px" /></label>
            <label class="mini-field" style="flex:1.6 1 0%"><span>Dash</span><input class="effect-val-input" data-stroke-dash type="text" value="${escHtml(dash)}" placeholder="none (e.g. 4 2)" aria-label="Stroke dasharray" /></label>
          </div>
        `;
        const cInp = cardWrap.querySelector("[data-stroke-color]");
        const hInp = cardWrap.querySelector("[data-stroke-hex]");
        const wInp = cardWrap.querySelector("[data-stroke-width]");
        const aInp = cardWrap.querySelector("[data-stroke-alpha]");
        const dInp = cardWrap.querySelector("[data-stroke-dash]");
        cardWrap.querySelector("[data-eff-off]")?.addEventListener("click", () => {
          sendLiveStylePatch({ stroke: "none" });
        });
        cInp?.addEventListener("input", () => {
          const hex = cInp.value.toUpperCase();
          if (hInp) hInp.value = hex;
          sendLiveStylePatch({ stroke: hex });
        });
        hInp?.addEventListener("input", () => {
          const v = hInp.value.trim();
          if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v)) {
            const hex6 = toValidHex6(v, "#0F172A");
            if (cInp) cInp.value = hex6.toLowerCase();
            sendLiveStylePatch({ stroke: hex6 });
          }
        });
        wInp?.addEventListener("input", () => {
          const n = parseFloat(wInp.value);
          if (Number.isFinite(n) && n >= 0) sendLiveStylePatch({ "stroke-width": `${n}px` });
        });
        aInp?.addEventListener("input", () => {
          const n = parseFloat(aInp.value);
          if (Number.isFinite(n)) sendLiveStylePatch({ "stroke-opacity": String(Number((clamp(n, 0, 100) / 100).toFixed(2))) });
        });
        dInp?.addEventListener("change", () => {
          const v = dInp.value.trim();
          sendLiveStylePatch({ "stroke-dasharray": v || "none" });
        });
        listEl.appendChild(cardWrap);
        continue;
      }

      // 3. Border / Outline Card
      if (ef.prop === "border" || /^border-(?:top|right|bottom|left)$/.test(ef.prop) || ef.prop === "outline") {
        const b = parseBorderSpec(ef.value);
        cardWrap.className = "contrast-card effect-card";
        cardWrap.dataset.effCard = ef.prop;
        cardWrap.innerHTML = `
          <div class="effect-card-head">
            <span class="effect-card-title">
              <span class="effect-swatch-line" data-border-swatch style="border:${Math.max(1, Math.min(4, b.width))}px ${escHtml(b.style)} ${escHtml(serializeColorAlpha(b.hex, b.alpha))};"></span>
              <span>${escHtml(formatEffectTitle(ef.prop))}</span>
            </span>
            <button class="btn btn-sm" type="button" data-eff-off title="Remove ${escHtml(ef.prop)}">None</button>
          </div>
          <div class="inline-edit-row">
            <label class="mini-field"><span>W</span><input class="card-num-input" data-border-width type="number" min="0" step="1" value="${escHtml(String(b.width))}" aria-label="${escHtml(ef.prop)} width px" /></label>
            <select class="card-select" data-border-style aria-label="${escHtml(ef.prop)} style">
              ${BORDER_STYLES.map((st) => `<option value="${st}" ${st === b.style ? "selected" : ""}>${st}</option>`).join("")}
            </select>
          </div>
          <div class="color-edit-item">
            <span class="color-edit-lbl">CL</span>
            <input class="color-picker-input" data-border-color type="color" value="${escHtml(b.hex.toLowerCase())}" aria-label="${escHtml(ef.prop)} color" />
            <input class="hex-input" data-border-hex type="text" value="${escHtml(b.hex)}" maxlength="9" aria-label="${escHtml(ef.prop)} hex" />
            <label class="shadow-alpha-field"><span>&alpha;</span><input class="card-num-input shadow-alpha-input" data-border-alpha type="number" min="0" max="100" step="5" value="${escHtml(String(b.alpha))}" aria-label="${escHtml(ef.prop)} opacity percent" /><span>%</span></label>
          </div>
        `;
        const wInp = cardWrap.querySelector("[data-border-width]");
        const sInp = cardWrap.querySelector("[data-border-style]");
        const cInp = cardWrap.querySelector("[data-border-color]");
        const hInp = cardWrap.querySelector("[data-border-hex]");
        const aInp = cardWrap.querySelector("[data-border-alpha]");
        const emitBorder = () => {
          const w = Math.max(0, cleanShadowPx(parseFloat(wInp?.value ?? b.width)));
          const st = sInp?.value || "solid";
          const col = serializeColorAlpha(hInp?.value || cInp?.value || b.hex, aInp?.value ?? 100);
          sendLiveStylePatch({ [ef.prop]: `${w}px ${st} ${col}` });
        };
        cardWrap.querySelector("[data-eff-off]")?.addEventListener("click", () => {
          sendLiveStylePatch({ [ef.prop]: "none" });
        });
        wInp?.addEventListener("input", emitBorder);
        sInp?.addEventListener("change", emitBorder);
        cInp?.addEventListener("input", () => {
          if (hInp) hInp.value = cInp.value.toUpperCase();
          emitBorder();
        });
        hInp?.addEventListener("input", () => {
          const v = hInp.value.trim();
          if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v)) {
            const hex6 = toValidHex6(v, "#0F172A");
            if (cInp) cInp.value = hex6.toLowerCase();
            emitBorder();
          }
        });
        aInp?.addEventListener("input", emitBorder);
        listEl.appendChild(cardWrap);
        continue;
      }

      // 4. Opacity Slider Card (opacity / fill-opacity / stroke-opacity)
      if (ef.prop === "opacity" || ef.prop === "fill-opacity" || ef.prop === "stroke-opacity") {
        const pct = clamp(Math.round(parseFloat(ef.value) * 100), 0, 100);
        cardWrap.className = "contrast-card effect-card";
        cardWrap.dataset.effCard = ef.prop;
        cardWrap.innerHTML = `
          <div class="effect-card-head">
            <span class="effect-card-title">${escHtml(formatEffectTitle(ef.prop))}</span>
            <button class="btn btn-sm" type="button" data-eff-off title="Reset ${escHtml(ef.prop)} to 100%">100%</button>
          </div>
          <div class="effect-range-row">
            <input class="effect-range" data-eff-range type="range" min="0" max="100" step="1" value="${pct}" aria-label="${escHtml(ef.prop)} slider" />
            <label class="shadow-alpha-field"><input class="card-num-input shadow-alpha-input" data-eff-pct type="number" min="0" max="100" step="1" value="${pct}" aria-label="${escHtml(ef.prop)} percent" /><span>%</span></label>
          </div>
        `;
        const rng = cardWrap.querySelector("[data-eff-range]");
        const num = cardWrap.querySelector("[data-eff-pct]");
        const applyOp = (valPct) => {
          const c = clamp(Math.round(Number(valPct)), 0, 100);
          sendLiveStylePatch({ [ef.prop]: String(Number((c / 100).toFixed(2))) });
        };
        cardWrap.querySelector("[data-eff-off]")?.addEventListener("click", () => {
          sendLiveStylePatch({ [ef.prop]: "1" });
        });
        rng?.addEventListener("input", () => {
          if (num) num.value = rng.value;
          applyOp(rng.value);
        });
        num?.addEventListener("input", () => {
          const n = parseFloat(num.value);
          if (Number.isFinite(n)) {
            if (rng) rng.value = String(clamp(Math.round(n), 0, 100));
            applyOp(n);
          }
        });
        listEl.appendChild(cardWrap);
        continue;
      }

      // 5. Filter / Backdrop-Filter Card (dynamically parses all CSS filter functions)
      if (ef.prop === "filter" || ef.prop === "backdrop-filter") {
        const fns = parseFilterFunctions(ef.value);
        cardWrap.className = "contrast-card effect-card";
        cardWrap.dataset.effCard = ef.prop;
        const rowsHtml = fns.length
          ? fns
              .map((fn, idx) => {
                const scalarM = /^([-+]?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/i.exec(fn.args);
                if (scalarM) {
                  const unit = scalarM[2] || "";
                  const step = unit === "px" || unit === "deg" ? "1" : unit === "%" ? "5" : "0.05";
                  return `
                    <div class="effect-filter-row" data-fn-idx="${idx}">
                      <span class="effect-fn-name">${escHtml(fn.name)}</span>
                      <input class="card-num-input" data-fn-num="${idx}" data-fn-unit="${escHtml(unit)}" type="number" step="${step}" value="${escHtml(scalarM[1])}" aria-label="${escHtml(ef.prop)} ${escHtml(fn.name)}" />
                      ${unit ? `<span class="unit-label">${escHtml(unit)}</span>` : ""}
                    </div>`;
                }
                return `
                  <div class="effect-filter-row" data-fn-idx="${idx}">
                    <span class="effect-fn-name">${escHtml(fn.name)}</span>
                    <input class="effect-val-input" data-fn-raw="${idx}" type="text" value="${escHtml(fn.args)}" aria-label="${escHtml(ef.prop)} ${escHtml(fn.name)}" spellcheck="false" />
                  </div>`;
              })
              .join("")
          : `<input class="effect-val-input" data-eff-raw type="text" value="${escHtml(ef.value)}" aria-label="${escHtml(ef.prop)}" spellcheck="false" />`;

        cardWrap.innerHTML = `
          <div class="effect-card-head">
            <span class="effect-card-title">${escHtml(formatEffectTitle(ef.prop))}</span>
            <button class="btn btn-sm" type="button" data-eff-off title="Remove ${escHtml(ef.prop)}">None</button>
          </div>
          ${rowsHtml}
        `;
        cardWrap.querySelector("[data-eff-off]")?.addEventListener("click", () => {
          sendLiveStylePatch({ [ef.prop]: "none" });
        });
        if (fns.length) {
          const curFns = fns.map((f) => ({ ...f }));
          for (const inp of cardWrap.querySelectorAll("[data-fn-num]")) {
            inp.addEventListener("input", () => {
              const idx = Number(inp.dataset.fnIdx ?? inp.dataset.fnNum);
              const n = parseFloat(inp.value);
              if (!Number.isFinite(n) || !curFns[idx]) return;
              curFns[idx].args = `${n}${inp.dataset.fnUnit || ""}`;
              sendLiveStylePatch({ [ef.prop]: serializeFilterFunctions(curFns) });
            });
          }
          for (const inp of cardWrap.querySelectorAll("[data-fn-raw]")) {
            inp.addEventListener("change", () => {
              const idx = Number(inp.dataset.fnRaw);
              if (!curFns[idx]) return;
              curFns[idx].args = inp.value.trim();
              sendLiveStylePatch({ [ef.prop]: serializeFilterFunctions(curFns) });
            });
          }
        } else {
          cardWrap.querySelector("[data-eff-raw]")?.addEventListener("change", (ev) => {
            const v = ev.target.value.trim();
            sendLiveStylePatch({ [ef.prop]: v || "none" });
          });
        }
        listEl.appendChild(cardWrap);
        continue;
      }

      // 6. Border Radius Card
      if (ef.prop === "border-radius") {
        const uniformPx = /^(\d+(?:\.\d+)?)px$/i.exec(ef.value.trim());
        cardWrap.className = "contrast-card effect-card";
        cardWrap.dataset.effCard = "border-radius";
        cardWrap.innerHTML = `
          <div class="effect-card-head">
            <span class="effect-card-title">Border Radius</span>
            <button class="btn btn-sm" type="button" data-eff-off title="Reset border-radius to 0">0px</button>
          </div>
          ${
            uniformPx
              ? `<label class="mini-field"><span>R</span><input class="card-num-input" data-radius-num type="number" min="0" step="1" value="${escHtml(uniformPx[1])}" aria-label="Border radius px" /><span class="unit-label">px</span></label>`
              : `<input class="effect-val-input" data-eff-raw type="text" value="${escHtml(ef.value)}" aria-label="Border radius" spellcheck="false" />`
          }
        `;
        cardWrap.querySelector("[data-eff-off]")?.addEventListener("click", () => {
          sendLiveStylePatch({ "border-radius": "0px" });
        });
        cardWrap.querySelector("[data-radius-num]")?.addEventListener("input", (ev) => {
          const n = parseFloat(ev.target.value);
          if (Number.isFinite(n) && n >= 0) sendLiveStylePatch({ "border-radius": `${n}px` });
        });
        cardWrap.querySelector("[data-eff-raw]")?.addEventListener("change", (ev) => {
          sendLiveStylePatch({ "border-radius": ev.target.value.trim() || "0px" });
        });
        listEl.appendChild(cardWrap);
        continue;
      }

      // 7. Mix Blend Mode Card
      if (ef.prop === "mix-blend-mode") {
        const curMode = ef.value.toLowerCase();
        cardWrap.className = "contrast-card effect-card";
        cardWrap.dataset.effCard = "mix-blend-mode";
        cardWrap.innerHTML = `
          <div class="effect-card-head">
            <span class="effect-card-title">Blend Mode</span>
            <button class="btn btn-sm" type="button" data-eff-off title="Reset blend mode">Normal</button>
          </div>
          <select class="card-select" data-blend-select aria-label="Mix blend mode">
            ${BLEND_MODES.map((m) => `<option value="${m}" ${m === curMode ? "selected" : ""}>${m}</option>`).join("")}
          </select>
        `;
        cardWrap.querySelector("[data-eff-off]")?.addEventListener("click", () => {
          sendLiveStylePatch({ "mix-blend-mode": "normal" });
        });
        cardWrap.querySelector("[data-blend-select]")?.addEventListener("change", (ev) => {
          sendLiveStylePatch({ "mix-blend-mode": ev.target.value });
        });
        listEl.appendChild(cardWrap);
        continue;
      }

      // 8. Universal Generic CSS Property Card (transform, clip-path, background-image, any CSS prop / --var)
      const singleCol = parseSingleColorToken(ef.value);
      cardWrap.className = "contrast-card effect-card";
      cardWrap.dataset.effCard = ef.prop;
      cardWrap.innerHTML = `
        <div class="effect-card-head">
          <span class="effect-card-title effect-prop-raw" title="${escHtml(ef.prop)}">${escHtml(ef.prop)}</span>
          <button class="btn btn-sm" type="button" data-eff-off title="Clear ${escHtml(ef.prop)}">Off</button>
        </div>
        <div class="color-edit-item">
          ${
            singleCol
              ? `<input class="color-picker-input" data-eff-color type="color" value="${escHtml(singleCol.hex.toLowerCase())}" aria-label="${escHtml(ef.prop)} color" />`
              : ""
          }
          <input class="effect-val-input" data-eff-raw type="text" value="${escHtml(ef.value)}" aria-label="${escHtml(ef.prop)} value" spellcheck="false" />
        </div>
      `;
      const rawInp = cardWrap.querySelector("[data-eff-raw]");
      const colInp = cardWrap.querySelector("[data-eff-color]");
      cardWrap.querySelector("[data-eff-off]")?.addEventListener("click", () => {
        sendLiveStylePatch({ [ef.prop]: ef.offValue });
      });
      colInp?.addEventListener("input", () => {
        const hex = colInp.value.toUpperCase();
        if (rawInp) rawInp.value = hex;
        sendLiveStylePatch({ [ef.prop]: hex });
      });
      rawInp?.addEventListener("change", () => {
        const v = rawInp.value.trim();
        sendLiveStylePatch({ [ef.prop]: v || ef.offValue });
      });
      rawInp?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          const v = rawInp.value.trim();
          sendLiveStylePatch({ [ef.prop]: v || ef.offValue });
        }
      });
      listEl.appendChild(cardWrap);
    }
  }

  function renderInspectorDrawerBody(container) {
    const el = state.selectedEl;
    if (!el) {
      container.innerHTML = `
        <div class="empty-card" style="box-shadow:none">
          <h3 class="empty-card-title">Click-to-Agent DOM Inspector</h3>
          <p class="empty-card-desc">
            Enable <strong>Inspect</strong> in the toolbar and click any visible element inside the preview stage to inspect and live-edit its colors, dimensions, typography, text, or Outer HTML.
          </p>
          <div>
            <button class="btn btn-primary" type="button" id="btnEnableInspectInline">
              ${state.inspect ? "Inspect Active — Click Element" : "Enable Inspect Mode"}
            </button>
          </div>
        </div>
      `;
      const btn = container.querySelector("#btnEnableInspectInline");
      if (btn) {
        btn.addEventListener("click", () => {
          if (!state.inspect) toggleInspect(true);
        });
      }
      return;
    }

    const hostReady = Boolean(state.app && state.connected);
    const canContext = hostReady && Boolean(state.caps?.updateModelContext);
    const canMessage = hostReady && Boolean(state.caps?.message);
    const canFileSync = hostReady && Boolean(state.filePath);
    const le = state.liveEdit;
    const ratioStr = el.ratio != null ? `${el.ratio.toFixed(2)}:1` : "N/A";
    const lFgStr = el.lFg != null && Number.isFinite(Number(el.lFg)) ? Number(el.lFg).toFixed(3) : "—";
    const lBgStr = el.lBg != null && Number.isFinite(Number(el.lBg)) ? Number(el.lBg).toFixed(3) : "—";
    const fgHex = toValidHex6(el.fgHex, "#0F172A");
    const bgHex = toValidHex6(el.bgHex, "#FFFFFF");
    const fsNum = parsePxNumber(el.fontSize);
    const lhNum = parsePxNumber(el.lineHeight);
    const fwVal = String(el.fontWeight || "400");
    const outerSource = el.outerHtmlFull || el.outerHtml || "";

    const stackLayers = (el.layers || []).filter((l) => l.group === "stack");
    const treeLayers = (el.layers || []).filter((l) => l.group === "tree");
    const hasLayers = stackLayers.length > 0 || treeLayers.length > 0;
    const textHintLabel = !el.textEditable
      ? "Layout container — edit Outer HTML"
      : el.hasInlineFormatting
        ? "Replaces inline tags • Enter = <br>"
        : "Live • Enter = new line";
    const textHintClass =
      el.textEditable && el.hasInlineFormatting ? "outer-status is-warn" : "outer-status";

    container.innerHTML = `
      <div class="inspect-section">
        <div class="inspect-label">
          <span>Selector</span>
          <div style="display:flex;gap:4px;align-items:center;">
            ${
              hasLayers
                ? `<button class="btn btn-sm ${state.layersOpen ? "active" : ""}" type="button" id="btnLayersToggle" aria-expanded="${String(state.layersOpen)}" title="Pick element from Z-stack or DOM hierarchy">Layers ${state.layersOpen ? "&#x25B4;" : "&#x25BE;"}</button>`
                : ""
            }
            <button class="btn btn-sm" type="button" id="btnResetEdit" ${le.dirty ? "" : "hidden"} title="Revert live edits on this element">Reset</button>
            <button class="btn btn-sm" type="button" id="btnCopySel">Copy</button>
          </div>
        </div>
        <div class="selector-row">
          <code class="selector-code" id="selCode">${escHtml(el.selector)}</code>
        </div>
        ${
          hasLayers && state.layersOpen
            ? `<div class="layers-dropdown" id="layersMenu" role="listbox" aria-label="DOM Layers">
                ${
                  stackLayers.length > 0
                    ? `<div class="layers-group-hdr">Under Cursor (Z-Stack)</div>
                       ${stackLayers
                         .map(
                           (l, idx) =>
                             `<button class="layer-row ${l.current ? "is-current" : ""}" type="button" role="option" aria-selected="${String(Boolean(l.current))}" data-layer-group="stack" data-layer-idx="${idx}" title="${escHtml(l.selector)}">
                                <span class="layer-lbl">${escHtml(l.label)}</span>
                                ${l.previewText ? `<span class="layer-preview">${escHtml(l.previewText)}</span>` : ""}
                              </button>`
                         )
                         .join("")}`
                    : ""
                }
                ${
                  treeLayers.length > 0
                    ? `<div class="layers-group-hdr">DOM Hierarchy</div>
                       ${treeLayers
                         .map(
                           (l, idx) =>
                             `<button class="layer-row ${l.current ? "is-current" : ""}" type="button" role="option" aria-selected="${String(Boolean(l.current))}" data-layer-group="tree" data-layer-idx="${idx}" style="padding-left:${6 + Math.min(l.depth, 6) * 10}px" title="${escHtml(l.selector)}">
                                <span class="layer-indent">${l.current ? "&#x25B8;" : l.depth > 0 ? "&#x2514;" : "&#x2022;"}</span>
                                <span class="layer-lbl">${escHtml(l.label)}</span>
                                ${l.previewText ? `<span class="layer-preview">${escHtml(l.previewText)}</span>` : ""}
                              </button>`
                         )
                         .join("")}`
                    : ""
                }
              </div>`
            : ""
        }
        ${
          Array.isArray(el.ancestors) && el.ancestors.length > 0
            ? `<div class="dom-breadcrumb" id="domBreadcrumb" aria-label="DOM Ancestors">
                ${el.ancestors
                  .map(
                    (a, idx) =>
                      `<button class="crumb-btn" type="button" data-crumb-idx="${idx}" title="Select ${escHtml(a.selector)}">${escHtml(a.label)}</button><span class="crumb-sep">&rsaquo;</span>`
                  )
                  .join("")}
                <span class="crumb-cur">${escHtml(el.id ? `#${el.id}` : el.tag)}</span>
              </div>`
            : ""
        }
      </div>

      <div class="inspect-actions">
        ${
          canContext
            ? `<button class="btn btn-primary btn-sm" type="button" id="btnAttachCtx">${
                le.dirty
                  ? state.contextAttached
                    ? "Diff Attached ✓"
                    : "Attach Diff to Prompt"
                  : state.contextAttached
                    ? "Attached ✓ (Re-Attach)"
                    : "Attach to Prompt"
              }</button>
               <button class="btn btn-sm" type="button" id="btnClearCtx">Clear Context</button>`
            : ""
        }
        ${
          canMessage
            ? `<button class="btn btn-sm" type="button" id="btnAskEdit">${
                le.dirty ? "Ask Agent to Apply" : "Ask Agent to Edit"
              }</button>`
            : ""
        }
        <button class="btn btn-sm" type="button" id="btnCopyMd">Copy Markdown</button>
      </div>
      ${
        state.standalone
          ? `<div class="host-hint-note">Standalone browser tab — open in Antigravity Side Pane (<code>ISCV Live Preview</code>) to attach context or sync edits directly to file.</div>`
          : ""
      }
      ${
        canFileSync
          ? `<div class="edit-sync-bar">
              <label class="sync-toggle-label" title="Automatically write static HTML/SVG edits back to the source file on disk (debounced 450 ms, zero self-reload flicker)">
                <input type="checkbox" id="chkSyncFile" ${le.syncToFile ? "checked" : ""} />
                <span>Sync to File</span>
              </label>
              <span class="sync-status-chip" id="syncStatusChip">Preview only</span>
            </div>`
          : ""
      }

      <div class="spec-grid">
        <div class="spec-card">
          <span class="spec-key">Bounding Box (px)</span>
          <div class="inline-edit-row">
            <label class="mini-field"><span>W</span><input class="card-num-input" id="edWidth" type="number" min="0" step="1" value="${escHtml(formatNum(el.width))}" aria-label="Width px" /></label>
            <span class="mini-sep">&times;</span>
            <label class="mini-field"><span>H</span><input class="card-num-input" id="edHeight" type="number" min="0" step="1" value="${escHtml(formatNum(el.height))}" aria-label="Height px" /></label>
          </div>
          <span class="spec-sub" id="boxPosSub">x ${formatNum(el.x)}, y ${formatNum(el.y)}</span>
        </div>
        <div class="spec-card">
          <span class="spec-key">Typography (px)</span>
          <div class="inline-edit-row">
            <label class="mini-field"><span>S</span><input class="card-num-input" id="edFontSize" type="number" min="1" max="400" step="1" value="${escHtml(fsNum)}" aria-label="Font size px" /></label>
            <span class="mini-sep">/</span>
            <label class="mini-field"><span>L</span><input class="card-num-input" id="edLineHeight" type="number" min="1" max="400" step="1" value="${escHtml(lhNum)}" aria-label="Line height px" /></label>
          </div>
          <div class="typo-sub-row">
            <select class="card-select" id="edFontWeight" aria-label="Font weight">
              ${Array.from(new Set(["300", "400", "500", "600", "700", "800", "900", ...(fwVal && /^\d+$/.test(fwVal) ? [fwVal] : [])]))
                .sort((a, b) => Number(a) - Number(b))
                .map((w) => `<option value="${w}" ${fwVal === w ? "selected" : ""}>${w}</option>`)
                .join("")}
            </select>
            <span class="spec-sub" title="${escHtml(el.fontFamily)}">${escHtml(el.fontFamily || "inherit")}</span>
          </div>
        </div>
      </div>

      <div class="inspect-section">
        <div class="inspect-label"><span>Colors &amp; Live WCAG 2.1 Contrast</span></div>
        <div class="contrast-card">
          <div class="contrast-top">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="contrast-swatch" id="contrastSwatch" style="color:${escHtml(fgHex)};background:${escHtml(bgHex)};">Aa</span>
              <span class="contrast-ratio" id="contrastRatioVal">${escHtml(ratioStr)}</span>
            </div>
            <span class="wcag-badge ${wcagClass(el.level)}" id="wcagBadgeEl">${escHtml(el.level)}</span>
          </div>
          <div class="color-edit-grid">
            <div class="color-edit-item">
              <span class="color-edit-lbl">FG</span>
              <input class="color-picker-input" id="edFgColor" type="color" value="${escHtml(fgHex.toLowerCase())}" aria-label="Foreground color" />
              <input class="hex-input" id="edFgHex" type="text" value="${escHtml(fgHex)}" maxlength="9" aria-label="Foreground hex" />
              <span class="lum-sub">L <span id="fgLumVal">${lFgStr}</span></span>
            </div>
            <div class="color-edit-item">
              <span class="color-edit-lbl">BG</span>
              <input class="color-picker-input" id="edBgColor" type="color" value="${escHtml(bgHex.toLowerCase())}" aria-label="Background color" />
              <input class="hex-input" id="edBgHex" type="text" value="${escHtml(bgHex)}" maxlength="9" aria-label="Background hex" />
              <span class="lum-sub">L <span id="bgLumVal">${lBgStr}</span></span>
            </div>
          </div>
          ${el.bgEstimated ? `<span class="estimated-note">(background estimated)</span>` : ""}
        </div>
      </div>
      <div class="inspect-section" id="effectsSection"></div>

      <div class="inspect-section">
        <div class="inspect-label">
          <span>Text Content</span>
          <span class="${textHintClass}" id="textHintStatus">${escHtml(textHintLabel)}</span>
        </div>
        <textarea class="code-editor live-text-editor" id="edText" rows="2" ${el.textEditable ? "" : "disabled"} placeholder="Element text (press Enter for new line)…" aria-label="Element text">${escHtml(el.textValue)}</textarea>
      </div>

      <div class="inspect-section">
        <div class="inspect-label">
          <span>Outer HTML</span>
          <span class="outer-status" id="outerHtmlStatus">${le.dirty ? "Live synced ✓" : ""}</span>
        </div>
        <textarea class="code-editor" id="edOuterHtml" rows="4" spellcheck="false" aria-label="Outer HTML editor">${escHtml(outerSource)}</textarea>
      </div>
    `;

    updateSyncStatusChip();

    container.querySelector("#btnLayersToggle")?.addEventListener("click", () => {
      state.layersOpen = !state.layersOpen;
      if (!state.layersOpen) {
        postToBridge("bridge:hover-selector", { selector: "" });
      }
      renderInspectorDrawerBody(container);
    });
    const layersMenu = container.querySelector("#layersMenu");
    if (layersMenu) {
      layersMenu.addEventListener("pointerleave", () => {
        postToBridge("bridge:hover-selector", { selector: "" });
      });
      for (const lBtn of layersMenu.querySelectorAll("[data-layer-idx]")) {
        const grp = lBtn.dataset.layerGroup === "stack" ? stackLayers : treeLayers;
        const item = grp[Number(lBtn.dataset.layerIdx)];
        if (!item?.selector) continue;
        lBtn.addEventListener("pointerenter", () => {
          postToBridge("bridge:hover-selector", { selector: item.selector });
        });
        lBtn.addEventListener("click", () => {
          postToBridge("bridge:hover-selector", { selector: "" });
          postToBridge("bridge:select-selector", { selector: item.selector });
        });
      }
    }

    container.querySelector("#btnResetEdit")?.addEventListener("click", handleResetElement);
    container.querySelector("#btnCopySel")?.addEventListener("click", handleCopySelector);
    container.querySelector("#btnAttachCtx")?.addEventListener("click", handleAttachToPrompt);
    container.querySelector("#btnClearCtx")?.addEventListener("click", handleClearModelContext);
    container.querySelector("#btnAskEdit")?.addEventListener("click", handleAskAgentToEdit);
    container.querySelector("#btnCopyMd")?.addEventListener("click", handleCopyMarkdown);

    // Opt-in Sync to File toggle
    const chkSync = container.querySelector("#chkSyncFile");
    chkSync?.addEventListener("change", async () => {
      state.liveEdit.syncToFile = Boolean(chkSync.checked);
      if (state.liveEdit.syncToFile) {
        if (state.liveEdit.dirty) {
          syncCurrentEditToFile(false);
        } else {
          await checkElementPatchability(el);
        }
      } else {
        clearTimeout(state.liveEdit.syncDebounceTimer);
        state.liveEdit.syncStatus = "idle";
        updateSyncStatusChip();
      }
    });

    // Live Box W / H inputs
    container.querySelector("#edWidth")?.addEventListener("input", (ev) => {
      const v = ev.target.value.trim();
      sendLiveStylePatch({ width: v ? `${v}px` : "" });
    });
    container.querySelector("#edHeight")?.addEventListener("input", (ev) => {
      const v = ev.target.value.trim();
      sendLiveStylePatch({ height: v ? `${v}px` : "" });
    });

    // Live Typography inputs
    container.querySelector("#edFontSize")?.addEventListener("input", (ev) => {
      const v = ev.target.value.trim();
      if (!v || Number(v) > 0) sendLiveStylePatch({ fontSize: v ? `${v}px` : "" });
    });
    container.querySelector("#edLineHeight")?.addEventListener("input", (ev) => {
      const v = ev.target.value.trim();
      if (!v || Number(v) > 0) sendLiveStylePatch({ lineHeight: v ? `${v}px` : "" });
    });
    container.querySelector("#edFontWeight")?.addEventListener("change", (ev) => {
      sendLiveStylePatch({ fontWeight: ev.target.value });
    });

    // Live Color Pickers & Hex Inputs
    const edFgColor = container.querySelector("#edFgColor");
    const edFgHex = container.querySelector("#edFgHex");
    edFgColor?.addEventListener("input", () => {
      const hex = edFgColor.value.toUpperCase();
      if (edFgHex) edFgHex.value = hex;
      sendLiveStylePatch({ color: hex });
    });
    edFgHex?.addEventListener("input", () => {
      const v = edFgHex.value.trim();
      if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v)) {
        const hex6 = toValidHex6(v, "#0F172A");
        if (edFgColor) edFgColor.value = hex6.toLowerCase();
        sendLiveStylePatch({ color: hex6 });
      }
    });

    const edBgColor = container.querySelector("#edBgColor");
    const edBgHex = container.querySelector("#edBgHex");
    edBgColor?.addEventListener("input", () => {
      const hex = edBgColor.value.toUpperCase();
      if (edBgHex) edBgHex.value = hex;
      sendLiveStylePatch({ backgroundColor: hex });
    });
    edBgHex?.addEventListener("input", () => {
      const v = edBgHex.value.trim();
      if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v)) {
        const hex6 = toValidHex6(v, "#FFFFFF");
        if (edBgColor) edBgColor.value = hex6.toLowerCase();
        sendLiveStylePatch({ backgroundColor: hex6 });
      }
    });

    // Clickable DOM Ancestor Breadcrumb navigation
    for (const cBtn of container.querySelectorAll("[data-crumb-idx]")) {
      cBtn.addEventListener("click", () => {
        const anc = el.ancestors?.[Number(cBtn.dataset.crumbIdx)];
        if (anc?.selector) {
          postToBridge("bridge:select-selector", { selector: anc.selector });
        }
      });
    }

    // Data-Driven Active Effects & Universal Style Cards
    renderEffectsSection(container.querySelector("#effectsSection"), el);

    // Live Text Content input
    container.querySelector("#edText")?.addEventListener("input", (ev) => {
      sendLiveTextPatch(ev.target.value);
    });

    // Live Outer HTML textarea (safe-parsed 240 ms debounce)
    container.querySelector("#edOuterHtml")?.addEventListener("input", (ev) => {
      scheduleLiveOuterHtmlPatch(ev.target.value);
    });
  }

  function renderInlineInspectStrip() {
    if (isPane || !dom.inlineInspectStrip) return;
    const wasHidden = dom.inlineInspectStrip.hidden;
    const el = state.selectedEl;
    if (!el) {
      dom.inlineInspectStrip.hidden = true;
      dom.inlineInspectStrip.innerHTML = "";
      if (!wasHidden) scheduleLayout();
      return;
    }
    const hostReady = Boolean(state.app && state.connected);
    const canContext = hostReady && Boolean(state.caps?.updateModelContext);
    const canMessage = hostReady && Boolean(state.caps?.message);
    const ratioStr = el.ratio != null ? `${el.ratio.toFixed(2)}:1` : "N/A";

    dom.inlineInspectStrip.hidden = false;
    dom.inlineInspectStrip.innerHTML = `
      <div class="inline-inspect-row">
        <div class="inline-inspect-summary">
          <code class="selector-code">${escHtml(el.selector)}</code>
          <span class="spec-sub">${formatNum(el.width)}&times;${formatNum(el.height)}px</span>
          <span class="spec-sub">${escHtml(el.fontSize || "")}</span>
          <span class="contrast-swatch" style="height:18px;min-width:24px;font-size:10px;color:${escHtml(el.fgHex)};background:${escHtml(el.bgHex)};">Aa</span>
          <span class="wcag-badge ${wcagClass(el.level)}">${escHtml(ratioStr)} ${escHtml(el.level)}${el.bgEstimated ? " est." : ""}</span>
        </div>
        <button class="btn btn-icon btn-sm" type="button" id="btnCloseInlineInspect" title="Dismiss" aria-label="Dismiss Inspector Strip">&times;</button>
      </div>
      <div class="inspect-actions">
        ${
          canContext
            ? `<button class="btn btn-primary btn-sm" type="button" id="btnInlineAttach">${
                state.contextAttached ? "Attached ✓ (Re-Attach)" : "Attach to Prompt"
              }</button>
               <button class="btn btn-sm" type="button" id="btnInlineClear">Clear Context</button>`
            : ""
        }
        ${
          canMessage
            ? `<button class="btn btn-sm" type="button" id="btnInlineAsk">Ask Agent to Edit</button>`
            : ""
        }
        <button class="btn btn-sm" type="button" id="btnInlineCopyMd">Copy Markdown</button>
      </div>
    `;

    dom.inlineInspectStrip
      .querySelector("#btnCloseInlineInspect")
      ?.addEventListener("click", () => {
        state.selectedEl = null;
        postToBridge("bridge:clear-selection", {});
        renderInlineInspectStrip();
      });
    dom.inlineInspectStrip
      .querySelector("#btnInlineAttach")
      ?.addEventListener("click", handleAttachToPrompt);
    dom.inlineInspectStrip
      .querySelector("#btnInlineClear")
      ?.addEventListener("click", handleClearModelContext);
    dom.inlineInspectStrip
      .querySelector("#btnInlineAsk")
      ?.addEventListener("click", handleAskAgentToEdit);
    dom.inlineInspectStrip
      .querySelector("#btnInlineCopyMd")
      ?.addEventListener("click", handleCopyMarkdown);

    if (wasHidden) scheduleLayout();
  }

  function renderInspectorUI() {
    if (isPane) {
      if (state.drawerOpen && state.drawerTab === "inspector") {
        renderDrawer();
      }
    } else {
      renderInlineInspectStrip();
    }
  }

  function filteredFiles() {
    const q = state.fileQuery.trim().toLowerCase();
    const list = Array.isArray(state.files) ? state.files : [];
    if (!q) return list;
    return list.filter((f) => {
      const hay = `${f.name || ""} ${f.title || ""} ${f.relPath || ""} ${f.filePath || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function renderFilesDrawerBody(container) {
    container.innerHTML = `
      <div class="search-row">
        <input class="field-input" id="inpFileSearch" type="search" placeholder="Filter .html / .svg files…" aria-label="Filter workspace files" value="${escHtml(state.fileQuery)}" />
        <button class="btn btn-sm" id="btnRefreshFiles" type="button" title="Refresh workspace scan" aria-label="Refresh workspace scan">&#x21BB;</button>
      </div>
      <div class="search-row">
        <input class="field-input" id="inpManualPath" type="text" placeholder="Open relative or absolute path…" aria-label="Open file path" />
        <button class="btn btn-primary btn-sm" id="btnOpenManual" type="button">Open</button>
      </div>
      <div class="file-list" id="drawerFileList"></div>
    `;

    const listEl = container.querySelector("#drawerFileList");
    const renderFileItems = () => {
      if (!listEl) return;
      const list = filteredFiles();
      listEl.innerHTML = list.length
        ? list
            .map((f, idx) => {
              const isCurrent = state.filePath && f.filePath === state.filePath;
              const name = f.name || f.title || (f.relPath || f.filePath || "").split(/[\\/]/).pop();
              const kind = (f.kind || (String(name).endsWith(".svg") ? "svg" : "html")).toUpperCase();
              return `
              <button class="picker-card ${isCurrent ? "active" : ""}" type="button" data-file-idx="${idx}">
                <div class="picker-card-top">
                  <span class="picker-name">${escHtml(name)}</span>
                  <span class="kind-badge">${escHtml(kind)}</span>
                </div>
                <span class="picker-rel">${escHtml(f.relPath || f.filePath || "")}</span>
              </button>`;
            })
            .join("")
        : `<p class="empty-card-desc">No matching preview files listed yet. Enter a file path above or click refresh.</p>`;

      for (const btn of listEl.querySelectorAll("[data-file-idx]")) {
        btn.addEventListener("click", () => {
          const item = list[Number(btn.dataset.fileIdx)];
          if (item?.filePath) selectWorkspaceFile(item.filePath);
        });
      }
    };

    renderFileItems();

    const inpSearch = container.querySelector("#inpFileSearch");
    inpSearch?.addEventListener("input", () => {
      state.fileQuery = inpSearch.value;
      renderFileItems();
    });

    container.querySelector("#btnRefreshFiles")?.addEventListener("click", refreshWorkspaceFiles);

    const openManual = () => {
      const val = container.querySelector("#inpManualPath")?.value?.trim();
      if (val) selectWorkspaceFile(val);
    };
    container.querySelector("#btnOpenManual")?.addEventListener("click", openManual);
    container.querySelector("#inpManualPath")?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") openManual();
    });
  }

  function renderErrorsDrawerBody(container) {
    container.innerHTML = `
      <div class="inspect-label">
        <span>Runtime Console Errors (${state.errors.length})</span>
        <button class="btn btn-sm" id="btnClearErrors" type="button" ${state.errors.length ? "" : "disabled"}>Clear</button>
      </div>
      <div class="error-list">
        ${
          state.errors.length
            ? state.errors
                .map(
                  (err) => `
                  <div class="error-item">
                    <div class="error-item-head">
                      <span>${escHtml((err.level || "error").toUpperCase())}${err.count > 1 ? `<span class="error-count-badge" title="${err.count} occurrences">&times;${err.count}</span>` : ""}</span>
                      <span>${escHtml(err.time || "")}</span>
                    </div>
                    <div class="error-item-msg">${escHtml(err.message)}</div>
                    ${
                      err.source
                        ? `<div class="error-item-src">${escHtml(err.source)}${err.line ? `:${err.line}` : ""}${err.col ? `:${err.col}` : ""}</div>`
                        : ""
                    }
                  </div>`
                )
                .join("")
            : `<p class="empty-card-desc">No runtime errors captured from the previewed document.</p>`
        }
      </div>
    `;

    container.querySelector("#btnClearErrors")?.addEventListener("click", () => {
      state.errors = [];
      updateErrorBadges();
      renderErrorsDrawerBody(container);
    });
  }

  // ==========================================================================
  // Overlay Views (Empty / Full-Stage Picker / Error)
  // ==========================================================================

  function renderOverlay() {
    const isPreview = state.viewMode === "preview";
    dom.stageViewport.classList.toggle("is-overlay", !isPreview);
    if (isPreview) {
      dom.stageOverlay.hidden = true;
      dom.stageFrame.hidden = false;
      return;
    }

    if (!isPane) {
      dom.stageViewport.style.height = "";
    }
    dom.stageFrame.hidden = true;
    dom.hoverHud.hidden = true;
    dom.stageOverlay.hidden = false;
    dom.overlayCard.classList.toggle("error-banner", state.viewMode === "error");

    if (state.viewMode === "error") {
      dom.overlayCard.innerHTML = `
        <h3 class="empty-card-title">Preview Error</h3>
        <p class="empty-card-desc">${escHtml(state.errorText || "Unable to load preview session.")}</p>
        <div class="inspect-actions">
          <button class="btn btn-primary btn-sm" id="btnOverlayRetry" type="button">Browse Workspace Files</button>
        </div>
      `;
      dom.overlayCard
        .querySelector("#btnOverlayRetry")
        ?.addEventListener("click", refreshWorkspaceFiles);
      return;
    }

    if (state.viewMode === "picker") {
      dom.overlayCard.innerHTML = `
        <h3 class="empty-card-title">Workspace Preview Picker</h3>
        <p class="empty-card-desc">Select an <code>.html</code>, <code>.htm</code>, or <code>.svg</code> file to preview live.</p>
        <div class="search-row">
          <input class="field-input" id="inpOverlaySearch" type="search" placeholder="Filter workspace files…" aria-label="Filter workspace files" value="${escHtml(state.fileQuery)}" />
          <button class="btn btn-sm" id="btnOverlayRefresh" type="button" title="Refresh workspace files" aria-label="Refresh workspace files">&#x21BB;</button>
        </div>
        <div class="picker-grid" id="overlayPickerGrid"></div>
        <div class="search-row">
          <input class="field-input" id="inpOverlayPath" type="text" placeholder="Or enter a file path…" aria-label="Enter file path to preview" />
          <button class="btn btn-primary btn-sm" id="btnOverlayOpenPath" type="button">Preview</button>
        </div>
      `;

      const gridEl = dom.overlayCard.querySelector("#overlayPickerGrid");
      const renderPickerItems = () => {
        if (!gridEl) return;
        const list = filteredFiles();
        gridEl.innerHTML = list.length
          ? list
              .map((f, idx) => {
                const name = f.name || f.title || (f.relPath || f.filePath || "").split(/[\\/]/).pop();
                const kind = (f.kind || (String(name).endsWith(".svg") ? "svg" : "html")).toUpperCase();
                return `
                <button class="picker-card" type="button" data-overlay-idx="${idx}">
                  <div class="picker-card-top">
                    <span class="picker-name">${escHtml(name)}</span>
                    <span class="kind-badge">${escHtml(kind)}</span>
                  </div>
                  <span class="picker-rel">${escHtml(f.relPath || f.filePath || "")}</span>
                </button>`;
              })
              .join("")
          : `<p class="empty-card-desc">No previewable files found in workspace root.</p>`;

        for (const btn of gridEl.querySelectorAll("[data-overlay-idx]")) {
          btn.addEventListener("click", () => {
            const item = list[Number(btn.dataset.overlayIdx)];
            if (item?.filePath) selectWorkspaceFile(item.filePath);
          });
        }
      };

      renderPickerItems();

      const inpSearch = dom.overlayCard.querySelector("#inpOverlaySearch");
      inpSearch?.addEventListener("input", () => {
        state.fileQuery = inpSearch.value;
        renderPickerItems();
      });

      dom.overlayCard
        .querySelector("#btnOverlayRefresh")
        ?.addEventListener("click", refreshWorkspaceFiles);

      const openPath = () => {
        const val = dom.overlayCard.querySelector("#inpOverlayPath")?.value?.trim();
        if (val) selectWorkspaceFile(val);
      };
      dom.overlayCard
        .querySelector("#btnOverlayOpenPath")
        ?.addEventListener("click", openPath);
      dom.overlayCard
        .querySelector("#inpOverlayPath")
        ?.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") openPath();
        });
      return;
    }

    // Default waiting / empty view
    dom.overlayCard.innerHTML = `
      <h3 class="empty-card-title">ISCV Live Preview</h3>
      <p class="empty-card-desc">Waiting for an HTML, SVG, or motion-stage file from the agent, or pick a file from your workspace.</p>
      <div class="inspect-actions">
        <button class="btn btn-primary btn-sm" id="btnEmptyBrowse" type="button">Browse Workspace Files</button>
      </div>
    `;
    dom.overlayCard
      .querySelector("#btnEmptyBrowse")
      ?.addEventListener("click", refreshWorkspaceFiles);
  }

  // ==========================================================================
  // Workspace File Operations (via Server Tools)
  // ==========================================================================

  async function selectWorkspaceFile(filePath) {
    if (!filePath) return;
    if (!state.app || !state.connected) {
      showToast("Not connected to MCP server", "warn");
      return;
    }
    try {
      pulseLiveBadge("Opening…", "is-reloading", 4000);
      const res = await state.app.callServerTool({
        name: "iscv_preview_select_file",
        arguments: {
          filePath,
          rootDir: state.rootDir || undefined,
          viewport: state.viewportPinned ? state.viewport : undefined,
        },
      });
      if (res?.isError) {
        const msg = res.content?.[0]?.text || "Failed to open file";
        showToast(msg, "error");
        return;
      }
      if (res?.structuredContent) {
        await applyPayload(res.structuredContent);
      }
    } catch (err) {
      showToast(`Open failed: ${err?.message || err}`, "error");
    }
  }

  async function refreshWorkspaceFiles() {
    if (!state.app || !state.connected) {
      if (state.files.length && state.viewMode !== "preview") {
        state.viewMode = "picker";
        renderOverlay();
      }
      return;
    }
    try {
      let res = null;
      try {
        res = await state.app.callServerTool({
          name: "iscv_preview_control",
          arguments: {
            action: "list_files",
            rootDir: state.rootDir || undefined,
          },
        });
      } catch {
        res = await state.app.callServerTool({
          name: "iscv_preview_select_file",
          arguments: { rootDir: state.rootDir || undefined },
        });
      }
      const sc = res?.structuredContent;
      if (sc && Array.isArray(sc.files)) {
        state.files = sc.files;
        state.filesScanned = true;
        if (sc.rootDir) state.rootDir = sc.rootDir;
        if (state.viewMode !== "preview") {
          state.viewMode = "picker";
          renderOverlay();
        } else if (isPane) {
          openDrawer("files");
        }
      }
    } catch (err) {
      showToast(`File scan unavailable: ${err?.message || err}`, "warn");
    }
  }

  // ==========================================================================
  // Auto Motion Stage Scrubber (D-08)
  // ==========================================================================

  function syncScrubberUI() {
    const wasHidden = dom.scrubberBar.hidden;
    dom.scrubberBar.hidden = !(state.viewMode === "preview" && state.hasSeekToFrame);
    if (!isPane && wasHidden !== dom.scrubberBar.hidden) {
      scheduleLayout();
    }
    if (dom.scrubberBar.hidden) return;

    const total = Math.max(1, Math.round(state.durationSec * state.fps));
    state.totalFrames = total;
    state.frame = clamp(Math.round(state.frame), 0, total);

    dom.scrubberSlider.max = String(total);
    dom.scrubberSlider.value = String(state.frame);

    const width = Math.max(4, String(total).length);
    const curSec = state.frame / Math.max(1, state.fps);
    dom.timecode.textContent = `f ${padFrame(state.frame, width)}/${padFrame(total, width)} \u2022 ${curSec.toFixed(2)}s/${state.durationSec.toFixed(2)}s`;

    dom.btnPlay.innerHTML = state.playing ? "&#10074;&#10074;" : "&#9654;";
    dom.btnPlay.setAttribute("aria-label", state.playing ? "Pause" : "Play");
    dom.btnPlay.classList.toggle("active", state.playing);
    dom.btnLoop.classList.toggle("active", state.loop);
    dom.btnLoop.setAttribute("aria-pressed", String(state.loop));

    const fpsStr = String(state.fps);
    if ([...dom.selFps.options].some((o) => o.value === fpsStr)) {
      dom.selFps.value = fpsStr;
    }
    if (document.activeElement !== dom.inpDuration) {
      dom.inpDuration.value = Number(state.durationSec).toFixed(1);
    }
  }

  function seekFrame(nextFrame) {
    const clamped = clamp(Math.round(Number(nextFrame) || 0), 0, Math.max(1, state.totalFrames));
    state.frame = clamped;
    state.playFracFrame = clamped;
    syncScrubberUI();
    postToBridge("bridge:motion-seek", { frame: clamped, fps: state.fps });
  }

  function stopPlayback() {
    state.playing = false;
    if (state.playRafId) {
      cancelAnimationFrame(state.playRafId);
      state.playRafId = 0;
    }
    syncScrubberUI();
  }

  function startPlayback() {
    if (!state.hasSeekToFrame) return;
    if (state.frame >= state.totalFrames) {
      state.frame = 0;
    }
    state.playing = true;
    state.playFracFrame = state.frame;
    state.playLastTs = performance.now();
    syncScrubberUI();

    const step = (now) => {
      if (!state.playing) return;
      const dt = Math.min(0.25, Math.max(0, (now - state.playLastTs) / 1000));
      state.playLastTs = now;
      state.playFracFrame += dt * state.fps;

      if (state.playFracFrame > state.totalFrames) {
        if (state.loop) {
          state.playFracFrame = state.playFracFrame % (state.totalFrames + 1);
        } else {
          state.playFracFrame = state.totalFrames;
          seekFrame(state.totalFrames);
          stopPlayback();
          return;
        }
      }

      const targetFrame = Math.floor(state.playFracFrame);
      if (targetFrame !== state.frame) {
        state.frame = targetFrame;
        syncScrubberUI();
        postToBridge("bridge:motion-seek", { frame: targetFrame, fps: state.fps });
      }
      state.playRafId = requestAnimationFrame(step);
    };
    state.playRafId = requestAnimationFrame(step);
  }

  function togglePlayback() {
    if (state.playing) stopPlayback();
    else startPlayback();
  }

  async function persistStageOverride() {
    if (!state.app || !state.connected || !state.filePath) return;
    try {
      await state.app.callServerTool({
        name: "iscv_preview_control",
        arguments: {
          action: "save_stage_override",
          filePath: state.filePath,
          fps: state.fps,
          durationSec: state.durationSec,
        },
      });
    } catch {
      // Non-fatal: local override still works for the live session
    }
  }

  // ==========================================================================
  // Inverted MessageChannel Handshake & Bridge Messaging (D-05)
  // ==========================================================================

  function teardownBridgePort() {
    clearTimeout(state.handshakeRetryTimer);
    state.handshakeRetryTimer = null;
    state.bridgeReady = false;
    if (state.port) {
      try {
        state.port.onmessage = null;
        state.port.close();
      } catch {
        // Ignore close errors
      }
      state.port = null;
    }
  }

  function initiateBridgeHandshake(epoch, isRetry = false) {
    if (epoch !== state.loadEpoch) return;
    const win = dom.stageIframe.contentWindow;
    if (!win || !state.origin) return;

    teardownBridgePort();
    const mc = new MessageChannel();
    state.port = mc.port1;
    mc.port1.onmessage = (ev) => handleBridgeMessage(ev.data, epoch);
    mc.port1.start();

    try {
      win.postMessage(
        {
          channel: BRIDGE_CHANNEL,
          type: "hlp:init",
          nonce: state.bridgeNonce,
          liveReload: state.liveReload,
          scale: state.scale,
          inspect: state.inspect,
          svgBackdrop: state.svgBackdrop,
        },
        state.origin,
        [mc.port2]
      );
    } catch {
      // Cross-origin frame error (e.g., transient error page)
    }

    if (!isRetry) {
      state.handshakeRetryTimer = setTimeout(() => {
        if (epoch === state.loadEpoch && !state.bridgeReady) {
          initiateBridgeHandshake(epoch, true);
        }
      }, 400);
    }
  }

  function pushCapturedError(entry) {
    if (!entry || typeof entry !== "object") return;
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    const level = String(entry.kind || entry.level || "error");
    const message = String(entry.message || entry.error || "Unknown error");
    const source = String(entry.source || entry.filename || "");
    const line = Number(entry.line || entry.lineno || 0) || 0;
    const col = Number(entry.column ?? entry.col ?? entry.colno ?? 0) || 0;
    const count = Number(entry.count) || 1;

    const existing = state.errors.find(
      (e) =>
        e.level === level &&
        e.message === message &&
        e.source === source &&
        e.line === line &&
        e.col === col
    );
    if (existing) {
      existing.count = Math.max(existing.count + 1, count);
      existing.time = ts;
    } else {
      state.errors.unshift({
        level,
        message,
        source,
        line,
        col,
        count,
        time: ts,
      });
      if (state.errors.length > 100) state.errors.length = 100;
    }
  }

  function applyDetectedMotionMeta(data) {
    const rt = data.runtimeMeta || data.motion || {};
    const reportedFps = Number(rt.fps ?? data.fps);
    if (Number.isFinite(reportedFps) && reportedFps > 0 && !state.pendingRestore?.fps) {
      state.fps = reportedFps;
    }
    const reportedDur = Number(rt.durationSec ?? data.durationSec);
    const reportedTotal = Number(rt.totalFrames ?? data.totalFrames);
    if (Number.isFinite(reportedDur) && reportedDur > 0 && !state.motionHint?.durationSec) {
      state.durationSec = reportedDur;
    } else if (
      Number.isFinite(reportedTotal) &&
      reportedTotal > 0 &&
      !state.motionHint?.durationSec
    ) {
      state.durationSec = reportedTotal / Math.max(1, state.fps);
    }
    if (typeof data.supportsAspectParam === "boolean") {
      state.motionHint = {
        ...(state.motionHint || {}),
        supportsAspectParam: data.supportsAspectParam,
      };
    }

    // Keep default viewport on "fit", while remembering detected fixed stage dimensions
    // so Fit cleanly scales fixed-size canvases (e.g., 1920x1080 motion stages) without overflow.
    const fixed =
      data.fixedStageSize ||
      (rt.width && rt.height ? { width: Number(rt.width), height: Number(rt.height) } : null) ||
      (data.stageWidth && data.stageHeight
        ? { width: Number(data.stageWidth), height: Number(data.stageHeight) }
        : null);

    if (fixed && fixed.width > 0 && fixed.height > 0) {
      state.detectedStageSize = {
        width: Math.round(fixed.width),
        height: Math.round(fixed.height),
      };
    }
  }

  function handleBridgeMessage(msg, epoch) {
    if (epoch !== state.loadEpoch) return;
    if (!msg || typeof msg !== "object") return;
    if (msg.channel && msg.channel !== BRIDGE_CHANNEL) return;

    const hasPayloadProp = Object.prototype.hasOwnProperty.call(msg, "payload");
    const data = hasPayloadProp ? msg.payload : msg;

    switch (msg.type) {
      case "bridge:ready": {
        const d = data && typeof data === "object" ? data : {};
        state.bridgeReady = true;
        clearTimeout(state.handshakeRetryTimer);
        state.handshakeRetryTimer = null;

        if (d.title && (!state.title || state.title === "ISCV Live Preview")) {
          state.title = String(d.title);
        }
        if (d.isSvg || d.kind === "svg") {
          state.kind = "svg";
        }
        if (Number.isFinite(Number(d.scrollX))) state.lastScrollX = Number(d.scrollX);
        if (Number.isFinite(Number(d.scrollY))) state.lastScrollY = Number(d.scrollY);

        const early = Array.isArray(d.earlyErrors)
          ? d.earlyErrors
          : Array.isArray(d.errors)
            ? d.errors
            : [];
        for (const errItem of early) {
          pushCapturedError(errItem);
        }

        const hasSeek = Boolean(d.hasSeekToFrame ?? d.motion?.hasSeekToFrame);
        state.hasSeekToFrame = hasSeek;
        applyDetectedMotionMeta(d);

        layoutStage();
        syncScrubberUI();
        updateTopbar();

        postToBridge("bridge:viewport-scale", { scale: state.scale });
        postToBridge("bridge:live-toggle", { enabled: state.liveReload });
        if (state.kind === "svg") {
          postToBridge("bridge:svg-backdrop", { mode: state.svgBackdrop });
        }

        const pending = state.pendingRestore;
        state.pendingRestore = null;

        const restoreInspect =
          pending?.inspect !== undefined ? Boolean(pending.inspect) : state.inspect;
        state.inspect = restoreInspect;
        postToBridge("bridge:inspect-mode", { enabled: restoreInspect });

        const targetFrame =
          pending?.frame != null
            ? Number(pending.frame)
            : state.hasSeekToFrame
              ? state.frame
              : null;
        const targetFps = pending?.fps ? Number(pending.fps) : state.fps;
        if (Number.isFinite(targetFps) && targetFps > 0) {
          state.fps = targetFps;
        }

        if (pending || (state.hasSeekToFrame && targetFrame != null)) {
          if (state.hasSeekToFrame && targetFrame != null) {
            state.frame = clamp(Math.round(targetFrame), 0, Math.max(1, state.totalFrames));
            state.playFracFrame = state.frame;
            syncScrubberUI();
          }
          // Send bridge:restore-state (bridge handles seek + fonts.ready 0px-drift re-seek)
          postToBridge("bridge:restore-state", {
            frame: state.hasSeekToFrame ? targetFrame : null,
            fps: targetFps,
            inspect: restoreInspect,
            svgBackdrop: state.kind === "svg" ? state.svgBackdrop : undefined,
            scrollX: pending?.scrollX ?? 0,
            scrollY: pending?.scrollY ?? 0,
          });
        }

        if (isPane && state.drawerOpen && state.drawerTab === "errors") {
          renderDrawer();
        }
        updateTopbar();
        break;
      }

      case "bridge:motion-detected": {
        const d = data && typeof data === "object" ? data : {};
        state.hasSeekToFrame = true;
        applyDetectedMotionMeta(d);
        layoutStage();
        syncScrubberUI();
        updateTopbar();
        if (state.frame > 0) {
          postToBridge("bridge:motion-seek", { frame: state.frame, fps: state.fps });
        }
        break;
      }

      case "bridge:hover": {
        if (!data || data.cleared || (!data.tag && !data.selector)) {
          state.hoverEl = null;
        } else {
          state.hoverEl = normalizeInspectRecord(data);
        }
        renderHoverHud();
        break;
      }

      case "bridge:select":
      case "bridge:inspect-select": {
        const record = normalizeInspectRecord(data);
        if (!record) break;
        flushPendingSyncToFile();
        state.selectedEl = record;
        state.shadowLayerIdx = 0;
        state.addStyleOpen = false;
        state.effectsRenderedSig = "";
        state.contextAttached = false;
        resetLiveEditTracker(record);
        if (isPane) {
          openDrawer("inspector");
          if (state.liveEdit.syncToFile) {
            checkElementPatchability(record);
          }
        } else {
          renderInlineInspectStrip();
        }
        break;
      }

      case "bridge:inspect-refresh": {
        const d = data && typeof data === "object" ? data : {};
        const nextRec = normalizeInspectRecord(d.record || d);
        if (!nextRec || !state.selectedEl) break;
        state.selectedEl = nextRec;
        if (isPane) {
          updateInspectorLiveReadouts(nextRec);
        } else {
          renderInlineInspectStrip();
        }
        break;
      }

      case "bridge:element-mutated": {
        const d = data && typeof data === "object" ? data : {};
        if (!d.ok) {
          if (d.source === "style") {
            if (d.rejectedProp) {
              delete state.liveEdit.styles[d.rejectedProp];
            }
            showToast(d.error || "Unsupported CSS property or value", "warn");
            break;
          }
          const outerStatus = document.getElementById("outerHtmlStatus");
          if (outerStatus) {
            outerStatus.textContent = d.error || "Waiting for valid tag…";
            outerStatus.className = d.parsePending
              ? "outer-status is-pending"
              : "outer-status is-error";
          }
          break;
        }
        const nextRec = normalizeInspectRecord(d.record);
        if (!nextRec) break;
        const prevSelector = state.selectedEl?.selector || null;
        state.selectedEl = nextRec;
        state.contextAttached = false;

        if (d.reset) {
          const hadSync = state.liveEdit.syncToFile;
          const prevDiskOuter = state.liveEdit.diskOuterHtml;
          const prevOrigDiskOuter = state.liveEdit.origDiskOuterHtml;
          const prevDiskId = state.liveEdit.diskElementId;
          const origOuter = d.origOuterHtml || state.liveEdit.origOuterHtml;
          const revertTarget = prevOrigDiskOuter || origOuter;
          if (prevSelector) state.liveEditBaselines.delete(prevSelector);
          state.liveEditBaselines.delete(nextRec.selector);
          resetLiveEditTracker(nextRec);
          state.liveEdit.syncToFile = hadSync;
          state.liveEdit.diskOuterHtml = prevDiskOuter;
          state.liveEdit.origDiskOuterHtml = prevOrigDiskOuter;
          state.liveEdit.diskElementId = prevDiskId || nextRec.id || "";
          state.liveEdit.origOuterHtml = origOuter;
          renderInspectorUI();
          showToast("Reverted live edits", "info");
          if (hadSync && revertTarget && prevDiskOuter !== revertTarget) {
            syncCurrentEditToFile(true);
          }
          break;
        }

        state.liveEdit.dirty = true;
        if (d.source === "outerHtml") {
          state.liveEdit.outerHtmlEdited = true;
          state.liveEdit.styles = {};
          state.liveEdit.text = undefined;
        }
        if (d.autoDisplay) {
          state.liveEdit.styles.display = d.autoDisplay;
        }
        if (d.autoStroke !== null && d.autoStroke !== undefined) {
          delete state.liveEdit.styles.color;
          delete state.liveEdit.styles.fill;
          state.liveEdit.styles.stroke = d.autoStroke;
        } else if (d.autoFill !== null && d.autoFill !== undefined) {
          state.liveEdit.styles.fill = d.autoFill;
        }
        if (d.replacedChildren) {
          state.liveEdit.outerHtmlEdited = true;
          state.liveEdit.text = undefined;
        }
        if (d.origOuterHtml && !state.liveEdit.origOuterHtml) {
          state.liveEdit.origOuterHtml = d.origOuterHtml;
        }
        if (d.origOuterHtml && !state.liveEdit.diskOuterHtml) {
          state.liveEdit.diskOuterHtml = d.origOuterHtml;
        }
        saveLiveEditBaseline(nextRec.selector, prevSelector);

        updateInspectorLiveReadouts(nextRec);
        if (state.liveEdit.syncToFile) {
          scheduleFileSync(450);
        }
        break;
      }

      case "bridge:file-changed": {
        const d = data && typeof data === "object" ? data : {};
        const action = String(d.action || "");
        if (action === "css-swapped") {
          state.ssePaused = false;
          pulseLiveBadge("CSS hot-swapped", "is-pulse", 1800);
        } else if (action === "style-patched") {
          state.ssePaused = false;
          pulseLiveBadge("Styles patched", "is-pulse", 1800);
        } else if (action === "reload-needed") {
          state.ssePaused = false;
          if (Number.isFinite(Number(d.frame))) state.frame = Number(d.frame);
          if (Number.isFinite(Number(d.fps)) && Number(d.fps) > 0) state.fps = Number(d.fps);
          triggerStageReload({
            scrollX: d.scrollX ?? state.lastScrollX ?? 0,
            scrollY: d.scrollY ?? state.lastScrollY ?? 0,
          });
        } else if (action === "sse-paused" || action === "paused") {
          state.ssePaused = true;
          updateLiveBadge();
        } else if (action === "sse-connected" || action === "connected") {
          state.ssePaused = false;
          updateLiveBadge();
        }
        break;
      }

      case "bridge:console-error":
      case "bridge:error": {
        pushCapturedError(data);
        updateErrorBadges();
        if (isPane && state.drawerOpen && state.drawerTab === "errors") {
          renderDrawer();
        }
        break;
      }

      case "bridge:scroll":
      case "bridge:state": {
        const d = data && typeof data === "object" ? data : {};
        if (Number.isFinite(Number(d.scrollX))) state.lastScrollX = Number(d.scrollX);
        if (Number.isFinite(Number(d.scrollY))) state.lastScrollY = Number(d.scrollY);
        if (d.hasSeekToFrame) state.hasSeekToFrame = true;
        if (Number.isFinite(Number(d.frame))) state.frame = Number(d.frame);
        if (Number.isFinite(Number(d.fps)) && Number(d.fps) > 0) state.fps = Number(d.fps);
        syncScrubberUI();
        break;
      }

      case "bridge:motion-state":
      case "bridge:frame-update": {
        const d = data && typeof data === "object" ? data : {};
        if (d.ok === false) break;
        if (Number.isFinite(Number(d.fps)) && Number(d.fps) > 0) {
          state.fps = Number(d.fps);
        }
        if (Number.isFinite(Number(d.durationSec)) && Number(d.durationSec) > 0) {
          state.durationSec = Number(d.durationSec);
        }
        if (Number.isFinite(Number(d.frame))) {
          state.frame = Number(d.frame);
        }
        syncScrubberUI();
        break;
      }

      default:
        break;
    }
  }

  function triggerStageReload(scrollOverride = null) {
    if (!state.url) return;
    flushPendingSyncToFile();
    state.liveEditBaselines.clear();
    stopPlayback();
    state.pendingRestore = {
      frame: state.hasSeekToFrame ? state.frame : null,
      fps: state.fps,
      inspect: state.inspect,
      scrollX: scrollOverride?.scrollX ?? state.lastScrollX ?? 0,
      scrollY: scrollOverride?.scrollY ?? state.lastScrollY ?? 0,
    };
    state.loadEpoch += 1;
    teardownBridgePort();
    pulseLiveBadge("Reloading…", "is-reloading", 4000);
    dom.stageIframe.src = withCacheBust(state.url);
  }

  function toggleInspect(forceValue = null) {
    if (forceValue === null) {
      if (isPane && state.inspect && (!state.drawerOpen || state.drawerTab !== "inspector")) {
        // Inspect mode is already active, but the inspection sidebar is hidden or on another tab -> show it
        openDrawer("inspector");
        updateTopbar();
        return;
      }
      state.inspect = !state.inspect;
    } else {
      state.inspect = Boolean(forceValue);
    }
    if (!state.inspect) {
      state.hoverEl = null;
      renderHoverHud();
      if (!isPane && state.selectedEl) {
        state.selectedEl = null;
        renderInlineInspectStrip();
      }
    }
    postToBridge("bridge:inspect-mode", { enabled: state.inspect });
    updateTopbar();
    if (isPane) {
      if (state.inspect) {
        openDrawer("inspector");
      } else if (state.drawerOpen && state.drawerTab === "inspector") {
        closeDrawer();
      }
    }
  }

  // ==========================================================================
  // Payload Reconciliation (D-06 Stale Origin & D-10 In-Place Re-Call)
  // ==========================================================================

  async function applyPayload(payload) {
    if (!payload || typeof payload !== "object") return;

    if (payload.rootDir && payload.rootDir !== state.rootDir && !Array.isArray(payload.files)) {
      state.filesScanned = false;
    }
    if (Array.isArray(payload.files)) {
      state.files = payload.files;
      state.filesScanned = true;
    } else if (Array.isArray(payload.recentFiles) && !state.files.length) {
      state.files = payload.recentFiles;
    }
    if (payload.rootDir) state.rootDir = payload.rootDir;

    if (payload.mode === "error") {
      stopPlayback();
      state.viewMode = "error";
      state.errorText = String(payload.message || payload.error || "Preview failed");
      renderOverlay();
      updateTopbar();
      return;
    }

    if (payload.mode === "picker" || (!payload.url && Array.isArray(payload.files))) {
      stopPlayback();
      state.viewMode = "picker";
      state.title = payload.title || "ISCV Live Preview";
      if (typeof payload.inspect === "boolean") {
        state.inspect = payload.inspect;
      }
      if (isPane) {
        if (state.inspect && !state.drawerOpen) {
          openDrawer("inspector");
        } else if (!state.inspect && state.drawerOpen && state.drawerTab === "inspector") {
          closeDrawer();
        }
      }
      renderOverlay();
      updateTopbar();
      return;
    }

    if (!payload.url) return;

    // D-06: Stale Origin / Trajectory Replay Recovery
    const liveOrigin =
      typeof window.__HLP_ORIGIN__ === "string" && window.__HLP_ORIGIN__
        ? window.__HLP_ORIGIN__
        : "";
    if (
      payload.mode === "preview" &&
      liveOrigin &&
      payload.origin &&
      payload.origin !== liveOrigin &&
      payload.filePath &&
      state.app &&
      state.connected
    ) {
      const recoveryKey = `${payload.filePath}|${payload.origin}|${liveOrigin}`;
      if (state.recoveringOriginKey !== recoveryKey) {
        state.recoveringOriginKey = recoveryKey;
        try {
          pulseLiveBadge("Reconnecting…", "is-reloading", 5000);
          const fresh = await state.app.callServerTool({
            name: "iscv_preview_select_file",
            arguments: {
              filePath: payload.filePath,
              rootDir: payload.rootDir,
              aspectParam: payload.aspectParam || undefined,
            },
          });
          if (fresh?.structuredContent && fresh.structuredContent.origin === liveOrigin) {
            state.recoveringOriginKey = null;
            await applyPayload(fresh.structuredContent);
            return;
          }
        } catch (err) {
          showToast(`Session recovery failed: ${err?.message || err}`, "error");
        }
      }
    }

    const incomingUrl = String(payload.url);
    const sameUrl = incomingUrl === state.url && state.viewMode === "preview";
    const forceReload = Boolean(payload.forceReload);

    const prevFilePath = state.filePath;
    state.viewMode = "preview";
    state.sessionId = payload.sessionId || state.sessionId;
    state.origin = payload.origin || new URL(incomingUrl, window.location.href).origin;
    state.bridgeNonce = payload.bridgeNonce || state.bridgeNonce;
    state.filePath = payload.filePath ?? state.filePath;
    state.fileUri = payload.fileUri ?? null;
    state.title = payload.title || (payload.filePath ? payload.filePath.split(/[\\/]/).pop() : "Preview");
    state.kind = payload.kind || (String(state.title).toLowerCase().endsWith(".svg") ? "svg" : "html");
    state.aspectParam = payload.aspectParam ?? null;
    if (!sameUrl) {
      state.hasSeekToFrame = false;
      state.detectedStageSize = null;
      state.motionHint = payload.motionHint || null;
      state.fps = 30;
      state.durationSec = 10;
      state.totalFrames = 300;
    } else if (payload.motionHint) {
      state.motionHint = payload.motionHint;
    }

    const rawInlineH = payload.inlineHeight ?? payload.height;
    if (Number.isFinite(Number(rawInlineH)) && Number(rawInlineH) > 0) {
      state.inlineHeight = clamp(Number(rawInlineH), 180, 660);
    }

    if (typeof payload.liveReload === "boolean") {
      state.liveReload = payload.liveReload;
    }

    if (payload.viewport) {
      const normalizedVp = normalizePreset(payload.viewport);
      if (normalizedVp) {
        state.viewport = normalizedVp;
        if (payload.viewportPinned !== undefined) {
          state.viewportPinned = Boolean(payload.viewportPinned);
        } else {
          state.viewportPinned = normalizedVp !== "fit";
        }
      }
    } else if (!sameUrl) {
      state.viewport = "fit";
      state.viewportPinned = false;
    }

    if (payload.motionHint?.hasSeekToFrame) {
      state.hasSeekToFrame = true;
    }
    const nextFps = Number(payload.fps ?? payload.motionHint?.fps);
    if (Number.isFinite(nextFps) && nextFps > 0) {
      state.fps = nextFps;
    }
    const nextDur = Number(payload.durationSec ?? payload.motionHint?.durationSec);
    if (Number.isFinite(nextDur) && nextDur > 0) {
      state.durationSec = nextDur;
    }

    const nextFrame = payload.frame != null && Number.isFinite(Number(payload.frame))
      ? Number(payload.frame)
      : null;

    const nextInspect =
      typeof payload.inspect === "boolean" ? payload.inspect : state.inspect;

    renderOverlay();

    // D-10: In-Place Re-Call Reconciliation (avoid iframe reload when URL matches)
    if (sameUrl && !forceReload) {
      state.inspect = nextInspect;
      if (nextFrame != null) state.frame = nextFrame;
      layoutStage();
      syncScrubberUI();
      updateTopbar();

      postToBridge("bridge:viewport-scale", { scale: state.scale });
      postToBridge("bridge:inspect-mode", { enabled: state.inspect });
      postToBridge("bridge:live-toggle", { enabled: state.liveReload });
      if (nextFrame != null) {
        seekFrame(nextFrame);
      }
      if (isPane && state.inspect && !state.drawerOpen) {
        openDrawer("inspector");
      } else if (isPane && !state.inspect && state.drawerOpen && state.drawerTab === "inspector") {
        closeDrawer();
      }
      return;
    }

    // Load new URL or forced reload
    flushPendingSyncToFile();
    stopPlayback();
    const switchedFile = Boolean(prevFilePath && state.filePath && prevFilePath !== state.filePath) || !sameUrl;
    state.url = incomingUrl;
    state.inspect = nextInspect;
    if (isPane) {
      if (state.inspect && !state.drawerOpen) {
        openDrawer("inspector");
      } else if (!state.inspect && state.drawerOpen && state.drawerTab === "inspector") {
        closeDrawer();
      }
    }
    state.selectedEl = null;
    state.hoverEl = null;
    state.contextAttached = false;
    state.liveEditBaselines.clear();
    resetLiveEditTracker(null);
    if (switchedFile) {
      state.liveEdit.syncToFile = false;
    }
    state.errors = [];
    state.ssePaused = false;
    if (nextFrame != null) state.frame = nextFrame;
    else state.frame = 0;

    state.pendingRestore = {
      frame: nextFrame,
      fps: state.fps,
      inspect: state.inspect,
      scrollX: 0,
      scrollY: 0,
    };

    renderHoverHud();
    renderInspectorUI();
    updateTopbar();
    layoutStage();
    syncScrubberUI();

    state.loadEpoch += 1;
    teardownBridgePort();
    dom.stageIframe.src = forceReload ? withCacheBust(incomingUrl) : incomingUrl;
  }

  // ==========================================================================
  // Event Listeners
  // ==========================================================================

  dom.stageIframe.addEventListener("load", () => {
    if (state.viewMode !== "preview" || !state.url) return;
    initiateBridgeHandshake(state.loadEpoch, false);
  });

  if (dom.btnFiles) {
    dom.btnFiles.addEventListener("click", () => {
      if (state.drawerOpen && state.drawerTab === "files") {
        closeDrawer();
      } else {
        openDrawer("files");
        if (!state.filesScanned) refreshWorkspaceFiles();
      }
    });
  }

  dom.btnLive.addEventListener("click", () => {
    if (state.ssePaused) {
      state.ssePaused = false;
      state.liveReload = true;
      postToBridge("bridge:live-toggle", { enabled: true });
      updateLiveBadge();
      showToast("Resumed live reload", "success");
      return;
    }
    state.liveReload = !state.liveReload;
    postToBridge("bridge:live-toggle", { enabled: state.liveReload });
    updateLiveBadge();
    showToast(state.liveReload ? "Live reload enabled" : "Live reload paused", "info");
  });

  dom.btnReload.addEventListener("click", () => {
    if (state.viewMode === "preview") {
      triggerStageReload();
    } else {
      refreshWorkspaceFiles();
    }
  });

  for (const btn of dom.viewportGroup.querySelectorAll(".seg-btn")) {
    btn.addEventListener("click", () => {
      setViewportPreset(btn.dataset.vp, true);
    });
  }

  dom.btnSvgBg.addEventListener("click", () => {
    const idx = SVG_BACKDROPS.indexOf(state.svgBackdrop);
    state.svgBackdrop = SVG_BACKDROPS[(idx + 1) % SVG_BACKDROPS.length];
    applyStageBackdrop();
    postToBridge("bridge:svg-backdrop", { mode: state.svgBackdrop });
    updateTopbar();
  });

  dom.btnInspect.addEventListener("click", () => toggleInspect());

  if (dom.btnErrors) {
    dom.btnErrors.addEventListener("click", () => openDrawer("errors"));
  }

  dom.btnSource.addEventListener("click", handleOpenSource);

  if (dom.btnCloseDrawer) {
    dom.btnCloseDrawer.addEventListener("click", () => {
      if (state.drawerTab === "inspector" && state.inspect) {
        toggleInspect(false);
      } else {
        closeDrawer();
      }
    });
  }
  dom.tabBtnInspector?.addEventListener("click", () => openDrawer("inspector"));
  dom.tabBtnFiles?.addEventListener("click", () => {
    openDrawer("files");
    if (!state.filesScanned) refreshWorkspaceFiles();
  });
  dom.tabBtnErrors?.addEventListener("click", () => openDrawer("errors"));

  // Scrubber events
  dom.btnPlay.addEventListener("click", togglePlayback);
  dom.btnStepBack.addEventListener("click", () => {
    stopPlayback();
    seekFrame(state.frame - 1);
  });
  dom.btnStepFwd.addEventListener("click", () => {
    stopPlayback();
    seekFrame(state.frame + 1);
  });
  dom.btnLoop.addEventListener("click", () => {
    state.loop = !state.loop;
    syncScrubberUI();
  });
  dom.scrubberSlider.addEventListener("input", () => {
    stopPlayback();
    seekFrame(Number(dom.scrubberSlider.value));
  });
  dom.selFps.addEventListener("change", () => {
    const nextFps = Number(dom.selFps.value);
    if (Number.isFinite(nextFps) && nextFps > 0) {
      state.fps = nextFps;
      syncScrubberUI();
      postToBridge("bridge:motion-seek", { frame: state.frame, fps: state.fps });
      persistStageOverride();
    }
  });
  dom.inpDuration.addEventListener("change", () => {
    const val = Number(dom.inpDuration.value);
    if (Number.isFinite(val) && val >= 0.5 && val <= 3600) {
      state.durationSec = val;
      syncScrubberUI();
      postToBridge("bridge:motion-seek", { frame: state.frame, fps: state.fps });
      persistStageOverride();
      showToast(`Stage duration set to ${val.toFixed(1)}s`, "info");
    } else {
      syncScrubberUI();
    }
  });

  // Keyboard shortcuts for Motion Stage Scrubber (D-08)
  window.addEventListener("keydown", (ev) => {
    if (!state.hasSeekToFrame || state.viewMode !== "preview") return;
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const activeEl = document.activeElement;
    if (activeEl?.isContentEditable) return;
    const tag = activeEl?.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "A") return;
    if (tag === "INPUT") {
      if (activeEl === dom.scrubberSlider && ev.code === "Space") {
        ev.preventDefault();
        togglePlayback();
      }
      return;
    }

    if (ev.code === "Space") {
      ev.preventDefault();
      togglePlayback();
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      stopPlayback();
      seekFrame(state.frame - (ev.shiftKey ? 10 : 1));
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      stopPlayback();
      seekFrame(state.frame + (ev.shiftKey ? 10 : 1));
    }
  });

  // ResizeObserver (rAF-coalesced)
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => scheduleLayout());
    ro.observe(dom.stageViewport);
  }
  window.addEventListener("resize", scheduleLayout);

  // Initial render (pane mode starts with Inspect sidebar visible)
  renderOverlay();
  if (isPane && state.drawerOpen) {
    dom.workspaceGrid.classList.add("drawer-open");
    renderDrawer();
  }
  updateTopbar();

  // Expose safe diagnostic / Playwright test hook
  const controller = {
    applyPayload,
    setViewportPreset,
    toggleInspect,
    seekFrame,
    setHostContext: applyHostContext,
    getState: () => ({ ...state, app: Boolean(state.app), port: Boolean(state.port) }),
  };
  window.__HLP_APP__ = controller;

  // ==========================================================================
  // MCP App Connection Lifecycle (Host iframe vs. Standalone Test Harness)
  // ==========================================================================

  async function boot() {
    if (state.standalone) {
      const testPayload = readStandaloneTestPayload();
      if (testPayload) {
        await applyPayload(testPayload);
      }
      return;
    }

    const app = new App(
      {
        name: isPane ? "ISCV Live Preview" : "ISCV Live Preview Inline",
        version: "1.0.0",
      },
      {},
      { autoResize }
    );
    state.app = app;

    // Register ALL handlers BEFORE app.connect() so no early notification is missed
    app.ontoolinput = ({ arguments: args } = {}) => {
      if (!args || typeof args !== "object") return;
      if (args.title) state.title = String(args.title);
      else if (args.filePath) {
        state.title = String(args.filePath).split(/[\\/]/).pop() || state.title;
      }
      if (args.viewport) {
        const vp = normalizePreset(args.viewport);
        if (vp) {
          state.viewport = vp;
          state.viewportPinned = vp !== "fit";
        }
      }
      if (typeof args.inspect === "boolean") state.inspect = args.inspect;
      const rawInH = args.height ?? args.inlineHeight;
      if (Number.isFinite(Number(rawInH))) {
        state.inlineHeight = clamp(Number(rawInH), 180, 660);
      }
      updateTopbar();
    };

    app.ontoolresult = (result) => {
      if (!result) return;
      if (result.isError && !result.structuredContent) {
        applyPayload({
          mode: "error",
          message: result.content?.[0]?.text || "Preview tool returned an error",
        });
        return;
      }
      if (result.structuredContent) {
        applyPayload(result.structuredContent);
      }
    };

    app.ontoolcancelled = (params) => {
      showToast(`Cancelled: ${params?.reason || "tool aborted"}`, "warn");
    };

    app.onhostcontextchanged = (ctx) => {
      applyHostContext(ctx);
    };

    try {
      await app.connect();
      state.connected = true;
      state.caps = app.getHostCapabilities() || {};
      const ctx = app.getHostContext();
      if (ctx) applyHostContext(ctx);
      renderInspectorUI();
      updateTopbar();
    } catch (err) {
      // Fallback gracefully if opened in a non-MCP iframe test harness
      const testPayload = readStandaloneTestPayload();
      if (testPayload) {
        await applyPayload(testPayload);
      } else {
        showToast(`Host handshake error: ${err?.message || err}`, "warn");
      }
    }
  }

  boot();
  return controller;
}
