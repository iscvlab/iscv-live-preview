/**
 * Fail-safe deterministic HTML/SVG source patcher for Live Visual Editing.
 *
 * Guarantees:
 * - Never matches or mutates content inside <script>, <style>, or <!-- --> comments.
 * - Uses a quote-aware HTML/SVG tag & attribute tokenizer (never fooled by `>`,
 *   `data-style=`, `data-id=`, quoted `style=`/`id=`/`</tag>`, or `$&` values).
 * - Priority 1: Exact unique origOuterHtml match (count === 1).
 * - Priority 2: Unique id="..." balanced element span match (count === 1).
 * - Fails safely (`matched: false`, reason: "dynamic-dom" | "ambiguous-match")
 *   whenever an element is dynamically created by JS or matches >1 location.
 */

const MAX_PATCH_BYTES = 64 * 1024;

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const SVG_TEXT_TAGS = new Set(["text", "tspan", "textpath"]);

const DISALLOWED_OUTER_TAGS = new Set(["object", "embed", "base"]);

const URI_ATTRS = new Set([
  "href",
  "src",
  "xlink:href",
  "action",
  "formaction",
  "poster",
  "data",
]);

function normalizeCssProp(prop) {
  const trimmed = String(prop || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("--")) {
    return /^--[a-zA-Z0-9_-]{1,64}$/.test(trimmed) ? trimmed : "";
  }
  const kebab = trimmed.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  if (kebab === "behavior" || kebab === "-moz-binding") return "";
  return /^[a-z][a-z0-9-]{0,48}$/.test(kebab) ? kebab : "";
}

