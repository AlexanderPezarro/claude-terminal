const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const url = require('url');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || 'localhost';
const STATE_FILE = path.join(__dirname, '.state.json');
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/last-path', (req, res) => {
  try {
    const { lastPath } = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    res.json({ path: lastPath || null });
  } catch {
    res.json({ path: null });
  }
});

function saveLastPath(resolvedPath) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ lastPath: resolvedPath }));
  } catch {
    // best-effort persistence only
  }
}

// Deterministic tmux session name derived from the resolved path. Hashing
// the untruncated path (not the truncated slug) keeps collisions impossible
// even when two different long paths would otherwise truncate identically.
function deriveSessionName(targetPath) {
  const resolved = path.resolve(targetPath);
  const hash = crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 8);
  const slug = resolved
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/[.:]/g, '-') // avoid tmux's pane/session target separators
    .replace(/-+/g, '-')
    .slice(0, 40);
  return `ct-${slug}-${hash}`;
}

function spawnClaudePty(sessionName, resolvedPath, cols, rows) {
  return pty.spawn('tmux', [
    'new-session', '-A', '-D',
    '-s', sessionName,
    '-c', resolvedPath,
    'claude', 'agents',
    ';', 'set-option', '-t', sessionName, 'status', 'off',
  ], {
    name: 'xterm-256color',
    cols: cols || DEFAULT_COLS,
    rows: rows || DEFAULT_ROWS,
    cwd: resolvedPath,
    env: process.env,
  });
}

const HEARTBEAT_INTERVAL_MS = 30000;

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// Idle WebSocket connections carry no traffic (PTY only pushes on output,
// client only sends on keystrokes/resize), so NATs/mobile OSes silently
// drop them. Pinging periodically keeps the connection alive and lets us
// terminate ones that stopped responding.
const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => clearInterval(heartbeatTimer));

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const { query } = url.parse(req.url, true);
  const targetPath = query.path;
  if (!targetPath) {
    ws.close(4001, 'No path provided');
    return;
  }

  const resolved = path.resolve(String(targetPath));
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    ws.close(4004, 'Path does not exist');
    return;
  }
  if (!stat.isDirectory()) {
    ws.close(4004, 'Path is not a directory');
    return;
  }

  const cols = parseInt(query.cols, 10) || DEFAULT_COLS;
  const rows = parseInt(query.rows, 10) || DEFAULT_ROWS;
  const sessionName = deriveSessionName(resolved);

  saveLastPath(resolved);

  const ptyProcess = spawnClaudePty(sessionName, resolved, cols, rows);

  let finished = false; // guards against double-teardown races between onExit and ws close

  ptyProcess.onData((data) => {
    if (ws.readyState === ws.OPEN) ws.send(data);
  });

  ptyProcess.onExit(({ exitCode, signal }) => {
    if (finished) return;
    finished = true;
    if (ws.readyState === ws.OPEN) {
      if (exitCode === 0 && !signal) {
        // Clean exit with no error: tmux detached this client because
        // another connection took over the same session via -D.
        ws.close(4000, 'Detached — reconnected elsewhere');
      } else {
        // Nonzero exit or signal: tmux/claude actually failed or crashed.
        ws.close(4005, 'Session process exited unexpectedly');
      }
    }
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t === 'i' && typeof msg.d === 'string') {
      ptyProcess.write(msg.d);
    } else if (msg.t === 'r' && Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) {
      ptyProcess.resize(Math.max(1, msg.cols), Math.max(1, msg.rows));
    }
  });

  ws.on('close', () => {
    if (finished) return;
    finished = true;
    try {
      ptyProcess.kill();
    } catch {
      // process may have already exited
    }
  });
});

server.listen(PORT, HOST === 'localhost' ? '127.0.0.1' : HOST, () => {
  console.log(`claude-terminal listening on http://${HOST}:${PORT}`);
});
