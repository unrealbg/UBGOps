import { useEffect, useRef, useState } from 'react';
import type { TerminalSession, TerminalSize } from '@ubgops/protocol';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Button, Modal } from '@ubgops/ui';
import { terminalApi, applicationError } from '../../api/client';
import { isBrowserReloadOrNavigationKey } from '../../browserNavigationGuard';
import { inspectTerminalPaste, type PasteInspection } from './pasteGuard';
import {
  parseOsc7Cwd,
  parseOsc9Cwd,
  parseOscTitleCwd,
  type TerminalCwdSignal,
} from './terminalCwd';
import { TerminalSyntaxHighlighter } from './terminalSyntaxHighlighter';
import {
  BoundedTerminalInput,
  bytesToBase64,
  MAX_QUEUED_INPUT_BYTES,
  runTerminalPollLoop,
  TERMINAL_INPUT_FAILURE_MESSAGE,
  type TerminalWriteTarget,
} from './terminalFlow';

const RESIZE_DEBOUNCE_MS = 80;
const COPIED_CHIP_DURATION_MS = 1200;

type SearchRequest = {
  text: string;
  direction: 'next' | 'previous';
  nonce: number;
};

export function TerminalPane({
  session,
  active,
  visible,
  search,
  focusRequestNonce = 0,
  autoCopySelection = true,
  rightClickPaste = true,
  syntaxHighlighting = true,
  allowedHostnames = [],
  menuRequestNonce = 0,
  clearRequestNonce = 0,
  onToggleAutoCopySelection,
  onToggleRightClickPaste,
  onToggleSyntaxHighlighting,
  onWorkingDirectoryChange,
  onSession,
  onError,
  onOpenSearch,
  onNew,
  onClose,
}: {
  session: TerminalSession;
  active: boolean;
  visible: boolean;
  search: SearchRequest | null;
  focusRequestNonce?: number;
  autoCopySelection?: boolean;
  rightClickPaste?: boolean;
  syntaxHighlighting?: boolean;
  allowedHostnames?: readonly string[];
  menuRequestNonce?: number;
  clearRequestNonce?: number;
  onToggleAutoCopySelection?: () => void;
  onToggleRightClickPaste?: () => void;
  onToggleSyntaxHighlighting?: () => void;
  onWorkingDirectoryChange?: (sessionId: string, signal: TerminalCwdSignal) => void;
  onSession: (session: TerminalSession) => void;
  onError: (message: string | null) => void;
  onOpenSearch: () => void;
  onNew: () => void;
  onClose: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const sessionRef = useRef(session);
  const autoCopyRef = useRef(autoCopySelection);
  const rightClickPasteRef = useRef(rightClickPaste);
  const syntaxHighlightingRef = useRef(syntaxHighlighting);
  const allowedHostnamesRef = useRef(allowedHostnames);
  const onWorkingDirectoryChangeRef = useRef(onWorkingDirectoryChange);
  const hasExplicitCwdRef = useRef(false);
  const cwdSeqRef = useRef(0);
  const highlighterRef = useRef<TerminalSyntaxHighlighter | null>(null);
  const pointerDragActiveRef = useRef(false);
  const pointerSelectionChangedRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);
  const inputQueue = useRef(new BoundedTerminalInput());
  const inputAbort = useRef(new AbortController());
  const inputTimer = useRef<number | null>(null);
  const flushingInput = useRef(false);
  const stopped = useRef(false);
  const lastSize = useRef<TerminalSize | null>(null);
  const resizeTimer = useRef<number | null>(null);
  const contextActionTaken = useRef(false);
  const lastHandledFocusNonceRef = useRef(0);
  const lastHandledMenuNonceRef = useRef(0);
  const lastHandledClearNonceRef = useRef(0);
  const endedLineWrittenRef = useRef(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; canCopy: boolean } | null>(null);
  const [pendingPaste, setPendingPaste] = useState<PasteInspection | null>(null);
  const [copiedChipVisible, setCopiedChipVisible] = useState(false);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    autoCopyRef.current = autoCopySelection;
  }, [autoCopySelection]);

  useEffect(() => {
    rightClickPasteRef.current = rightClickPaste;
  }, [rightClickPaste]);

  useEffect(() => {
    syntaxHighlightingRef.current = syntaxHighlighting;
  }, [syntaxHighlighting]);

  useEffect(() => {
    allowedHostnamesRef.current = allowedHostnames;
  }, [allowedHostnames]);

  useEffect(() => {
    onWorkingDirectoryChangeRef.current = onWorkingDirectoryChange;
  }, [onWorkingDirectoryChange]);

  async function flushInput() {
    if (flushingInput.current || stopped.current) return;
    flushingInput.current = true;
    try {
      await inputQueue.current.flush(
        (next) => terminalApi.write(sessionRef.current, bytesToBase64(next)),
        inputAbort.current.signal,
      );
    } catch (error) {
      if (!inputAbort.current.signal.aborted) {
        const reason = applicationError(error);
        onError(`${TERMINAL_INPUT_FAILURE_MESSAGE} ${reason.message}`);
      }
    } finally {
      flushingInput.current = false;
    }
  }

  function queueInput(bytes: Uint8Array) {
    if (sessionRef.current.state !== 'open' || stopped.current) return;
    if (!inputQueue.current.enqueue(bytes)) {
      if (inputQueue.current.failed) {
        onError(TERMINAL_INPUT_FAILURE_MESSAGE);
        return;
      }
      onError(
        `Terminal input was rejected because the ${MAX_QUEUED_INPUT_BYTES / 1024} KiB send queue is full.`,
      );
      return;
    }
    if (inputTimer.current !== null) return;
    inputTimer.current = window.setTimeout(() => {
      inputTimer.current = null;
      void flushInput();
    }, 8);
  }

  function showCopiedChip() {
    setCopiedChipVisible(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedChipVisible(false);
    }, COPIED_CHIP_DURATION_MS);
  }

  async function copySelection(showFeedback = false) {
    const terminal = terminalRef.current;
    if (!terminal?.hasSelection()) return;
    const text = terminal.getSelection();
    if (!text) return;
    await writeText(text);
    if (showFeedback && !stopped.current) {
      showCopiedChip();
    }
  }

  async function requestPasteClipboard() {
    const terminal = terminalRef.current;
    if (!terminal || sessionRef.current.state !== 'open') return;
    const text = await readText();
    if (!text || stopped.current || sessionRef.current.state !== 'open') return;
    const bracketedPasteMode = Boolean(terminal.modes?.bracketedPasteMode);
    const inspection = inspectTerminalPaste(text, bracketedPasteMode);
    if (!inspection.requiresConfirmation) {
      terminal.paste(inspection.sanitizedText);
      return;
    }
    setPendingPaste(inspection);
  }

  function confirmPendingPaste() {
    const next = pendingPaste;
    setPendingPaste(null);
    const terminal = terminalRef.current;
    if (next && terminal && sessionRef.current.state === 'open') {
      terminal.paste(next.sanitizedText);
    }
    terminal?.focus();
  }

  function cancelPendingPaste() {
    setPendingPaste(null);
    terminalRef.current?.focus();
  }

  function runContextAction(action: () => void, focusTerminal = true) {
    if (contextActionTaken.current) return;
    contextActionTaken.current = true;
    setContextMenu(null);
    action();
    if (focusTerminal) terminalRef.current?.focus();
  }

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    stopped.current = false;
    hasExplicitCwdRef.current = false;
    endedLineWrittenRef.current = false;
    highlighterRef.current = new TerminalSyntaxHighlighter();
    inputQueue.current = new BoundedTerminalInput();
    inputAbort.current = new AbortController();
    const terminal = new Terminal({
      cols: session.size.columns,
      rows: session.size.rows,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: "'DejaVu Sans Mono', 'Consolas', 'Liberation Mono', monospace",
      fontSize: 14,
      lineHeight: 1.18,
      letterSpacing: 0,
      minimumContrastRatio: 4.5,
      screenReaderMode: true,
      scrollback: 10_000,
      theme: {
        background: '#060c17',
        foreground: '#eef4fb',
        cursor: '#22d3ee',
        cursorAccent: '#060c17',
        selectionBackground: 'rgba(34, 211, 238, 0.28)',
        black: '#0c1626',
        red: '#f87171',
        green: '#35d994',
        yellow: '#fbbf24',
        blue: '#38bdf8',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#eef4fb',
        brightBlack: '#7c93ad',
        brightRed: '#fca5a5',
        brightGreen: '#6ee7b7',
        brightYellow: '#fde68a',
        brightBlue: '#7dd3fc',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#f8fafc',
      },
    });
    const fit = new FitAddon();
    const searchAddon = new SearchAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(searchAddon);
    terminal.open(element);
    terminalRef.current = terminal;
    fitRef.current = fit;
    searchRef.current = searchAddon;

    const emitCwd = (path: string, source: TerminalCwdSignal['source'], tildeRelative: boolean) => {
      cwdSeqRef.current += 1;
      onWorkingDirectoryChangeRef.current?.(sessionRef.current.id, {
        path,
        source,
        tildeRelative,
        seq: cwdSeqRef.current,
      });
    };
    const oscDisposables: Array<{ dispose(): void }> = [];
    if (typeof terminal.parser?.registerOscHandler === 'function') {
      oscDisposables.push(
        terminal.parser.registerOscHandler(7, (data) => {
          const parsed = parseOsc7Cwd(data, allowedHostnamesRef.current);
          if (parsed) {
            hasExplicitCwdRef.current = true;
            emitCwd(parsed, 'osc7', false);
          }
          return true;
        }),
        terminal.parser.registerOscHandler(9, (data) => {
          const result = parseOsc9Cwd(data);
          if (result.handled && result.path) {
            hasExplicitCwdRef.current = true;
            emitCwd(result.path, 'osc9', false);
          }
          return result.handled;
        }),
        terminal.parser.registerOscHandler(0, (data) => {
          if (!hasExplicitCwdRef.current && terminal.buffer?.active?.type !== 'alternate') {
            const parsed = parseOscTitleCwd(data, allowedHostnamesRef.current);
            if (parsed) {
              emitCwd(parsed.path, 'title', parsed.tildeRelative);
            }
          }
          return false;
        }),
        terminal.parser.registerOscHandler(2, (data) => {
          if (!hasExplicitCwdRef.current && terminal.buffer?.active?.type !== 'alternate') {
            const parsed = parseOscTitleCwd(data, allowedHostnamesRef.current);
            if (parsed) {
              emitCwd(parsed.path, 'title', parsed.tildeRelative);
            }
          }
          return false;
        }),
      );
    }

    let fontCancelled = false;
    if (typeof document !== 'undefined' && typeof document.fonts?.load === 'function') {
      void document.fonts.load('14px "DejaVu Sans Mono"').then(() => {
        if (fontCancelled || stopped.current) return;
        if (element.isConnected && element.clientWidth >= 20 && element.clientHeight >= 20) {
          fit.fit();
          terminal.refresh(0, Math.max(0, terminal.rows - 1));
        }
      }).catch(() => undefined);
    }

    const dataDisposable = terminal.onData((data) => queueInput(new TextEncoder().encode(data)));
    const binaryDisposable = terminal.onBinary((data) =>
      queueInput(Uint8Array.from(data, (character) => character.charCodeAt(0) & 0xff)),
    );
    const selectionDisposable =
      typeof terminal.onSelectionChange === 'function'
        ? terminal.onSelectionChange(() => {
            if (pointerDragActiveRef.current) {
              pointerSelectionChangedRef.current = true;
            }
          })
        : { dispose() {} };
    const pointerDownHandler = (event: PointerEvent) => {
      if (event.button === 0) {
        pointerDragActiveRef.current = true;
        pointerSelectionChangedRef.current = false;
      }
    };
    const pointerUpHandler = () => {
      if (!pointerDragActiveRef.current) return;
      const selectionChanged = pointerSelectionChangedRef.current;
      pointerDragActiveRef.current = false;
      pointerSelectionChangedRef.current = false;
      if (selectionChanged && autoCopyRef.current && terminal.hasSelection()) {
        void copySelection(true).catch(() => onError('The selected text could not be copied.'));
      }
    };
    element.addEventListener('pointerdown', pointerDownHandler);
    window.addEventListener('pointerup', pointerUpHandler);
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type === 'keydown' && isBrowserReloadOrNavigationKey(event)) {
        event.preventDefault();
        return true;
      }
      if (
        event.type !== 'keydown' ||
        !event.ctrlKey ||
        !event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.getModifierState('AltGraph')
      ) return true;
      let code = event.code;
      if (!code || code === 'Unidentified') {
        code = /^[a-z]$/i.test(event.key) ? `Key${event.key.toUpperCase()}` : '';
      }
      if (code === 'KeyC') {
        event.preventDefault();
        void copySelection(true).catch(() => onError('The selected text could not be copied.'));
        return false;
      }
      if (code === 'KeyV') {
        event.preventDefault();
        void requestPasteClipboard().catch(() => onError('Clipboard text could not be pasted.'));
        return false;
      }
      if (code === 'KeyF') {
        event.preventDefault();
        onOpenSearch();
        return false;
      }
      if (code === 'KeyK') {
        event.preventDefault();
        terminal.clear();
        return false;
      }
      if (code === 'KeyT') {
        event.preventDefault();
        onNew();
        return false;
      }
      if (code === 'KeyW') {
        event.preventDefault();
        onClose();
        return false;
      }
      return true;
    });

    const contextHandler = (event: MouseEvent) => {
      event.preventDefault();
      if (rightClickPasteRef.current && !event.shiftKey && !event.ctrlKey) {
        if (sessionRef.current.state === 'open') {
          void requestPasteClipboard().catch(() => onError('Clipboard text could not be pasted.'));
        }
        terminal.focus();
        return;
      }
      const bounds = element.getBoundingClientRect();
      contextActionTaken.current = false;
      setContextMenu({
        x: Math.min(Math.max(8, event.clientX - bounds.left), Math.max(8, bounds.width - 210)),
        y: Math.min(Math.max(8, event.clientY - bounds.top), Math.max(8, bounds.height - 285)),
        canCopy: terminal.hasSelection(),
      });
    };
    element.addEventListener('contextmenu', contextHandler);

    return () => {
      fontCancelled = true;
      stopped.current = true;
      inputAbort.current.abort();
      inputQueue.current.stop();
      if (inputTimer.current !== null) window.clearTimeout(inputTimer.current);
      if (resizeTimer.current !== null) window.clearTimeout(resizeTimer.current);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      element.removeEventListener('pointerdown', pointerDownHandler);
      window.removeEventListener('pointerup', pointerUpHandler);
      element.removeEventListener('contextmenu', contextHandler);
      for (const disposable of oscDisposables) {
        disposable.dispose();
      }
      selectionDisposable.dispose();
      dataDisposable.dispose();
      binaryDisposable.dispose();
      searchAddon.dispose();
      fit.dispose();
      terminal.dispose();
      highlighterRef.current = null;
      terminalRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
    // A terminal emulator belongs to exactly one backend terminal ID.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  useEffect(() => {
    const cancellation = new AbortController();
    const terminal = terminalRef.current;
    if (!terminal) return;
    const writeTarget: TerminalWriteTarget = {
      write(data, callback) {
        const highlighter = highlighterRef.current;
        const transformed = highlighter
          ? highlighter.process(data, {
              enabled: syntaxHighlightingRef.current,
              terminalInAlternateBuffer: terminal.buffer?.active?.type === 'alternate',
            })
          : data;
        terminal.write(transformed, callback);
      },
    };
    void runTerminalPollLoop({
      getSession: () => sessionRef.current,
      poll: terminalApi.poll,
      terminal: writeTarget,
      onSession,
      onError: (reason) => onError(reason === null ? null : applicationError(reason).message),
      signal: cancellation.signal,
    });
    return () => {
      cancellation.abort();
    };
  }, [onError, onSession, session.id]);

  useEffect(() => {
    if (focusRequestNonce <= 0 || focusRequestNonce === lastHandledFocusNonceRef.current) {
      return;
    }
    lastHandledFocusNonceRef.current = focusRequestNonce;
    if (stopped.current || !active || !visible) {
      return;
    }
    terminalRef.current?.focus();
  }, [active, focusRequestNonce, visible]);

  useEffect(() => {
    if (!visible || !active) return;
    const element = containerRef.current;
    const terminal = terminalRef.current;
    const fit = fitRef.current;
    if (!element || !terminal || !fit) return;
    const resize = () => {
      if (!element.isConnected || element.clientWidth < 20 || element.clientHeight < 20) return;
      fit.fit();
      if (terminal.cols <= 0 || terminal.rows <= 0) return;
      if (sessionRef.current.state !== 'open') return;
      const size: TerminalSize = {
        columns: terminal.cols,
        rows: terminal.rows,
        pixelWidth: Math.round(element.clientWidth * window.devicePixelRatio),
        pixelHeight: Math.round(element.clientHeight * window.devicePixelRatio),
      };
      if (
        lastSize.current?.columns === size.columns &&
        lastSize.current?.rows === size.rows &&
        lastSize.current?.pixelWidth === size.pixelWidth &&
        lastSize.current?.pixelHeight === size.pixelHeight
      )
        return;
      lastSize.current = size;
      if (resizeTimer.current !== null) window.clearTimeout(resizeTimer.current);
      resizeTimer.current = window.setTimeout(() => {
        resizeTimer.current = null;
        void terminalApi.resize(sessionRef.current, size).catch((error) =>
          onError(applicationError(error).message),
        );
      }, RESIZE_DEBOUNCE_MS);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    const frame = window.requestAnimationFrame(resize);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      if (resizeTimer.current !== null) {
        window.clearTimeout(resizeTimer.current);
        resizeTimer.current = null;
        // A hidden transition may cancel a size that was never sent.
        lastSize.current = null;
      }
    };
  }, [active, onError, session.id, visible]);

  useEffect(() => {
    if (!active || !searchRef.current) return;
    if (!search?.text) {
      searchRef.current.clearDecorations();
      return;
    }
    const options = { caseSensitive: false, incremental: false };
    if (search.direction === 'previous') searchRef.current.findPrevious(search.text, options);
    else searchRef.current.findNext(search.text, options);
  }, [active, search]);

  useEffect(() => {
    if (menuRequestNonce <= 0 || menuRequestNonce === lastHandledMenuNonceRef.current) {
      return;
    }
    lastHandledMenuNonceRef.current = menuRequestNonce;
    if (!active || !visible) return;
    const element = containerRef.current;
    const terminal = terminalRef.current;
    if (!element || !terminal) return;
    contextActionTaken.current = false;
    setContextMenu({
      x: Math.max(8, element.clientWidth - 208),
      y: 8,
      canCopy: terminal.hasSelection(),
    });
  }, [active, menuRequestNonce, visible]);

  useEffect(() => {
    if (clearRequestNonce <= 0 || clearRequestNonce === lastHandledClearNonceRef.current) {
      return;
    }
    lastHandledClearNonceRef.current = clearRequestNonce;
    if (stopped.current || sessionRef.current.state !== 'open') return;
    terminalRef.current?.clear();
  }, [clearRequestNonce]);

  useEffect(() => {
    if (!active || !visible) return;
    return () => setContextMenu(null);
  }, [active, visible]);

  useEffect(() => {
    if (!contextMenu) return;
    if (!active || !visible) return;
    const close = () => setContextMenu(null);
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setContextMenu(null);
      terminalRef.current?.focus();
    };
    window.addEventListener('pointerdown', close, { once: true });
    window.addEventListener('keydown', closeOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [active, contextMenu, visible]);

  const ended = ['closed', 'failed', 'disconnected'].includes(session.state);

  useEffect(() => {
    if (!ended || endedLineWrittenRef.current) return;
    const terminal = terminalRef.current;
    if (!terminal) return;
    endedLineWrittenRef.current = true;
    if (terminal.options) {
      terminal.options.cursorBlink = false;
    }
    terminal.writeln?.('\r\n\x1b[2;33m[Session ended — read-only]\x1b[0m');
  }, [ended, session.id]);

  return (
    <div
      className={`terminal-pane${ended ? ' terminal-pane--ended' : ''}`}
      hidden={!active}
      aria-label={`${session.label} terminal`}
    >
      <div
        ref={containerRef}
        className={`terminal-canvas${ended ? ' terminal-canvas--ended' : ''}`}
        data-terminal-id={session.id}
        onPointerDown={(event) => {
          if (event.button === 0) {
            terminalRef.current?.focus();
          }
        }}
      />
      {ended && (
        <div className="terminal-ended" role="status">
          <strong>{session.state === 'failed' ? 'Terminal failed' : 'Connection lost'}</strong>
          <span>{session.error?.message ?? 'This terminal session has ended.'}</span>
          <span className="terminal-ended-note">
            Output remains read-only. New commands cannot be run in this tab.
          </span>
          <button type="button" onClick={onNew}>Open new terminal</button>
        </div>
      )}
      {copiedChipVisible && active && visible && (
        <span className="terminal-copied-chip" role="status" aria-live="polite">
          Copied
        </span>
      )}
      {contextMenu && active && visible && (
        <div
          className="terminal-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            role="menuitem"
            disabled={!contextMenu.canCopy}
            onClick={() => runContextAction(() => {
              void copySelection(true).catch(() => onError('The selected text could not be copied.'));
            })}
          >
            Copy
          </button>
          <button
            role="menuitem"
            disabled={session.state !== 'open'}
            onClick={() => runContextAction(() => {
              void requestPasteClipboard().catch(() => onError('Clipboard text could not be pasted.'));
            })}
          >
            Paste
          </button>
          <button role="menuitem" onClick={() => runContextAction(() => terminalRef.current?.selectAll())}>
            Select all
          </button>
          <button
            role="menuitem"
            disabled={session.state !== 'open'}
            onClick={() => runContextAction(() => terminalRef.current?.clear())}
          >
            Clear
          </button>
          <button role="menuitem" onClick={() => runContextAction(onOpenSearch, false)}>
            Search
          </button>
          {(onToggleAutoCopySelection || onToggleRightClickPaste || onToggleSyntaxHighlighting) && (
            <div className="terminal-context-divider" role="separator" />
          )}
          {onToggleAutoCopySelection && (
            <button
              role="menuitemcheckbox"
              aria-checked={autoCopySelection}
              onClick={() => runContextAction(onToggleAutoCopySelection)}
            >
              <span>{autoCopySelection ? '✓ ' : ''}Auto-copy selection</span>
            </button>
          )}
          {onToggleRightClickPaste && (
            <button
              role="menuitemcheckbox"
              aria-checked={rightClickPaste}
              onClick={() => runContextAction(onToggleRightClickPaste)}
            >
              <span>{rightClickPaste ? '✓ ' : ''}Right-click pastes</span>
            </button>
          )}
          {onToggleSyntaxHighlighting && (
            <button
              role="menuitemcheckbox"
              aria-checked={syntaxHighlighting}
              onClick={() => runContextAction(onToggleSyntaxHighlighting)}
            >
              <span>{syntaxHighlighting ? '✓ ' : ''}Syntax highlighting</span>
            </button>
          )}
        </div>
      )}
      {pendingPaste && active && visible && (
        <Modal title="Confirm multi-line paste" onClose={cancelPendingPaste}>
          <p className="dialog-description">
            Clipboard contains {pendingPaste.lineCount} {pendingPaste.lineCount === 1 ? 'line' : 'lines'} ({pendingPaste.byteLength} bytes).
            {pendingPaste.exceedsByteLimit ? ' This exceeds the 4 KiB direct paste limit.' : ''}
          </p>
          {pendingPaste.hasNewlines && !pendingPaste.bracketedPasteMode && (
            <p className="terminal-paste-warning" role="alert">
              Remote shell bracketed paste mode is inactive. Newlines may execute commands immediately.
            </p>
          )}
          {pendingPaste.hasBracketedPasteEscape && (
            <p className="terminal-paste-warning" role="alert">
              Bracketed-paste escape sequences were detected and will be stripped before pasting.
            </p>
          )}
          <pre className="terminal-paste-preview mono" aria-label="Paste preview">
            {pendingPaste.previewLines.join('\n')}
            {pendingPaste.truncatedLines > 0 ? `\n… (${pendingPaste.truncatedLines} more lines)` : ''}
          </pre>
          <div className="modal-actions">
            <Button onClick={cancelPendingPaste}>Cancel</Button>
            <Button variant="primary" onClick={confirmPendingPaste}>Paste</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