function isSafeCssValue(val) {
  const s = String(val || "").trim();
  if (!s) return true;
  if (s.length > 2048) return false;
  const normalized = s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
  if (/(?:javascript:|vbscript:|data:text\/html|expression\(|-moz-binding)/i.test(normalized)) {
    return false;
  }
  return true;
}

function escapeHtmlText(text, { allowBr = true } = {}) {
  const escaped = String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return allowBr ? escaped.replace(/\r?\n/g, "<br>") : escaped;
}

function escapeAttrDouble(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
}

function decodeHtmlEntities(str) {
  return String(str ?? "")
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
      try {
        return String.fromCodePoint(cp);
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);?/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
      try {
        return String.fromCodePoint(cp);
      } catch {
        return "";
      }
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function normalizeUriForSecurityCheck(rawVal) {
  return decodeHtmlEntities(rawVal)
    .replace(/[\u0000-\u0020]+/g, "")
    .toLowerCase();
}

function isEditableTextInner(inner) {
  if (!inner.includes("<")) return true;
  const withoutBr = inner.replace(/<br\s*\/?>/gi, "");
  return !withoutBr.includes("<");
}

/**
 * Find the index right after '>' of an HTML/SVG tag starting at `start`,
 * respecting single and double quoted attribute values.
 */
function findTagEnd(src, start) {
  let quote = 0;
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src.charCodeAt(i);
    if (quote) {
      if (ch === quote) quote = 0;
    } else if (ch === 34 /* '"' */ || ch === 39 /* "'" */) {
      quote = ch;
    } else if (ch === 62 /* '>' */) {
      return i + 1;
    }
  }
  return -1;
}

/**
 * Parse an HTML/SVG opening tag `<tag ...>` into its tag name, self-closing flag,
 * and exact attribute token spans (ignoring attribute-like text inside quoted values).
 */
function parseOpenTagAttrs(openTag) {
  const nameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(openTag);
  if (!nameMatch) return null;
  const tagName = nameMatch[1];
  const lowerTagName = tagName.toLowerCase();
  const attrs = [];
  const limit = openTag.length - 1; // index of closing '>'
  let i = nameMatch[0].length;
  let selfClosing = false;

  while (i < limit) {
    while (i < limit && /\s/.test(openTag[i])) i += 1;
    if (i >= limit) break;

    if (openTag[i] === "/") {
      let j = i + 1;
      while (j < limit && /\s/.test(openTag[j])) j += 1;
      if (j === limit) {
        selfClosing = true;
        break;
      }
      i += 1;
      continue;
    }

    const attrStart = i;
    while (i < limit && !/[\s=/>"']/.test(openTag[i])) i += 1;
    if (i === attrStart) {
      i += 1;
      continue;
    }
    const name = openTag.slice(attrStart, i);
    const lowerName = name.toLowerCase();
    let hasValue = false;
    let quote = "";
    let rawValue = "";
    let valStart = i;
    let valEnd = i;

    let k = i;
    while (k < limit && /\s/.test(openTag[k])) k += 1;
    if (k < limit && openTag[k] === "=") {
      hasValue = true;
      k += 1;
      while (k < limit && /\s/.test(openTag[k])) k += 1;
      if (k < limit && (openTag[k] === '"' || openTag[k] === "'")) {
        quote = openTag[k];
        k += 1;
        valStart = k;
        while (k < limit && openTag[k] !== quote) k += 1;
        valEnd = k;
        rawValue = openTag.slice(valStart, valEnd);
        if (k < limit && openTag[k] === quote) k += 1;
      } else {
        valStart = k;
        while (k < limit && !/[\s>]/.test(openTag[k])) k += 1;
        valEnd = k;
        rawValue = openTag.slice(valStart, valEnd);
      }
      i = k;
    }

    attrs.push({
      name,
      lowerName,
      start: attrStart,
      end: i,
      hasValue,
      valStart,
      valEnd,
      quote,
      rawValue,
    });
  }

  return { tagName, lowerTagName, selfClosing, attrs };
}

/**
 * Scan protected regions (HTML comments, <script>...</script>, <style>...</style>)
 * while skipping quoted HTML/SVG tag attributes and self-closing <script /> tags.
 */
function findProtectedSpans(src) {
  const spans = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      const closeEnd = end === -1 ? len : end + 3;
      spans.push([i, closeEnd]);
      i = closeEnd;
      continue;
    }

    if (src.charCodeAt(i) === 60 /* '<' */) {
      const m = /^<(script|style)(?=[\s/>])/i.exec(src.slice(i, i + 16));
      if (m) {
        const tag = m[1].toLowerCase();
        const openEnd = findTagEnd(src, i);
        if (openEnd === -1) break;
        const openSlice = src.slice(i, openEnd);
        if (/\/\s*>$/.test(openSlice)) {
          spans.push([i, openEnd]);
          i = openEnd;
          continue;
        }
        const closeRe = new RegExp(`</${tag}\\s*>`, "ig");
        closeRe.lastIndex = openEnd;
        const cm = closeRe.exec(src);
        const closeEnd = cm ? cm.index + cm[0].length : len;
        spans.push([i, closeEnd]);
        i = closeEnd;
        continue;
      }

      // Skip other real HTML/SVG tags (including quoted attribute values) so
      // `<!--` or `<script>` inside an attribute cannot poison protected spans.
      if (/^<(?:\/?[a-zA-Z]|!|\?)/.test(src.slice(i, i + 3))) {
        const tagEnd = findTagEnd(src, i);
        if (tagEnd === -1) break;
        i = tagEnd;
        continue;
      }
    }
    i += 1;
  }

  return spans;
}

function getProtectedSpanEnd(idx, spans) {
  for (let k = 0; k < spans.length; k += 1) {
    const [s, e] = spans[k];
    if (idx >= s && idx < e) return e;
    if (s > idx) break;
  }
  return -1;
}

function isProtectedIndex(idx, spans) {
  return getProtectedSpanEnd(idx, spans) !== -1;
}

/**
 * Find all non-protected opening tags carrying an exact `id="<id>"` attribute
 * (case-insensitive attribute name `id`/`ID`, exact case-sensitive value, never
 * matching `data-id` or quoted `id=...` inside another attribute).
 */
function findUniqueIdSpans(src, targetId, spans) {
  if (!targetId || typeof targetId !== "string" || /[\s"'<>]/.test(targetId)) {
    return [];
  }
  const matches = [];

  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) break;
    const protEnd = getProtectedSpanEnd(lt, spans);
    if (protEnd !== -1) {
      i = protEnd;
      continue;
    }
    const nextCh = src.charCodeAt(lt + 1);
    // Skip closing tags, comments, doctype/PI
    if (nextCh === 47 /* '/' */ || nextCh === 33 /* '!' */ || nextCh === 63 /* '?' */) {
      const skipEnd = findTagEnd(src, lt);
      i = skipEnd === -1 ? lt + 1 : skipEnd;
      continue;
    }
    if (!/[a-zA-Z]/.test(src[lt + 1] || "")) {
      i = lt + 1;
      continue;
    }
    const tagEnd = findTagEnd(src, lt);
    if (tagEnd === -1) break;

    const openTag = src.slice(lt, tagEnd);
    const parsed = parseOpenTagAttrs(openTag);
    if (parsed) {
      const idAttr = parsed.attrs.find((a) => a.lowerName === "id" && a.hasValue);
      if (idAttr && decodeHtmlEntities(idAttr.rawValue) === targetId) {
        const selfClosing = parsed.selfClosing || VOID_TAGS.has(parsed.lowerTagName);
        if (selfClosing) {
          matches.push({
            tagName: parsed.tagName,
            openStart: lt,
            openEnd: tagEnd,
            closeStart: tagEnd,
            closeEnd: tagEnd,
            selfClosing: true,
          });
        } else {
          const balanced = findMatchingCloseTag(src, tagEnd, parsed.tagName, spans);
          if (balanced) {
            matches.push({
              tagName: parsed.tagName,
              openStart: lt,
              openEnd: tagEnd,
              closeStart: balanced.closeStart,
              closeEnd: balanced.closeEnd,
              selfClosing: false,
            });
          }
        }
      }
    }
    i = tagEnd;
  }

  return matches;
}

