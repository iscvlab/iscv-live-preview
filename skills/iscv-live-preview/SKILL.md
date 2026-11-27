---
name: iscv-live-preview
description: >-
  Live in-app HTML, standalone SVG, and deterministic motion-stage previewer in Antigravity side pane, inline chat, or full-page view with auto-reload, viewport switching, click-to-agent DOM inspection, and frame scrubbing.
---

# ISCV Live Preview (`iscv-live-preview`)

Preview local workspace `.html`, `.htm`, and `.svg` files—or raw HTML snippets—directly inside **Antigravity 2.0** without launching an external browser.

## Choosing the Right Tool

| User Intent | MCP Tool (`iscv-live-preview_preview`) | Surface Behavior |
| :--- | :--- | :--- |
| **Interactive preview, live-reload, inspect DOM, or scrub motion stage** | `iscv_preview_open` | Opens or updates the **ISCV Live Preview** workbench in Antigravity's Side Pane (`aux_pane`) or full-page sidebar (`global`). Re-calling updates the open pane in place without spawning duplicates. |
| **Quick compact preview card directly inside chat** | `iscv_preview_inline` | Renders a bounded (`≤ 800 px`) live preview card inline inside the conversation (`liveReload: false` by default with an opt-in Live toggle). |

## Key Capabilities & Parameter Tips

- **Auto Live-Reload**: External `.css` saves hot-swap `<link>` tags with zero flash; inline `<style>`-only edits patch styles in place; markup/JS edits reload cleanly while restoring scroll position and motion scrubber `frame`/`fps`.
- **Viewport & Aspect Switching**: Defaults to `"fit"` (automatically scaling fixed `1920×1080` motion stages cleanly inside narrow Side Panes while staying in Fit), or pass `viewport` (`"desktop"`, `"16:9"`, `"9:16"`, or `"1:1"`).
- **Click-to-Agent DOM Inspector & Live Visual Editor**: Opens with the **Inspect** sidebar ready in Side Pane / Full-Page mode (`inspect: true` default; clicking **Inspect** toggles both Inspect Mode and sidebar visibility), click any visible element (including elements inside `pointer-events: none` motion stages, outer CSS `box-shadow` frames, or standalone `.svg` diagrams) or pick via the clickable ancestor breadcrumb and Figma-style **Layers dropdown** (Z-stack + DOM hierarchy), live-edit its FG/BG colors (live WCAG 2.1 contrast), Box W/H, Typography, data-driven **Active Effects & Styles** (auto-detects active `box-shadow`, `text-shadow`, SVG `stroke`, `border`/`border-radius`/`outline`, `opacity`, `filter`/`backdrop-filter`, `mix-blend-mode`, `transform`, or any CSS property via **`+ Style`**), multiline Text (`Enter` → `<br>`), or safe-parsed Outer HTML (`0 ms` live DOM sync + `Reset`), attach the `Before → After` diff via **Attach Diff to Prompt** / **Ask Agent to Apply**, or opt into **Sync to File** for safe static `.html`/`.svg` disk persistence.
- **Auto Motion Stage Scrubber**: Automatically detects pages exposing `window.seekToFrame(frame, fps)` and reveals Play/Pause, single-frame step, timeline scrubbing, and editable FPS (`24`/`30`/`60`) + duration controls. Pass `frame`, `fps`, `durationSec`, or `aspectParam` (`"16x9"` / `"9x16"`) to jump directly to a target beat.
- **Empty Launch (`{}`)**: Opening from the Side Pane `+` menu or Sidebar restores the last previewed file or presents a Workspace File Picker for `.html`/`.htm`/`.svg` files.
