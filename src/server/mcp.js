import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { startLoopbackServer } from "./http.js";
import { createSessionManager } from "./session.js";

export const PANE_URI = "ui://iscv-live-preview/pane.html";
export const INLINE_URI = "ui://iscv-live-preview/inline.html";

const ROOTS_TIMEOUT_MS = 1500;
const VIEWPORT_ENUM = z.enum(["fit", "desktop", "16:9", "9:16", "1:1"]);
const ASPECT_ENUM = z.enum(["16x9", "9x16"]);

function getCurrentDir() {
  if (typeof __dirname === "string" && __dirname.length > 0) {
    return __dirname;
  }
  if (typeof import.meta !== "undefined" && import.meta?.url) {
    return path.dirname(fileURLToPath(import.meta.url));
  }
  return process.cwd();
}

function injectOriginIntoUiHtml(htmlText, origin) {
  const originScript = `<script>window.__HLP_ORIGIN__=${JSON.stringify(origin)};</script>`;
  const charsetRe = /<meta\s+charset\s*=\s*["']?utf-8["']?\s*\/?>/i;
  const m = charsetRe.exec(htmlText);
  if (m) {
    const idx = m.index + m[0].length;
    return htmlText.slice(0, idx) + originScript + htmlText.slice(idx);
  }
  const headMatch = /<head[^>]*>/i.exec(htmlText);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return htmlText.slice(0, idx) + originScript + htmlText.slice(idx);
  }
  return originScript + htmlText;
}