/**
 * Quote-aware balanced close-tag scanner that skips over child tag attributes
 * (preventing `title="</div>"` from closing an outer `<div>` early).
 */
function findMatchingCloseTag(src, searchFrom, tagName, spans) {
  const targetLower = tagName.toLowerCase();
  const isVoid = VOID_TAGS.has(targetLower);
  let depth = 1;
  let i = searchFrom;

  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) return null;

    const protEnd = getProtectedSpanEnd(lt, spans);
    if (protEnd !== -1) {
      i = protEnd;
      continue;
    }

    if (!/^<(?:\/?[a-zA-Z]|!|\?)/.test(src.slice(lt, lt + 3))) {
      i = lt + 1;
      continue;
    }

    const end = findTagEnd(src, lt);
    if (end === -1) return null;

    const slice = src.slice(lt, end);
    const m = /^<(\/)?([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/.exec(slice);
    if (m && m[2].toLowerCase() === targetLower) {
      const isClose = Boolean(m[1]);
      if (isClose) {
        depth -= 1;
        if (depth === 0) {
          return { closeStart: lt, closeEnd: end };
        }
      } else if (!isVoid) {
        const parsed = parseOpenTagAttrs(slice);
        if (!parsed?.selfClosing) {
          depth += 1;
        }
      }
    }

    i = end;
  }

  return null;
}

/**
 * Split CSS inline style declarations on `;` only when outside quotes and
 * parentheses so `data:image/svg+xml;utf8,...` and quoted values stay intact.
 */
function splitStyleDeclarations(cssText) {
  const parts = [];
  let quote = 0;
  let parenDepth = 0;
  let start = 0;

  for (let i = 0; i < cssText.length; i += 1) {
    const ch = cssText.charCodeAt(i);
    if (quote) {
      if (ch === 92 /* '\\' */ && i + 1 < cssText.length) {
        i += 1;
      } else if (ch === quote) {
        quote = 0;
      }
    } else if (ch === 34 /* '"' */ || ch === 39 /* "'" */) {
      quote = ch;
    } else if (ch === 40 /* '(' */) {
      parenDepth += 1;
    } else if (ch === 41 /* ')' */ && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === 59 /* ';' */ && parenDepth === 0) {
      parts.push(cssText.slice(start, i));
      start = i + 1;
    }
  }
  if (start < cssText.length) {
    parts.push(cssText.slice(start));
  }
  return parts;
}

/**
 * Parse inline CSS declaration list into an ordered Map<prop, value>, decoding
 * HTML entities first and preserving case on `--custom-properties`.
 */
function parseStyleAttr(rawStyle) {
  const map = new Map();
  if (!rawStyle || typeof rawStyle !== "string") return map;
  const decoded = decodeHtmlEntities(rawStyle);
  const parts = splitStyleDeclarations(decoded);
  for (const part of parts) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const rawKey = part.slice(0, colon).trim();
    const key = rawKey.startsWith("--") ? rawKey : rawKey.toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (key && val) {
      map.set(key, val);
    }
  }
  return map;
}

function serializeStyleMap(map) {
  const entries = [];
  for (const [k, v] of map.entries()) {
    if (k && v) entries.push(`${k}: ${v}`);
  }
  return entries.join("; ");
}

/**
 * Merge CSS property overrides cleanly into an HTML/SVG opening tag's real
 * `style="..."` attribute via attribute token spans (never mutates `data-style`,
 * quoted `style=` inside another attribute, or expands `$&`/`$1`).
 */
