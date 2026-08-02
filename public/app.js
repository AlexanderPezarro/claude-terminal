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
  //
  // Long-press-to-select-word and drag-to-extend are layered into these same
  // listeners rather than added as separate ones: these are capture-phase
  // and call stopPropagation() once a real drag is detected, which would
  // silently swallow any independent bubble-phase touchmove listener. xterm.js
  // has no native long-press/touch-selection support of its own (its CSS
  // disables native text selection everywhere, and its own touch handling is
  // scroll-only), so this is built from scratch on xterm's public
  // term.select()/hasSelection()/getSelection()/clearSelection() API — that
  // API tracks selection by buffer position, so it survives xterm's DOM
  // renderer tearing down and rebuilding row elements on redraw, unlike a
  // native browser Range would.
  const TOUCH_SCROLL_THRESHOLD_PX = 10;
  const TOUCH_SCROLL_SCALE = 1;
  const LONG_PRESS_MS = 500;

  let touchStartY = null;
  let touchScrollY = null;

  let longPressTimer = null;
  let longPressFired = false;
  let longPressRowInfo = null;
  let longPressAnchor = null;
  let longPressCurrentRange = null;

  function resetTouchScroll() {
    touchStartY = null;
    touchScrollY = null;
  }

  function clearLongPressTimer() {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }

  function resetLongPress() {
    clearLongPressTimer();
    longPressFired = false;
    longPressRowInfo = null;
    longPressAnchor = null;
    longPressCurrentRange = null;
  }

  // Maps a viewport point to a terminal cell. term.select()/buffer.getLine()
  // index rows by absolute buffer position (viewportY + visual row), not
  // visual row alone, so both are returned.
  function rowAndColFromPoint(x, y) {
    const rowsEl = term.element.querySelector('.xterm-rows');
    if (!rowsEl) return null;
    const rect = rowsEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const rowHeight = rect.height / term.rows;
    const colWidth = rect.width / term.cols;
    const visualRow = Math.min(term.rows - 1, Math.max(0, Math.floor((y - rect.top) / rowHeight)));
    const col = Math.min(term.cols - 1, Math.max(0, Math.floor((x - rect.left) / colWidth)));
    const absRow = term.buffer.active.viewportY + visualRow;
    return { rect, rowHeight, colWidth, visualRow, absRow, col };
  }

  function wordRangeAt(lineText, col) {
    if (col >= lineText.length || /\s/.test(lineText[col])) return null;
    let start = col;
    while (start > 0 && !/\s/.test(lineText[start - 1])) start--;
    let end = col + 1;
    while (end < lineText.length && !/\s/.test(lineText[end])) end++;
    return { start, end };
  }

  function startLongPress(x, y) {
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      const hit = rowAndColFromPoint(x, y);
      if (!hit) return;
      const lineText = term.buffer.active.getLine(hit.absRow)?.translateToString(false) ?? '';
      const wordRange = wordRangeAt(lineText, hit.col);
      if (!wordRange) return;
      term.select(wordRange.start, hit.absRow, wordRange.end - wordRange.start);
      longPressFired = true;
      longPressRowInfo = hit;
      longPressAnchor = wordRange;
      longPressCurrentRange = wordRange;
    }, LONG_PRESS_MS);
  }

  // Extends the selection from whichever anchor edge is farther from x
  // (which stays fixed) to x — single-line only, clamped to the row the
  // long-press started on.
  function extendSelectionTo(x) {
    const { rect, colWidth, absRow } = longPressRowInfo;
    const col = Math.min(term.cols - 1, Math.max(0, Math.floor((x - rect.left) / colWidth)));
    const anchorLeft = longPressAnchor.start;
    const anchorRight = longPressAnchor.end - 1;
    const distLeft = Math.abs(col - anchorLeft);
    const distRight = Math.abs(col - anchorRight);
    const pivot = distLeft >= distRight ? anchorLeft : anchorRight;
    const lo = Math.min(pivot, col);
    const hi = Math.max(pivot, col);
    term.select(lo, absRow, hi - lo + 1);
    longPressCurrentRange = { start: lo, end: hi + 1 };
  }

  const copyBubble = document.createElement('button');
  copyBubble.id = 'copyBubble';
  copyBubble.type = 'button';
  copyBubble.textContent = 'Copy';
  copyBubble.classList.add('hidden');
  document.body.appendChild(copyBubble);

  function hideCopyBubble() {
    copyBubble.classList.add('hidden');
  }

  function showCopyBubbleFor(rowInfo, colRange) {
    const left = rowInfo.rect.left + colRange.start * rowInfo.colWidth;
    const right = rowInfo.rect.left + colRange.end * rowInfo.colWidth;
    copyBubble.classList.remove('hidden');
    const bubbleRect = copyBubble.getBoundingClientRect();
    let bubbleLeft = (left + right) / 2 - bubbleRect.width / 2;
    bubbleLeft = Math.max(4, Math.min(bubbleLeft, window.innerWidth - bubbleRect.width - 4));
    let bubbleTop = rowInfo.rect.top - bubbleRect.height - 6;
    if (bubbleTop < 4) bubbleTop = rowInfo.rect.top + rowInfo.rowHeight + 6;
    copyBubble.style.left = `${bubbleLeft}px`;
    copyBubble.style.top = `${bubbleTop}px`;
  }

  // Bubble lives under document.body, not terminalContainer, so the
  // container's capture-phase touchend listener below never sees a tap on
  // it — no dismiss/copy race to guard against.
  copyBubble.addEventListener('touchend', (ev) => {
    ev.preventDefault();
    if (term.hasSelection()) {
      copySelection(term.getSelection());
    }
    term.clearSelection();
    hideCopyBubble();
  });

  terminalContainer.addEventListener('touchstart', (ev) => {
    resetLongPress();
    if (mode !== 'direct' || ev.touches.length !== 1) {
      resetTouchScroll();
      return;
    }
    const touch = ev.touches[0];
    touchStartY = touch.clientY;
    touchScrollY = null;
    startLongPress(touch.clientX, touch.clientY);
  }, { capture: true });

  terminalContainer.addEventListener('touchmove', (ev) => {
    if (mode !== 'direct' || ev.touches.length !== 1 || touchStartY === null) return;

    const touch = ev.touches[0];

    if (longPressFired) {
      ev.preventDefault();
      ev.stopPropagation();
      extendSelectionTo(touch.clientX);
      return;
    }

    const currentY = touch.clientY;

    if (touchScrollY === null) {
      if (Math.abs(currentY - touchStartY) < TOUCH_SCROLL_THRESHOLD_PX) return;
      clearLongPressTimer();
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

  terminalContainer.addEventListener('touchend', (ev) => {
    resetTouchScroll();
    clearLongPressTimer();
    if (longPressFired && term.hasSelection()) {
      ev.preventDefault();
      showCopyBubbleFor(longPressRowInfo, longPressCurrentRange);
    } else {
      term.clearSelection();
      hideCopyBubble();
    }
    longPressFired = false;
    longPressRowInfo = null;
    longPressAnchor = null;
    longPressCurrentRange = null;
  }, { capture: true });

  terminalContainer.addEventListener('touchcancel', () => {
    resetTouchScroll();
    resetLongPress();
  }, { capture: true });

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