function readUiHtml(filename, uiDir) {
  const envUiDir = process.env.ISCV_UI_DIR;
  const searchDirs = [];

  if (typeof uiDir === "string" && uiDir.trim()) {
    searchDirs.push(path.resolve(uiDir.trim()));
  }
  if (typeof envUiDir === "string" && envUiDir.trim()) {
    searchDirs.push(path.resolve(envUiDir.trim()));
  }

  for (const dir of searchDirs) {
    const p = path.join(dir, filename);
    try {
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, "utf8");
      }
    } catch {
      // continue
    }
  }

  const curDir = getCurrentDir();
  const fallbackDirs = [
    path.resolve(curDir, "../ui"),
    path.resolve(curDir, "../../ui"),
    path.resolve(curDir, "../dist/ui"),
    path.resolve(curDir, "../../dist/ui"),
    path.resolve(curDir, "../src/ui"),
    path.resolve(curDir, "../../src/ui"),
  ];

  for (const dir of fallbackDirs) {
    const p = path.join(dir, filename);
    try {
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, "utf8");
      }
    } catch {
      // continue
    }
  }

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><title>ISCV Live Preview</title></head><body><p>UI bundle (${filename}) not built yet. Run <code>npm run build</code>.</p></body></html>`;
}

async function getMcpRoots(server) {
  try {
    const caps = server.server?.getClientCapabilities?.();
    if (!caps?.roots) return [];

    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ROOTS_TIMEOUT_MS);
      timer.unref?.();
    });

    const result = await Promise.race([server.server.listRoots(), timeoutPromise]);
    if (timer) clearTimeout(timer);

    if (!result || !Array.isArray(result.roots)) return [];

    const dirs = [];
    for (const root of result.roots) {
      if (typeof root?.uri === "string" && root.uri.startsWith("file://")) {
        try {
          dirs.push(fileURLToPath(root.uri));
        } catch {
          // ignore invalid file:// URI
        }
      }
    }
    return dirs;
  } catch {
    return [];
  }
}

function summarizePayload(payload) {
  if (payload.mode === "picker") {
    return `Opened ISCV Live Preview workspace picker (${payload.suggestedFiles?.length || 0} suggested, ${payload.recentFiles?.length || 0} recent files).`;
  }
  if (!payload.filePath) {
    return `Opened inline ${payload.kind.toUpperCase()} preview "${payload.title}" (session ${payload.sessionId}).`;
  }
  const motion = payload.motionHint?.hasSeekToFrame
    ? ` | motion stage ${payload.motionHint.fps} fps, ${payload.motionHint.durationSec}s`
    : "";
  return `Opened live ${payload.kind.toUpperCase()} preview for ${payload.relPath || payload.filePath} (viewport: ${payload.viewport}${motion}).`;
}

/**
 * Starts the loopback preview HTTP server, registers SEP-1865 MCP App
 * resources and tools, and connects over stdio (unless connectStdio=false).
 */
export async function startServer({
  dataDir,
  uiDir,
  bridgeScriptSource,
  connectStdio = true,
} = {}) {
  let loopback = null;
  const sessionManager = createSessionManager({
    dataDir,
    onBroadcast: (sid, payload) => {
      loopback?.broadcastChange(sid, payload);
    },
  });

  // Start loopback HTTP server FIRST so RESOURCE_CSP has the exact bound origin
  loopback = await startLoopbackServer({
    dataDir,
    sessionManager,
    bridgeScriptSource,
  });
  sessionManager.setOrigin(loopback.origin);

  const RESOURCE_CSP = {
    frameDomains: [loopback.origin],
    connectDomains: [],
    resourceDomains: [],
    baseUriDomains: [],
  };

  const RESOURCE_UI_META = {
    prefersBorder: false,
    csp: RESOURCE_CSP,
  };

  const server = new McpServer({
    name: "iscv-live-preview",
    version: "1.0.0",
  });

  // Register UI App Resources (pane + inline)
  registerAppResource(
    server,
    "ISCV Live Preview Workbench",
    PANE_URI,
    {
      description:
        "Interactive live HTML, SVG, and deterministic motion-stage preview workbench for Antigravity side pane and full-page sidebar.",
      _meta: { ui: RESOURCE_UI_META },
    },
    async () => {
      const rawHtml = readUiHtml("pane.html", uiDir);
      const html = injectOriginIntoUiHtml(rawHtml, loopback.origin);
      return {
        contents: [
          {
            uri: PANE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: RESOURCE_UI_META },
          },
        ],
      };
    },
  );

  registerAppResource(
    server,
    "ISCV Live Preview Inline Card",
    INLINE_URI,
    {
      description: "Compact bounded live HTML/SVG preview card rendered inline in chat.",
      _meta: { ui: RESOURCE_UI_META },
    },
    async () => {
      const rawHtml = readUiHtml("inline.html", uiDir);
      const html = injectOriginIntoUiHtml(rawHtml, loopback.origin);
      return {
        contents: [
          {
            uri: INLINE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: RESOURCE_UI_META },
          },
        ],
      };
    },
  );

  // Model Tool 1: iscv_preview_open (aux_pane + global entrypoints; ALL inputs optional)
  const openInputSchema = z.object({
    filePath: z
      .string()
      .describe("Absolute or workspace-relative path to a local .html, .htm, or .svg file.")
      .optional(),
    html: z
      .string()
      .describe("Raw inline HTML or SVG markup to preview in memory (max 2 MiB).")
      .optional(),
    rootDir: z
      .string()
      .describe("Optional explicit preview root directory (must be an ancestor of filePath).")
      .optional(),
    viewport: VIEWPORT_ENUM.describe("Viewport preset: fit (default), desktop, 16:9, 9:16, or 1:1.").optional(),
    aspectParam: ASPECT_ENUM.describe("Optional ?aspect= query parameter (16x9 or 9x16).").optional(),
    inspect: z
      .boolean()
      .describe("Start with Click-to-Agent DOM inspector & sidebar open (default true in pane mode).")
      .optional(),
    frame: z
      .number()
      .min(0)
      .describe("Initial motion-stage frame index to seek via window.seekToFrame.")
      .optional(),
    fps: z.number().min(1).max(240).describe("Override motion-stage FPS.").optional(),
    durationSec: z
      .number()
      .positive()
      .max(3600)
      .describe("Override motion-stage duration in seconds.")
      .optional(),
    title: z.string().describe("Optional display title for the preview.").optional(),
    forceReload: z.boolean().describe("Force a full iframe reload even if the same file is open.").optional(),
    watchEnabled: z.boolean().describe("Enable automatic live-reload file watching (default true).").optional(),
  });

  registerAppTool(
    server,
    "iscv_preview_open",
    {
      title: "ISCV Live Preview",
      description:
        "Open or update a live HTML, standalone SVG, or deterministic motion-stage preview in Antigravity's Side Pane or full-page sidebar with auto-reload, viewport presets, DOM inspector, and seekToFrame scrubber. Calling with empty {} restores the last file or opens the Workspace File Picker.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: openInputSchema,
      _meta: {
        ui: { resourceUri: PANE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "ISCV Live Preview" },
            { type: "global", title: "ISCV Live Preview" },
          ],
        },
      },
    },
    async (args = {}) => {
      try {
        const mcpRoots = await getMcpRoots(server);
        const payload = sessionManager.openPreview({
          ...args,
          mcpRoots,
          inspect: args.inspect ?? true,
          watchEnabled: args.watchEnabled ?? true,
        });
        return {
          content: [{ type: "text", text: summarizePayload(payload) }],
          structuredContent: payload,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Preview error: ${err?.message || String(err)}` }],
          isError: true,
        };
      }
    },
  );

  // Model Tool 2: iscv_preview_inline (chat-inline card; STRICTLY NO entrypoints; ALL inputs optional)
  const inlineInputSchema = z.object({
    filePath: z
      .string()
      .describe("Absolute or workspace-relative path to a local .html, .htm, or .svg file.")
      .optional(),
    html: z
      .string()
      .describe("Raw inline HTML or SVG markup to render inline in chat (max 2 MiB).")
      .optional(),
    rootDir: z
      .string()
      .describe("Optional explicit preview root directory (must be an ancestor of filePath).")
      .optional(),
    viewport: VIEWPORT_ENUM.describe("Viewport preset: fit, desktop, 16:9, 9:16, or 1:1.").optional(),
    aspectParam: ASPECT_ENUM.describe("Optional ?aspect= query parameter (16x9 or 9x16).").optional(),
    inspect: z.boolean().describe("Enable Click-to-Agent DOM inspector.").optional(),
    frame: z.number().min(0).describe("Initial motion-stage frame index.").optional(),
    fps: z.number().min(1).max(240).describe("Override motion-stage FPS.").optional(),
    durationSec: z.number().positive().max(3600).describe("Override motion-stage duration in seconds.").optional(),
    title: z.string().describe("Optional display title for the inline preview card.").optional(),
    forceReload: z.boolean().describe("Force a full reload of the preview.").optional(),
    height: z
      .number()
      .min(180)
      .max(660)
      .describe("Card height in pixels (180 to 660, default 480).")
      .optional(),
    liveReload: z
      .boolean()
      .describe("Enable live-reload watching on the inline card (default false).")
      .optional(),
  });

  registerAppTool(
    server,
    "iscv_preview_inline",
    {
      title: "ISCV Inline Preview",
      description:
        "Render a compact bounded (<= 800 px) live HTML or SVG preview card directly inline inside the chat conversation.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: inlineInputSchema,
      _meta: {
        ui: { resourceUri: INLINE_URI },
      },
    },
    async (args = {}) => {
      try {
        const mcpRoots = await getMcpRoots(server);
        const payload = sessionManager.openPreview({
          ...args,
          mcpRoots,
          inspect: args.inspect ?? false,
          height: args.height ?? 480,
          watchEnabled: args.liveReload ?? false,
        });
        return {
          content: [{ type: "text", text: summarizePayload(payload) }],
          structuredContent: payload,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Inline preview error: ${err?.message || String(err)}` }],
          isError: true,
        };
      }
    },
  );

  // App-only Tool 1: iscv_preview_list_files
  server.registerTool(
    "iscv_preview_list_files",
    {
      title: "List Previewable Workspace Files",
      description: "Scan workspace directories for previewable .html, .htm, and .svg files.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        dir: z.string().optional(),
        query: z.string().optional(),
        maxDepth: z.number().int().min(1).max(8).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args = {}) => {
      try {
        const mcpRoots = await getMcpRoots(server);
        const result = sessionManager.listWorkspaceFiles({ ...args, mcpRoots });
        return {
          content: [{ type: "text", text: `Found ${result.files.length} previewable file(s).` }],
          structuredContent: result,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `List files error: ${err?.message || String(err)}` }],
          isError: true,
        };
      }
    },
  );

  // App-only Tool 2: iscv_preview_select_file
  server.registerTool(
    "iscv_preview_select_file",
    {
      title: "Select Preview File",
      description: "Open a selected workspace .html, .htm, or .svg file in the active preview pane.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        filePath: z.string().min(1).optional(),
        rootDir: z.string().optional(),
        viewport: VIEWPORT_ENUM.optional(),
        aspectParam: ASPECT_ENUM.optional(),
        inspect: z.boolean().optional(),
        frame: z.number().min(0).optional(),
        fps: z.number().min(1).max(240).optional(),
        durationSec: z.number().positive().max(3600).optional(),
        forceReload: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args = {}) => {
      try {
        const mcpRoots = await getMcpRoots(server);
        if (!args.filePath) {
          const scan = sessionManager.listWorkspaceFiles({
            dir: args.rootDir || undefined,
            mcpRoots,
          });
          return {
            content: [{ type: "text", text: `Found ${scan.files.length} previewable file(s).` }],
            structuredContent: {
              rootDir: scan.rootDirs[0] || null,
              rootDirs: scan.rootDirs,
              files: scan.files,
              truncated: scan.truncated,
            },
          };
        }
        const payload = sessionManager.openPreview({
          ...args,
          mcpRoots,
          watchEnabled: true,
        });
        return {
          content: [{ type: "text", text: summarizePayload(payload) }],
          structuredContent: payload,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Select file error: ${err?.message || String(err)}` }],
          isError: true,
        };
      }
    },
  );

  // App-only Tool 3: iscv_preview_control
  server.registerTool(
    "iscv_preview_control",
    {
      title: "Control Preview Session",
      description:
        "Pause/resume watching, force reload, list workspace files, patch elements to disk, or persist stage FPS/duration/viewport overrides.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: z.object({
        action: z
          .enum([
            "pause-watch",
            "resume-watch",
            "toggle-watch",
            "pause_watch",
            "resume_watch",
            "toggle_watch",
            "reload",
            "list-files",
            "list_files",
            "save-stage-override",
            "save_stage_override",
            "update-stage",
            "update_stage",
            "set-viewport",
            "set_viewport",
            "check-patch",
            "check_patch",
            "patch-element",
            "patch_element",
          ])
          .optional(),
        filePath: z.string().optional(),
        rootDir: z.string().optional(),
        dir: z.string().optional(),
        query: z.string().optional(),
        maxDepth: z.number().int().min(1).max(8).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        watchPaused: z.boolean().optional(),
        fps: z.number().min(1).max(240).optional(),
        durationSec: z.number().positive().max(3600).optional(),
        viewport: VIEWPORT_ENUM.optional(),
        sessionId: z.string().optional(),
        elementId: z.string().optional(),
        origOuterHtml: z.string().optional(),
        newOuterHtml: z.string().optional(),
        stylePatch: z.record(z.string(), z.string()).optional(),
        textPatch: z.string().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args = {}) => {
      try {
        const needsRoots =
          args.action === "list_files" ||
          args.action === "list-files" ||
          args.action === "check_patch" ||
          args.action === "check-patch" ||
          args.action === "patch_element" ||
          args.action === "patch-element";
        const mcpRoots = needsRoots ? await getMcpRoots(server) : undefined;
        const res = sessionManager.control({ ...args, mcpRoots });
        return {
          content: [{ type: "text", text: `Control action "${res.action}" applied.` }],
          structuredContent: res,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Control error: ${err?.message || String(err)}` }],
          isError: true,
        };
      }
    },
  );

  let transport = null;
  if (connectStdio !== false) {
    transport = new StdioServerTransport();
    await server.connect(transport);
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      sessionManager.close();
    } catch {
      // ignore
    }
    try {
      await loopback.close();
    } catch {
      // ignore
    }
    try {
      await server.close();
    } catch {
      // ignore
    }
  }

  return {
    server,
    transport,
    loopback,
    sessionManager,
    close,
  };
}