function mergeStyleIntoOpenTag(openTag, stylePatch) {
  if (!stylePatch || typeof stylePatch !== "object") return openTag;
  const entries = Object.entries(stylePatch).filter(([k]) => Boolean(k));
  if (entries.length === 0) return openTag;

  const parsed = parseOpenTagAttrs(openTag);
  if (!parsed) return openTag;

  const existingAttr = parsed.attrs.find((a) => a.lowerName === "style");
  const map = parseStyleAttr(existingAttr && existingAttr.hasValue ? existingAttr.rawValue : "");

  for (const [rawKey, rawVal] of entries) {
    const key = normalizeCssProp(rawKey);
    if (!key) continue;
    const val = rawVal == null ? "" : String(rawVal).trim();
    if (!val) {
      map.delete(key);
    } else if (isSafeCssValue(val)) {
      map.set(key, val);
    }
  }

  const nextStyle = serializeStyleMap(map);
  if (existingAttr) {
    if (!nextStyle) {
      let removeStart = existingAttr.start;
      while (removeStart > 0 && /\s/.test(openTag[removeStart - 1])) {
        removeStart -= 1;
      }
      return openTag.slice(0, removeStart) + openTag.slice(existingAttr.end);
    }
    const replacementAttr = `style="${escapeAttrDouble(nextStyle)}"`;
    return openTag.slice(0, existingAttr.start) + replacementAttr + openTag.slice(existingAttr.end);
  }

  if (!nextStyle) return openTag;
  const selfCloseMatch = /(\s*\/\s*>)$/.exec(openTag);
  if (selfCloseMatch) {
    const idx = selfCloseMatch.index;
    return `${openTag.slice(0, idx)} style="${escapeAttrDouble(nextStyle)}"${openTag.slice(idx)}`;
  }
  return `${openTag.slice(0, -1)} style="${escapeAttrDouble(nextStyle)}">`;
}

/**
 * Enforce single-root HTML/SVG structure and strict XSS defense on `newOuterHtml`.
 * Rejects <script>, <object>, <embed>, <base>, <meta http-equiv>, `srcdoc`,
 * `on*=` event handlers, `javascript:`/`vbscript:`/`data:text/html` URIs, and
 * multi-root / unbalanced fragments.
 */
function validateNewOuterHtml(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "invalid-outer-html" };
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_PATCH_BYTES) {
    return { ok: false, reason: "outer-html-size" };
  }
  if (!trimmed.startsWith("<") || !trimmed.endsWith(">")) {
    return { ok: false, reason: "malformed-outer-html" };
  }
  if (/<script\b/i.test(trimmed)) {
    return { ok: false, reason: "script-tag-disallowed" };
  }

  const openStack = [];
  let rootCount = 0;
  let i = 0;
  const len = trimmed.length;

  while (i < len) {
    const ch = trimmed[i];
    if (ch !== "<") {
      const nextLt = trimmed.indexOf("<", i);
      const textSeg = nextLt === -1 ? trimmed.slice(i) : trimmed.slice(i, nextLt);
      if (openStack.length === 0 && textSeg.trim().length > 0) {
        return {
          ok: false,
          reason: rootCount > 0 ? "multi-root-outer-html" : "malformed-outer-html",
        };
      }
      if (nextLt === -1) break;
      i = nextLt;
      continue;
    }

    // HTML comments allowed only inside the root element
    if (trimmed.startsWith("<!--", i)) {
      if (openStack.length === 0) {
        return { ok: false, reason: "malformed-outer-html" };
      }
      const commentEnd = trimmed.indexOf("-->", i + 4);
      if (commentEnd === -1) {
        return { ok: false, reason: "malformed-outer-html" };
      }
      i = commentEnd + 3;
      continue;
    }

    // Reject DOCTYPE / processing instructions in element fragments
    if (trimmed[i + 1] === "!" || trimmed[i + 1] === "?") {
      return { ok: false, reason: "malformed-outer-html" };
    }

    const tagEnd = findTagEnd(trimmed, i);
    if (tagEnd === -1) {
      return { ok: false, reason: "malformed-outer-html" };
    }
    const tagSlice = trimmed.slice(i, tagEnd);

    // Closing tag
    if (trimmed[i + 1] === "/") {
      const closeMatch = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>$/.exec(tagSlice);
      if (!closeMatch || openStack.length === 0) {
        return { ok: false, reason: "malformed-outer-html" };
      }
      const closeLower = closeMatch[1].toLowerCase();
      if (openStack[openStack.length - 1] !== closeLower) {
        return { ok: false, reason: "malformed-outer-html" };
      }
      openStack.pop();
      i = tagEnd;
      continue;
    }

    // Opening tag
    const parsed = parseOpenTagAttrs(tagSlice);
    if (!parsed) {
      return { ok: false, reason: "malformed-outer-html" };
    }

    if (openStack.length === 0) {
      rootCount += 1;
      if (rootCount > 1) {
        return { ok: false, reason: "multi-root-outer-html" };
      }
    }

    if (parsed.lowerTagName === "script") {
      return { ok: false, reason: "script-tag-disallowed" };
    }
    if (DISALLOWED_OUTER_TAGS.has(parsed.lowerTagName)) {
      return { ok: false, reason: "unsafe-tag-disallowed" };
    }

    for (const attr of parsed.attrs) {
      if (parsed.lowerTagName === "meta" && attr.lowerName === "http-equiv") {
        return { ok: false, reason: "unsafe-tag-disallowed" };
      }
      if (attr.lowerName === "srcdoc" || /^on[a-z]+$/.test(attr.lowerName)) {
        return { ok: false, reason: "unsafe-attr-disallowed" };
      }
      if (URI_ATTRS.has(attr.lowerName) && attr.hasValue) {
        const normUri = normalizeUriForSecurityCheck(attr.rawValue);
        if (
          normUri.startsWith("javascript:") ||
          normUri.startsWith("vbscript:") ||
          normUri.startsWith("data:text/html")
        ) {
          return { ok: false, reason: "unsafe-uri-disallowed" };
        }
      }
    }

    const isVoidOrSelfClosing = parsed.selfClosing || VOID_TAGS.has(parsed.lowerTagName);
    if (!isVoidOrSelfClosing) {
      openStack.push(parsed.lowerTagName);
    }

    i = tagEnd;
  }

  if (rootCount !== 1 || openStack.length !== 0) {
    return { ok: false, reason: "malformed-outer-html" };
  }

  return { ok: true, value: trimmed };
}

