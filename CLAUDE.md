# CLAUDE.md

This file provides guidance to Claude Code when working in this repository.

## Project Overview

claude-terminal is a mobile-friendly, single-page web app that opens a real interactive
terminal in the browser, running `claude agents` (Claude Code CLI) inside a tmux session rooted
at a filesystem path you choose. One session is viewable at a time. Sessions persist in
tmux after the browser tab closes; re-entering the same path later reattaches to the same
session (the tmux session name is deterministically derived from the path).

This replaces a much larger predecessor app, `agent-viewer`, which managed many concurrent
agents via a kanban board. This repo shares no code or history with it — only the general
concept of running Claude Code inside tmux. Deliberately dropped versus that predecessor:

- Kanban board / multi-session list or picker
- Session registry and state polling (running / idle / completed classification)
- LLM-generated session labels
- File upload
- Drag-and-drop
- Hand-rolled ANSI-to-HTML terminal rendering (replaced by a real PTY + xterm.js)
- A kill/end-session button in the UI — cleanup of tmux sessions is manual, via `tmux`
  directly

**Security note:** this app grants shell access to any path on the host it's given. Only
bind/expose it on trusted networks (localhost/LAN/Tailscale) unless authentication is
added later.

## Commands

```bash
npm start                          # Start server at http://localhost:3000
HOST=0.0.0.0 PORT=3000 npm start  # Bind to network on custom port
```

There is no build step, no test suite, and no linter configured.

## System Dependencies

Required on `PATH` before `npm install`/`npm start`:

- **tmux**
- **claude** (Claude Code CLI)
- **build-essential** (`gcc`, `make`) — needed to compile `node-pty`'s native binding.
  Install with `sudo apt install -y build-essential` if `npm install` fails with a
  `node-gyp`/`make not found` error.

## Architecture

Two small pieces, no frameworks or bundler:

- **`server.js`** — Express (static file serving + one JSON endpoint) sharing an HTTP
  server with a `ws` WebSocket server at `/ws`. On each WebSocket connection it validates
  the requested path, derives a deterministic tmux session name from it, and spawns a real
  PTY via `node-pty` running `tmux new-session -A -s <name> -c <path> claude agents`, with
  the session's `window-size` option set to `latest` so the shared window follows whichever
  attached client last interacted with it instead of shrinking to the smallest one. PTY
  output streams to the client; client keystrokes and resize events stream back. Multiple
  connections to the same path attach to the same tmux session concurrently (standard tmux
  multi-client behavior) rather than one taking over from another.
- **`public/`** — `index.html` + `app.js` + `style.css`. Terminal rendering is
  `@xterm/xterm` + `@xterm/addon-fit`, vendored locally as static files under
  `public/vendor/xterm/` (no npm/bundler for the frontend) — not loaded from a CDN, so the
  app has no external network dependency once a client can reach the server. To upgrade,
  re-download the matching version's `xterm.css`, `lib/xterm.js`, and
  `addon-fit/lib/addon-fit.js` into that directory. The mobile-only on-screen toolbar
  (Tab / Return / arrows / Esc / a
  Direct-Submit mode toggle) injects raw byte sequences into the same data channel as
  normal keystrokes; in Submit mode, typed text is buffered in a textarea above the
  toolbar and sent as a whole (terminated with Enter) instead of key-by-key.

### tmux session naming

`deriveSessionName()` in `server.js` resolves the path, sanitizes it into a short slug,
and appends an 8-char SHA-1 hash of the *full* resolved path — the hash is taken before
truncation, so two different long paths that would otherwise truncate to the same slug
still get distinct session names. Sessions are prefixed `ct-` in `tmux ls`.

### WebSocket message protocol

- **Server → client**: raw PTY bytes, no envelope.
- **Client → server**: JSON — `{"t":"i","d":"<string>"}` for keystrokes/input,
  `{"t":"r","cols":N,"rows":N}` for resize.
- **Custom WS close codes** (app-defined, 4000–4999 range):
  - `4001` — no `path` query param provided
  - `4004` — path does not exist or is not a directory
  - `4005` — the tmux/claude process exited unexpectedly

### Last-used path persistence

`GET /api/last-path` reads a small server-side `.state.json` file (gitignored, created at
runtime) so the app auto-connects on load regardless of which device/browser hits it. The
path is only written after being validated as a real directory, at connection time — there
is no separate write endpoint, and invalid paths are never persisted.
