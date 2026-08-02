(function () {
  const pathInput = document.getElementById('pathInput');
  const connectBtn = document.getElementById('connectBtn');
  const banner = document.getElementById('banner');
  const terminalContainer = document.getElementById('terminalContainer');

  const TOOLBAR_KEYS = {
    btnTab: '\t',
    btnEnter: '\r',
    btnUp: '\x1b[A',
    btnDown: '\x1b[B',
    btnLeft: '\x1b[D',
    btnRight: '\x1b[C',
    btnEsc: '\x1b',
    btnCtrlC: '\x03',
  };

  const term = new Terminal({
    cursorBlink: true,
    fontSize: 14,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    theme: {
      background: '#1e1e1e',
      foreground: '#d4d4d4',
    },
  });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(terminalContainer);
  fitAddon.fit();

  let socket = null;

  function sendInput(data) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 'i', d: data }));
    }
  }

  term.onData(sendInput);

  Object.entries(TOOLBAR_KEYS).forEach(([id, seq]) => {
    const btn = document.getElementById(id);
    btn.addEventListener('click', () => {
      sendInput(seq);
      term.focus();
    });
  });

  function showBanner(kind, message, showReconnect) {
    banner.className = kind;
    banner.innerHTML = '';
    const text = document.createElement('span');
    text.textContent = message;
    banner.appendChild(text);
    if (showReconnect) {
      const btn = document.createElement('button');
      btn.textContent = 'Reconnect';
      btn.addEventListener('click', () => connect(pathInput.value.trim()));
      banner.appendChild(btn);
    }
  }

  function hideBanner() {
    banner.className = 'hidden';
    banner.innerHTML = '';
  }

  function showPathError(message) {
    pathInput.classList.add('error');
    showBanner('red', message, false);
  }

  function clearPathError() {
    pathInput.classList.remove('error');
  }

  function wsUrl(targetPath, cols, rows) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({ path: targetPath, cols: String(cols), rows: String(rows) });
    return `${proto}//${location.host}/ws?${params.toString()}`;
  }

  function connect(targetPath) {
    if (!targetPath) return;

    if (socket) {
      socket.onclose = null;
      socket.close();
      socket = null;
    }

    hideBanner();
    clearPathError();
    fitAddon.fit();

    socket = new WebSocket(wsUrl(targetPath, term.cols, term.rows));

    socket.onmessage = (ev) => {
      term.write(ev.data);
    };

    socket.onclose = (ev) => {
      switch (ev.code) {
        case 4000:
          showBanner('amber', 'Detached — reconnected elsewhere', true);
          break;
        case 4001:
        case 4004:
          showPathError(ev.reason || 'Path not found or not a directory');
          break;
        case 4005:
          showBanner('red', 'Session failed to start', true);
          break;
        default:
          showBanner('gray', 'Disconnected', true);
      }
    };

    socket.onopen = () => {
      term.focus();
    };
  }

  connectBtn.addEventListener('click', () => {
    const targetPath = pathInput.value.trim();
    connect(targetPath);
  });

  pathInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') connectBtn.click();
  });

  let resizeTimer = null;
  function scheduleResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      fitAddon.fit();
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ t: 'r', cols: term.cols, rows: term.rows }));
      }
    }, 150);
  }
  window.addEventListener('resize', scheduleResize);
  window.addEventListener('orientationchange', () => setTimeout(scheduleResize, 300));

  // Auto-connect to the last-used path, if any, on load.
  fetch('/api/last-path')
    .then((res) => res.json())
    .then(({ path }) => {
      if (path) {
        pathInput.value = path;
        connect(path);
      }
    })
    .catch(() => {});
})();