function findExactNonProtectedMatches(src, needle, spans) {
  if (!needle || typeof needle !== "string" || Buffer.byteLength(needle, "utf8") > MAX_PATCH_BYTES) {
    return [];
  }
  const positions = [];
  let idx = 0;
  while (idx < src.length) {
    const found = src.indexOf(needle, idx);
    if (found === -1) break;
    if (!isProtectedIndex(found, spans)) {
      positions.push(found);
      if (positions.length > 2) break;
    }
    idx = found + 1;
  }
  return positions;
}

function buildSuccessResult({ strategy, sourceText, nextSource, origSlice, replacement }) {
  const outerHtmlTruncated =
    Buffer.byteLength(origSlice, "utf8") > MAX_PATCH_BYTES ||
    Buffer.byteLength(replacement, "utf8") > MAX_PATCH_BYTES;
  return {
    ok: true,
    matched: true,
    strategy,
    changed: nextSource !== sourceText,
    nextSource,
    originalOuterHtml: outerHtmlTruncated ? null : origSlice,
    replacedOuterHtml: outerHtmlTruncated ? null : replacement,
    ...(outerHtmlTruncated ? { outerHtmlTruncated: true } : {}),
  };
}

/**
 * Apply or dry-run check a live sidebar edit against static HTML/SVG source text.
 */
