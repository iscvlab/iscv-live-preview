import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./mcp.js";

export { startServer };

/**
 * Parses CLI arguments supporting `--data-dir <dir>`, `--data-dir=<dir>`,
 * `--data_dir <dir>`, `--data_dir=<dir>`, `--ui-dir <dir>`, `--ui-dir=<dir>`,
 * `--ui_dir <dir>`, and `--ui_dir=<dir>`.
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  let dataDir = null;
  let uiDir = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" || arg === "--data_dir") {
      if (i + 1 < argv.length) {
        dataDir = argv[i + 1];
        i += 1;
      }
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg.startsWith("--data_dir=")) {
      dataDir = arg.slice("--data_dir=".length);
    } else if (arg === "--ui-dir" || arg === "--ui_dir") {
      if (i + 1 < argv.length) {
        uiDir = argv[i + 1];
        i += 1;
      }
    } else if (arg.startsWith("--ui-dir=")) {
      uiDir = arg.slice("--ui-dir=".length);
    } else if (arg.startsWith("--ui_dir=")) {
      uiDir = arg.slice("--ui_dir=".length);
    }
  }

  if (!dataDir || !dataDir.trim()) {
    dataDir = path.join(os.tmpdir(), "iscv-live-preview-data");
  }

  return {
    dataDir: path.resolve(dataDir),
    uiDir: uiDir && uiDir.trim() ? path.resolve(uiDir) : undefined,
  };
}

function isMainEntrypoint() {
  // CommonJS bundle detection (e.g. esbuild bin/server.cjs)
  if (typeof require !== "undefined" && typeof module !== "undefined") {
    return require.main === module;
  }

  // Pure ESM direct invocation detection
  if (typeof import.meta !== "undefined" && import.meta?.url && process.argv[1]) {
    try {
      const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
      const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
      return process.platform === "win32"
        ? entryPath.toLowerCase() === selfPath.toLowerCase()
        : entryPath === selfPath;
    } catch {
      const entryPath = path.resolve(process.argv[1]);
      const selfPath = path.resolve(fileURLToPath(import.meta.url));
      return process.platform === "win32"
        ? entryPath.toLowerCase() === selfPath.toLowerCase()
        : entryPath === selfPath;
    }
  }

  return false;
}

export async function main(argv = process.argv.slice(2)) {
  const { dataDir, uiDir } = parseCliArgs(argv);
  const instance = await startServer({ dataDir, uiDir, connectStdio: true });

  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;

    // Guarantee clean exit within 500 ms (zero zombie processes)
    const forceTimer = setTimeout(() => {
      process.exit(exitCode);
    }, 400);
    forceTimer.unref?.();

    try {
      await instance.close();
    } catch {
      // ignore teardown errors
    } finally {
      clearTimeout(forceTimer);
      process.exit(exitCode);
    }
  };

  if (instance.transport) {
    const prevOnClose = instance.transport.onclose;
    instance.transport.onclose = () => {
      try {
        prevOnClose?.();
      } catch {
        // ignore
      }
      void shutdown(0);
    };
  }

  process.stdin.on("end", () => {
    void shutdown(0);
  });
  process.stdin.on("close", () => {
    void shutdown(0);
  });
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") {
      void shutdown(0);
    }
  });
  process.on("SIGINT", () => {
    void shutdown(0);
  });
  process.on("SIGTERM", () => {
    void shutdown(0);
  });

  return instance;
}

if (isMainEntrypoint() && !process.env.ISCV_NO_AUTOSTART) {
  main().catch((err) => {
    process.stderr.write(`[iscv-live-preview] fatal startup error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
