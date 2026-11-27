const FPS_CONST_RE = /\b(?:STAGE_FPS|TARGET_FPS|FPS)\s*=\s*(24|25|30|48|50|60|120)\b/;
const FPS_SIG_RE =
  /(?:seekToFrame\s*=\s*(?:function\s*)?|function\s+seekToFrame\s*)\([^,)]*,\s*\w+\s*=\s*(\d{2,3})\s*\)/;
const FPS_FALLBACK_RE = /\bfps\s*=\s*fps\s*(?:\|\||\?\?)\s*(\d{2,3})\b/;
const FPS_CALLSITE_RE = /window\.seekToFrame\(\s*\d+\s*,\s*(\d{2,3})\s*\)/;

const TOTAL_FRAMES_CONST_RE = /\b(?:TOTAL_FRAMES|MAX_FRAMES)\s*=\s*(\d{2,5})\b/;
const DURATION_CONST_RE = /\b(?:STAGE_DURATION_SEC|TOTAL_DURATION|DURATION_SEC)\s*=\s*(\d+(?:\.\d+)?)\b/;
const CLAMP_FRAMES_RE = /\bclamp\(\s*(?:frame|frameIndex|f)\s*,\s*0\s*,\s*(\d{2,5})\s*\)/;
const PROSE_DURATION_RE = /(\d+(?:\.\d+)?)\s*s(?:ec(?:onds)?)?\s+total\b/i;
const TIMELINE_CALL_RE =
  /\b(?:sceneAlpha|prog)\(\s*[^,)]+,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?(?:\s*,\s*(\d+(?:\.\d+)?))?/g;