export function patchElementInSource(sourceText, patch = {}) {
  if (typeof sourceText !== "string" || !sourceText.length) {
    return { ok: false, matched: false, reason: "empty-source" };
  }

  const {
    id = "",
    origOuterHtml = "",
    newOuterHtml = null,
    stylePatch = null,
    textPatch = undefined,
    isSvg = false,
    mode = "apply",
  } = patch;

  const hasOuterReplacement = typeof newOuterHtml === "string" && newOuterHtml.trim().length > 0;
  const hasStylePatch = Boolean(stylePatch && typeof stylePatch === "object" && Object.keys(stylePatch).length > 0);
  const hasTextPatch = typeof textPatch === "string";

  if (mode !== "check" && !hasOuterReplacement && !hasStylePatch && !hasTextPatch) {
    return { ok: false, matched: false, reason: "no-changes" };
  }

  let validatedOuter = null;
  if (hasOuterReplacement) {
    const v = validateNewOuterHtml(newOuterHtml);
    if (!v.ok) {
      return { ok: false, matched: false, reason: v.reason };
    }
    validatedOuter = v.value;
  }

  const spans = findProtectedSpans(sourceText);

  // Strategy 1: Exact unique origOuterHtml match (safest when available)
  if (origOuterHtml && typeof origOuterHtml === "string") {
    const exactPositions = findExactNonProtectedMatches(sourceText, origOuterHtml, spans);
    if (exactPositions.length === 1) {
      if (mode === "check") {
        return { ok: true, matched: true, strategy: "unique-outer-html" };
      }
      const start = exactPositions[0];
      const end = start + origOuterHtml.length;
      let replacement = origOuterHtml;

      if (validatedOuter) {
        replacement = validatedOuter;
      } else {
        const openEnd = findTagEnd(origOuterHtml, 0);
        if (openEnd === -1) {
          return { ok: false, matched: false, reason: "unparseable-element" };
        }
        let openTag = origOuterHtml.slice(0, openEnd);
        const parsedOpen = parseOpenTagAttrs(openTag);
        if (hasStylePatch) {
          openTag = mergeStyleIntoOpenTag(openTag, stylePatch);
        }
        const rest = origOuterHtml.slice(openEnd);
        if (hasTextPatch && rest.length > 0) {
          const closeIdx = rest.lastIndexOf("</");
          if (closeIdx !== -1) {
            const inner = rest.slice(0, closeIdx);
            const allowBr = !isSvg && !SVG_TEXT_TAGS.has(parsedOpen?.lowerTagName || "");
            if (isEditableTextInner(inner)) {
              replacement = `${openTag}${escapeHtmlText(textPatch, { allowBr })}${rest.slice(closeIdx)}`;
            } else {
              replacement = `${openTag}${rest}`;
            }
          } else {
            replacement = `${openTag}${rest}`;
          }
        } else {
          replacement = `${openTag}${rest}`;
        }
      }

      const nextSource = sourceText.slice(0, start) + replacement + sourceText.slice(end);
      return buildSuccessResult({
        strategy: "unique-outer-html",
        sourceText,
        nextSource,
        origSlice: origOuterHtml,
        replacement,
      });
    }
  }

  // Strategy 2: Unique id="..." balanced element span match
  if (id && typeof id === "string") {
    const idMatches = findUniqueIdSpans(sourceText, id, spans);
    if (idMatches.length === 1) {
      if (mode === "check") {
        return { ok: true, matched: true, strategy: "unique-id" };
      }
      const m = idMatches[0];
      const origSlice = sourceText.slice(m.openStart, m.closeEnd);
      let replacement;

      if (validatedOuter) {
        replacement = validatedOuter;
      } else {
        let openTag = sourceText.slice(m.openStart, m.openEnd);
        if (hasStylePatch) {
          openTag = mergeStyleIntoOpenTag(openTag, stylePatch);
        }
        if (m.selfClosing) {
          replacement = openTag;
        } else {
          const inner = sourceText.slice(m.openEnd, m.closeStart);
          const closeTag = sourceText.slice(m.closeStart, m.closeEnd);
          const allowBr = !isSvg && !SVG_TEXT_TAGS.has(m.tagName.toLowerCase());
          const nextInner =
            hasTextPatch && isEditableTextInner(inner)
              ? escapeHtmlText(textPatch, { allowBr })
              : inner;
          replacement = `${openTag}${nextInner}${closeTag}`;
        }
      }

      const nextSource = sourceText.slice(0, m.openStart) + replacement + sourceText.slice(m.closeEnd);
      return buildSuccessResult({
        strategy: "unique-id",
        sourceText,
        nextSource,
        origSlice,
        replacement,
      });
    }
    if (idMatches.length > 1) {
      return {
        ok: false,
        matched: false,
        reason: "ambiguous-match",
        message: `Multiple elements share id="${id}" in source — use Apply via Agent.`,
      };
    }
  }

  // Check if origOuterHtml was ambiguous (>1) vs absent (dynamic JS DOM)
  if (origOuterHtml) {
    const exactPositions = findExactNonProtectedMatches(sourceText, origOuterHtml, spans);
    if (exactPositions.length > 1) {
      return {
        ok: false,
        matched: false,
        reason: "ambiguous-match",
        message: "Multiple identical elements match in source — add an id or use Apply via Agent.",
      };
    }
  }

  return {
    ok: false,
    matched: false,
    reason: "dynamic-dom",
    message: "Element is dynamically generated or modified by script — use Apply via Agent.",
  };
}
