(function () {
  const pathInput = document.getElementById('pathInput');
  const connectBtn = document.getElementById('connectBtn');
  const banner = document.getElementById('banner');
  const terminalContainer = document.getElementById('terminalContainer');
  const submitInput = document.getElementById('submitInput');
  const btnMode = document.getElementById('btnMode');

  const TOOLBAR_KEYS = {
    btnTab: '\t',
    btnEnter: '\r',
    btnUp: '\x1b[A',
    btnDown: '\x1b[B',
    btnLeft: '\x1b[D',
    btnRight: '\x1b[C',
    btnEsc: '\x1b',
    btnClose: '\x18\x18',
  };

  const MODE_KEY = 'ct-input-mode';
  let mode = localStorage.getItem(MODE_KEY) === 'submit' ? 'submit' : 'direct';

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
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  const MAX_RECONNECT_DELAY_MS = 15000;

  function scheduleReconnect(targetPath) {
    clearTimeout(reconnectTimer);
    const delay = Math.min(1000 * 2 ** reconnectAttempt, MAX_RECONNECT_DELAY_MS);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => connect(targetPath), delay);
  }

  function sendInput(data) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 'i', d: data }));
    }
  }

  term.onData(sendInput);

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch {
      // ignore — nothing more we can do without Clipboard API
    }
    document.body.removeChild(ta);
  }

  function copySelection(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
  }

  // Ctrl+C copies the selection instead of sending SIGINT, matching most
  // terminal emulators; with no selection it falls through to the PTY as usual.
  term.attachCustomKeyEventHandler((ev) => {
    if (
      ev.type === 'keydown' &&
      ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey &&
      ev.key === 'c' &&
      term.hasSelection()
    ) {
      copySelection(term.getSelection());
      return false;
    }
    return true;
  });

  function focusActive() {
    (mode === 'submit' ? submitInput : term).focus();
  }

  function setMode(newMode) {
    mode = newMode;
    localStorage.setItem(MODE_KEY, mode);
    btnMode.textContent = mode === 'submit' ? 'Buffered' : 'Direct';
    btnMode.classList.toggle('active', mode === 'submit');
    submitInput.classList.toggle('hidden', mode !== 'submit');
    term.options.disableStdin = mode === 'submit';
  }

  btnMode.addEventListener('click', () => {
    setMode(mode === 'direct' ? 'submit' : 'direct');
  });

  terminalContainer.addEventListener('mousedown', (ev) => {
    if (mode === 'submit') {
      ev.preventDefault();
      submitInput.focus();
    }
  });
  terminalContainer.addEventListener('touchstart', (ev) => {
    if (mode === 'submit') {
      ev.preventDefault();
      submitInput.focus();
    }
  });

  // Touch drag -> synthetic wheel event, so mobile scrolling reveals earlier
  // conversation output. xterm's own wheel listener already does the right
  // thing regardless of buffer state: it either scrolls xterm's local
  // scrollback, or (under tmux/claude, which use the alt-screen buffer)
  // converts the delta into arrow-key escape sequences forwarded to the PTY,
  // which tmux/claude interpret as their own scroll-up/down. xterm's touch
  // handlers have no equivalent forwarding path, which is why touch
  // scrolling otherwise does nothing. Rather than reimplement xterm's
  // internal branching, translate a vertical touch drag into a synthetic
  // WheelEvent and dispatch it at xterm's own element, reusing that
  // listener verbatim.
  //
  // Only active in 'direct' mode — in 'submit' mode, the touchstart listener
  // above already claims every touch to focus submitInput, which typically
  // raises the on-screen keyboard; layering scroll-drag on top of that would
  // be confusing. Revisit if buffered-mode scrolling is wanted later.
  const TOUCH_SCROLL_THRESHOLD_PX = 10;
  const TOUCH_SCROLL_SCALE = 1;

  let touchStartY = null;
  let touchScrollY = null;

  function resetTouchScroll() {
    touchStartY = null;
    touchScrollY = null;
  }

  terminalContainer.addEventListener('touchstart', (ev) => {
    if (mode !== 'direct' || ev.touches.length !== 1) {
      resetTouchScroll();
      return;
    }
    touchStartY = ev.touches[0].clientY;
    touchScrollY = null;
  }, { capture: true });

  terminalContainer.addEventListener('touchmove', (ev) => {
    if (mode !== 'direct' || ev.touches.length !== 1 || touchStartY === null) return;

    const currentY = ev.touches[0].clientY;

    if (touchScrollY === null) {
      if (Math.abs(currentY - touchStartY) < TOUCH_SCROLL_THRESHOLD_PX) return;
      touchScrollY = touchStartY;
    }

    ev.preventDefault();
    ev.stopPropagation();

    const deltaY = (touchScrollY - currentY) * TOUCH_SCROLL_SCALE;
    touchScrollY = currentY;

    term.element.dispatchEvent(new WheelEvent('wheel', {
      deltaY,
      deltaMode: 0,
      bubbles: true,
      cancelable: true,
    }));
  }, { capture: true, passive: false });

  terminalContainer.addEventListener('touchend', resetTouchScroll, { capture: true });
  terminalContainer.addEventListener('touchcancel', resetTouchScroll, { capture: true });

  submitInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      sendInput(submitInput.value + '\r');
      submitInput.value = '';
    }
  });

  setMode(mode);

  Object.entries(TOOLBAR_KEYS).forEach(([id, seq]) => {
    const btn = document.getElementById(id);
    btn.addEventListener('click', () => {
      sendInput(seq);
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

    clearTimeout(reconnectTimer);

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
        case 4001:
        case 4004:
          showPathError(ev.reason || 'Path not found or not a directory');
          break;
        case 4005:
          showBanner('red', 'Session failed to start', true);
          break;
        default:
          showBanner('gray', 'Disconnected — reconnecting…', false);
          scheduleReconnect(targetPath);
      }
    };

    socket.onopen = () => {
      reconnectAttempt = 0;
      focusActive();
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