const SEEK_TO_FRAME_RE =
  /\b(?:window|globalThis|self)\.seekToFrame\b|\b(?:function\s+seekToFrame\s*\(|(?:const|let|var)\s+seekToFrame\s*=)|window\s*\[\s*['"]seekToFrame['"]\s*\]/;

const ASPECT_PARAM_RE = /params\.get\(\s*['"](?:aspect|mode)['"]\s*\)|aspect-9x16/;

/**
 * Statically inspects HTML source for deterministic `window.seekToFrame` motion
 * stage metadata (FPS, duration, total frames, aspect-param support).
 */
export function analyzeMotionHints(htmlSource) {
  if (typeof htmlSource !== "string" || htmlSource.length === 0) {
    return {
      hasSeekToFrame: false,
      fps: null,
      durationSec: null,
      totalFrames: null,
      supportsAspectParam: false,
      source: "none",
    };
  }

  const hasSeekToFrame = SEEK_TO_FRAME_RE.test(htmlSource);
  const supportsAspectParam = ASPECT_PARAM_RE.test(htmlSource);

  if (!hasSeekToFrame) {
    return {
      hasSeekToFrame: false,
      fps: null,
      durationSec: null,
      totalFrames: null,
      supportsAspectParam,
      source: "none",
    };
  }

  // 4-step static FPS extraction
  let fps = null;
  let fpsSource = null;

  let m = FPS_CONST_RE.exec(htmlSource);
  if (m) {
    fps = Number(m[1]);
    fpsSource = "constant";
  } else if ((m = FPS_SIG_RE.exec(htmlSource)) !== null) {
    fps = Number(m[1]);
    fpsSource = "signature";
  } else if ((m = FPS_FALLBACK_RE.exec(htmlSource)) !== null) {
    fps = Number(m[1]);
    fpsSource = "fallback";
  } else if ((m = FPS_CALLSITE_RE.exec(htmlSource)) !== null) {
    fps = Number(m[1]);
    fpsSource = "callsite";
  }

  if (!Number.isFinite(fps) || fps < 1 || fps > 240) {
    fps = 30;
    fpsSource = "default";
  }

  // 4-step static duration / totalFrames extraction
  let totalFrames = null;
  let durationSec = null;
  let durSource = null;

  const tfConst = TOTAL_FRAMES_CONST_RE.exec(htmlSource);
  const durConst = DURATION_CONST_RE.exec(htmlSource);
  if (tfConst) {
    const val = Number(tfConst[1]);
    if (Number.isFinite(val) && val > 0) {
      totalFrames = Math.round(val);
      durSource = "constant";
    }
  }
  if (durConst) {
    const val = Number(durConst[1]);
    if (Number.isFinite(val) && val > 0) {
      durationSec = Number(val.toFixed(3));
      durSource = "constant";
    }
  }

  if (totalFrames === null && durationSec === null) {
    const clampMatch = CLAMP_FRAMES_RE.exec(htmlSource);
    if (clampMatch) {
      const val = Number(clampMatch[1]);
      if (Number.isFinite(val) && val > 0) {
        totalFrames = Math.round(val);
        durSource = "clamp";
      }
    }
  }

  if (totalFrames === null && durationSec === null) {
    const proseMatch = PROSE_DURATION_RE.exec(htmlSource);
    if (proseMatch) {
      const val = Number(proseMatch[1]);
      if (Number.isFinite(val) && val > 0 && val <= 3600) {
        durationSec = Number(val.toFixed(3));
        durSource = "comment";
      }
    }
  }

  if (totalFrames === null && durationSec === null) {
    let maxEnd = 0;
    TIMELINE_CALL_RE.lastIndex = 0;
    while ((m = TIMELINE_CALL_RE.exec(htmlSource)) !== null) {
      for (let i = 1; i <= 4; i += 1) {
        if (m[i] === undefined) continue;
        const v = Number(m[i]);
        if (Number.isFinite(v) && v > maxEnd && v <= 600) {
          maxEnd = v;
        }
      }
    }
    if (maxEnd > 0) {
      durationSec = Number((maxEnd + 1.0).toFixed(3));
      durSource = "timeline-heuristic";
    }
  }

  if (totalFrames !== null && durationSec === null) {
    durationSec = Number((totalFrames / fps).toFixed(3));
  } else if (durationSec !== null && totalFrames === null) {
    totalFrames = Math.max(1, Math.round(durationSec * fps));
  } else if (totalFrames === null && durationSec === null) {
    durationSec = 10;
    totalFrames = 10 * fps;
    durSource = "default";
  }

  const source = durSource && durSource !== "default" ? durSource : fpsSource || "default";

  return {
    hasSeekToFrame: true,
    fps,
    durationSec,
    totalFrames,
    supportsAspectParam,
    source,
  };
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

/**
 * Linear HTML scanner that locates real `<style>...</style>` body ranges while
 * safely skipping HTML comments (`<!-- ... -->`), quoted tag attributes, and
 * `<script>...</script>` (including self-closing `<script />`) blocks.
 */
function findStyleBodyRanges(html) {
  const ranges = [];
  const lower = html.toLowerCase();
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = lower.indexOf("<", i);
    if (lt === -1) break;

    // Skip HTML comments
    if (lower.startsWith("<!--", lt)) {
      const endComment = lower.indexOf("-->", lt + 4);
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // Skip <script ...>...</script> (and self-closing <script ... />)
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
      const closeScript = lower.indexOf("</script", openEnd + 1);
      if (closeScript === -1) break;
      const closeEnd = html.indexOf(">", closeScript + 8);
      i = closeEnd === -1 ? len : closeEnd + 1;
      continue;
    }

    // Match <style ...>...</style>
    if (
      lower.startsWith("<style", lt) &&
      (lt + 6 === len || /[\s/>]/.test(lower[lt + 6]))
    ) {
      const openEnd = findTagCloseIndex(html, lt);
      if (openEnd === -1) break;
      // Ignore self-closing <style />
      if (html[openEnd - 1] === "/") {
        i = openEnd + 1;
        continue;
      }
      const closeStyle = lower.indexOf("</style", openEnd + 1);
      if (closeStyle === -1) break;
      const closeEnd = html.indexOf(">", closeStyle + 7);
      ranges.push({ bodyStart: openEnd + 1, bodyEnd: closeStyle });
      i = closeEnd === -1 ? len : closeEnd + 1;
      continue;
    }

    // Skip over any other HTML/SVG tag including quoted attribute values
    if (/^<(?:\/?[a-zA-Z]|!|\?)/.test(html.slice(lt, lt + 3))) {
      const tagEnd = findTagCloseIndex(html, lt);
      if (tagEnd === -1) break;
      i = tagEnd + 1;
      continue;
    }

    i = lt + 1;
  }

  return ranges;
}

/**
 * Extracts the CSS body strings of all top-level `<style>` elements (excluding
 * comments and `<script>` bodies) in document order.
 */
export function extractStyleBodies(html) {
  if (typeof html !== "string" || html.length === 0) return [];
  const ranges = findStyleBodyRanges(html);
  return ranges.map((r) => html.slice(r.bodyStart, r.bodyEnd));
}

/**
 * Returns HTML with the inner CSS bodies of all real `<style>` elements stripped
 * so callers can detect inline `<style>`-only edits safely (D-13).
 */
export function stripStyleBodies(html) {
  if (typeof html !== "string" || html.length === 0) return "";
  const ranges = findStyleBodyRanges(html);
  if (ranges.length === 0) return html;

  let out = "";
  let cursor = 0;
  for (const r of ranges) {
    out += html.slice(cursor, r.bodyStart);
    cursor = r.bodyEnd;
  }
  out += html.slice(cursor);
  return out;
}
