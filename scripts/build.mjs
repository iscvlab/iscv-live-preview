import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const TEN_MIB = 10 * 1024 * 1024;

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, "<\\/script");
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, "<\\/style");
}

function formatSizeReport(label, byteLength) {
  const kib = (byteLength / 1024).toFixed(1);
  const pct = ((byteLength / TEN_MIB) * 100).toFixed(2);
  return `  ${label.padEnd(18)} ${String(byteLength).padStart(9)} B  (${kib.padStart(7)} KiB | ${pct.padStart(5)}% of 10 MiB)`;
}

function buildHtmlShell({ mode, title, css, js }) {
  const safeCss = escapeInlineStyle(css);
  const safeJs = escapeInlineScript(js);
  return [
    "<!DOCTYPE html>",
    `<html lang="en" class="mode-${mode}">`,
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${title}</title>`,
    `<style>${safeCss}</style>`,
    "</head>",
    `<body class="mode-${mode}">`,
    '<div id="app"></div>',
    `<script>${safeJs}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function copyDirClean(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return false;
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  fs.cpSync(srcDir, dstDir, { recursive: true });
  return true;
}

function syncToLocalPluginDir() {
  const targetDir = path.join(
    os.homedir(),
    ".gemini",
    "config",
    "plugins",
    "iscv-live-preview"
  );
  fs.mkdirSync(targetDir, { recursive: true });

  const rootFiles = [
    "plugin.json",
    "mcp_config.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.txt",
    "README.md",
  ];
  for (const rel of rootFiles) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(targetDir, rel));
    }
  }

  // Sync standalone server binary cleanly
  const targetBinDir = path.join(targetDir, "bin");
  fs.rmSync(targetBinDir, { recursive: true, force: true });
  fs.mkdirSync(targetBinDir, { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, "bin", "server.cjs"),
    path.join(targetBinDir, "server.cjs")
  );

  // Sync runtime directories cleanly (zero stale or nested dirs)
  for (const dirName of ["assets", "ui", "skills"]) {
    copyDirClean(path.join(ROOT, dirName), path.join(targetDir, dirName));
  }

  console.log(`\nSynced runtime plugin files to: ${targetDir}`);
}

async function main() {
  const syncLocal = process.argv.includes("--sync-local");

  fs.mkdirSync(path.join(ROOT, "bin"), { recursive: true });
  fs.mkdirSync(path.join(ROOT, "ui"), { recursive: true });

  // 1. Bundle browser bridge into an in-memory IIFE string
  const bridgeBuild = await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "bridge", "bridge.js")],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2020",
    minify: true,
    write: false,
  });
  const bridgeCode = bridgeBuild.outputFiles[0].text;

  // 2. Bundle standalone Node MCP server with inlined bridge code
  const serverOut = path.join(ROOT, "bin", "server.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "server", "index.js")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    outfile: serverOut,
    logOverride: {
      "empty-import-meta": "silent",
    },
    define: {
      __ISCV_BUNDLED_BRIDGE_JS__: JSON.stringify(bridgeCode),
    },
  });

  // 3. Minify shared CSS
  const rawCss = fs.readFileSync(
    path.join(ROOT, "src", "ui", "shared.css"),
    "utf8"
  );
  const cssTransformed = await esbuild.transform(rawCss, {
    loader: "css",
    minify: true,
  });
  const minifiedCss = cssTransformed.code.trim();

  // 4. Bundle Pane & Inline single-file MCP App HTML views
  const targets = [
    {
      mode: "pane",
      title: "ISCV Live Preview",
      entry: path.join(ROOT, "src", "ui", "pane.js"),
      out: path.join(ROOT, "ui", "pane.html"),
      label: "ui/pane.html",
    },
    {
      mode: "inline",
      title: "ISCV Live Preview (Inline)",
      entry: path.join(ROOT, "src", "ui", "inline.js"),
      out: path.join(ROOT, "ui", "inline.html"),
      label: "ui/inline.html",
    },
  ];

  const htmlReports = [];
  for (const t of targets) {
    const uiBuild = await esbuild.build({
      entryPoints: [t.entry],
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "es2020",
      minify: true,
      write: false,
      define: {
        "process.env.NODE_ENV": '"production"',
      },
    });
    const jsCode = uiBuild.outputFiles[0].text;
    const html = buildHtmlShell({
      mode: t.mode,
      title: t.title,
      css: minifiedCss,
      js: jsCode,
    });
    fs.writeFileSync(t.out, html, "utf8");
    const size = Buffer.byteLength(html, "utf8");
    if (size >= TEN_MIB) {
      throw new Error(
        `${t.label} exceeds 10 MiB Antigravity MCP App cap (${size} bytes)`
      );
    }
    htmlReports.push({ label: t.label, size });
  }

  const serverSize = fs.statSync(serverOut).size;
  console.log("ISCV Live Preview build complete:");
  console.log(formatSizeReport("bin/server.cjs", serverSize));
  for (const rep of htmlReports) {
    console.log(formatSizeReport(rep.label, rep.size));
  }

  if (syncLocal) {
    syncToLocalPluginDir();
  }
}

main().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
