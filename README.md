<p align="center">
  <b>claude-terminal</b>
</p>
<p align="center">A mobile-friendly web terminal for running Claude Code in a persistent tmux session.</p>

---

I've tried several other tools for remote access to Claude, and each fell short in some
way. I needed three things: create and reattach to Claude sessions running remotely, use
them interchangeably between mobile and desktop, and have feature parity with Claude Code
itself. Running the real CLI inside tmux got me all three so this is that, wrapped in a
lightweight terminal.

---

### Installation

Requires the following on `PATH` before installing:

- **[tmux](https://github.com/tmux/tmux)**
- **[claude](https://docs.claude.com/en/docs/claude-code)** (Claude Code CLI)
- **build-essential** (`gcc`, `make`) — needed to compile `node-pty`'s native binding

```bash
# Debian/Ubuntu build tools, if npm install fails on node-pty
sudo apt install -y build-essential

npm install
```

### Usage

```bash
npm start                          # Start server at http://localhost:3000
HOST=0.0.0.0 PORT=3000 npm start  # Bind to network on custom port
```

Open the app in a browser, enter a filesystem path, and it opens a real interactive
terminal running `claude agents` inside a tmux session rooted at that path. Sessions
persist in tmux after the browser tab closes — reopening the same path later reattaches
to the same session. One session is viewable at a time; multiple browser tabs/devices
pointed at the same path attach to that session concurrently.

Cleanup of tmux sessions is manual, via `tmux` directly (e.g. `tmux kill-session -t
<name>`) — there is no kill/end-session button in the UI.

### Architecture

Two small pieces, no frameworks or bundler:

- **`server.js`** — Express (static file serving + one JSON endpoint) sharing an HTTP
  server with a `ws` WebSocket server at `/ws`. On each connection it validates the
  requested path, derives a deterministic tmux session name from it, and spawns a real
  PTY via `node-pty` running `tmux new-session -A -s <name> -c <path> claude agents`.
- **`public/`** — `index.html` + `app.js` + `style.css`, rendered with `@xterm/xterm`
  (vendored locally, no CDN dependency). Includes a mobile-only on-screen toolbar for
  keys that are awkward to reach on a touch keyboard (Tab / Return / arrows / Esc).

See [`CLAUDE.md`](./CLAUDE.md) for full implementation details.

### Security

This app grants shell access to any path on the host it's given, with no built-in
authentication. Only bind or expose it on trusted networks (localhost/LAN/Tailscale)
unless authentication is added in front of it.

---

**Related** [Claude Code](https://docs.claude.com/en/docs/claude-code)
