import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Button } from '@ubgops/ui';

export type WorkspacePaneId = 'files' | 'editor' | 'terminal';

export interface WorkspaceVisibility {
  readonly files: boolean;
  readonly editor: boolean;
  readonly terminal: boolean;
}

export const FILES_MIN_WIDTH = 240;
export const RIGHT_MIN_WIDTH = 380;
export const EDITOR_MIN_HEIGHT = 200;
export const TERMINAL_MIN_HEIGHT = 160;
export const SPLIT_HANDLE_SIZE = 8;

export const HORIZONTAL_SPLIT_MIN_WIDTH =
  FILES_MIN_WIDTH + SPLIT_HANDLE_SIZE + RIGHT_MIN_WIDTH;
export const VERTICAL_SPLIT_MIN_HEIGHT =
  EDITOR_MIN_HEIGHT + SPLIT_HANDLE_SIZE + TERMINAL_MIN_HEIGHT;

export const DEFAULT_LEFT_FRACTION = 0.26;
export const DEFAULT_EDITOR_FRACTION = 0.62;

const KEYBOARD_STEP_PX = 16;

export interface EffectiveWorkspaceLayout {
  readonly effective: WorkspaceVisibility;
  readonly horizontalAutoCollapsed: boolean;
  readonly verticalAutoCollapsed: boolean;
}

function normalizeRequestedVisibility(requested: WorkspaceVisibility): WorkspaceVisibility {
  if (requested.files || requested.editor || requested.terminal) {
    return requested;
  }
  return { files: false, editor: false, terminal: true };
}

/**
 * Computes effective panel visibility from user-requested panel state, maximize
 * state, active safety modal locks, and live container dimensions without ever
 * mutating the user's requested layout preferences.
 */
export function computeEffectiveWorkspaceLayout({
  requested,
  maximizedPane,
  containerWidth,
  containerHeight,
  forceEditorVisible = false,
  forceFilesVisible = false,
}: {
  requested: WorkspaceVisibility;
  maximizedPane: WorkspacePaneId | null;
  containerWidth: number;
  containerHeight: number;
  forceEditorVisible?: boolean;
  forceFilesVisible?: boolean;
}): EffectiveWorkspaceLayout {
  const safeRequested = normalizeRequestedVisibility(requested);

  if (maximizedPane !== null) {
    const effective: WorkspaceVisibility = {
      files: maximizedPane === 'files' || forceFilesVisible,
      editor: maximizedPane === 'editor' || forceEditorVisible,
      terminal: maximizedPane === 'terminal',
    };
    return {
      effective,
      horizontalAutoCollapsed: false,
      verticalAutoCollapsed: false,
    };
  }

  const wantEditor = safeRequested.editor || forceEditorVisible;
  const wantFiles = safeRequested.files || forceFilesVisible;
  const wantTerminal = safeRequested.terminal;
  const wantRight = wantEditor || wantTerminal;

  const horizontalAutoCollapsed =
    wantFiles &&
    wantRight &&
    !forceFilesVisible &&
    containerWidth > 0 &&
    containerWidth < HORIZONTAL_SPLIT_MIN_WIDTH;

  const verticalAutoCollapsed =
    wantEditor &&
    wantTerminal &&
    containerHeight > 0 &&
    containerHeight < VERTICAL_SPLIT_MIN_HEIGHT;

  let files = wantFiles && !horizontalAutoCollapsed;
  const editor = wantEditor;
  const terminal = wantTerminal && !verticalAutoCollapsed;

  if (!files && !editor && !terminal) {
    files = true;
  }

  return {
    effective: { files, editor, terminal },
    horizontalAutoCollapsed,
    verticalAutoCollapsed,
  };
}

function blurFocusedDescendant(container: HTMLElement | null): boolean {
  if (!container) return false;
  const active = document.activeElement;
  if (active instanceof HTMLElement && container.contains(active)) {
    active.blur();
    return true;
  }
  return false;
}

export function WorkspaceSplitLayout({
  requested,
  maximizedPane,
  leftFraction,
  editorFraction,
  onLeftFractionChange,
  onEditorFractionChange,
  onLeftFractionCommit,
  onEditorFractionCommit,
  onEffectiveVisibilityChange,
  onHiddenPaneHadFocus,
  onMaximizePane,
  sidebarCollapsed = false,
  onCollapseSidebar,
  forceEditorVisible = false,
  forceFilesVisible = false,
  filesSlot,
  editorSlot,
  terminalSlot,
}: {
  requested: WorkspaceVisibility;
  maximizedPane: WorkspacePaneId | null;
  leftFraction: number;
  editorFraction: number;
  onLeftFractionChange: (fraction: number) => void;
  onEditorFractionChange: (fraction: number) => void;
  onLeftFractionCommit?: (fraction: number) => void;
  onEditorFractionCommit?: (fraction: number) => void;
  onEffectiveVisibilityChange?: (effective: WorkspaceVisibility) => void;
  onHiddenPaneHadFocus?: (pane: WorkspacePaneId) => void;
  onMaximizePane?: (pane: WorkspacePaneId) => void;
  sidebarCollapsed?: boolean;
  onCollapseSidebar?: () => void;
  forceEditorVisible?: boolean;
  forceFilesVisible?: boolean;
  filesSlot: ReactNode;
  editorSlot: ReactNode;
  terminalSlot: ReactNode;
}) {
  const splitId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const filesSlotRef = useRef<HTMLDivElement | null>(null);
  const editorSlotRef = useRef<HTMLDivElement | null>(null);
  const terminalSlotRef = useRef<HTMLDivElement | null>(null);
  const rightStackRef = useRef<HTMLDivElement | null>(null);

  const [size, setSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const sizeRef = useRef(size);

  const horizontalDragRef = useRef<{
    pointer: number;
    element: HTMLElement;
    startX: number;
    startLeft: number;
    initialFraction: number;
    moved: boolean;
    lastFraction: number;
  } | null>(null);

  const verticalDragRef = useRef<{
    pointer: number;
    element: HTMLElement;
    startY: number;
    startTop: number;
    initialFraction: number;
    moved: boolean;
    lastFraction: number;
  } | null>(null);

  const onLeftFractionChangeRef = useRef(onLeftFractionChange);
  const onEditorFractionChangeRef = useRef(onEditorFractionChange);
  const onLeftFractionCommitRef = useRef(onLeftFractionCommit);
  const onEditorFractionCommitRef = useRef(onEditorFractionCommit);
  const onHiddenPaneHadFocusRef = useRef(onHiddenPaneHadFocus);
  useLayoutEffect(() => {
    onLeftFractionChangeRef.current = onLeftFractionChange;
    onEditorFractionChangeRef.current = onEditorFractionChange;
    onLeftFractionCommitRef.current = onLeftFractionCommit;
    onEditorFractionCommitRef.current = onEditorFractionCommit;
    onHiddenPaneHadFocusRef.current = onHiddenPaneHadFocus;
  }, [
    onEditorFractionChange,
    onEditorFractionCommit,
    onHiddenPaneHadFocus,
    onLeftFractionChange,
    onLeftFractionCommit,
  ]);

  const finishHorizontalDrag = useCallback((commit: boolean) => {
    const current = horizontalDragRef.current;
    horizontalDragRef.current = null;
    if (!current) return;
    if (current.element.hasPointerCapture?.(current.pointer)) {
      current.element.releasePointerCapture(current.pointer);
    }
    if (commit && current.moved) {
      onLeftFractionCommitRef.current?.(current.lastFraction);
    } else if (!commit && current.moved) {
      onLeftFractionChangeRef.current(current.initialFraction);
    }
  }, []);

  const finishVerticalDrag = useCallback((commit: boolean) => {
    const current = verticalDragRef.current;
    verticalDragRef.current = null;
    if (!current) return;
    if (current.element.hasPointerCapture?.(current.pointer)) {
      current.element.releasePointerCapture(current.pointer);
    }
    if (commit && current.moved) {
      onEditorFractionCommitRef.current?.(current.lastFraction);
    } else if (!commit && current.moved) {
      onEditorFractionChangeRef.current(current.initialFraction);
    }
  }, []);

  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      // Ignore 0x0 measurements when an ancestor host workspace is CSS-hidden so
      // hidden workspaces never falsely auto-collapse or lose their split state.
      if (rect.width <= 0 || rect.height <= 0) return;
      const prev = sizeRef.current;
      if (prev.width === rect.width && prev.height === rect.height) return;
      const next = { width: rect.width, height: rect.height };
      sizeRef.current = next;
      setSize(next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);

  const layout = computeEffectiveWorkspaceLayout({
    requested,
    maximizedPane,
    containerWidth: size.width,
    containerHeight: size.height,
    forceEditorVisible,
    forceFilesVisible,
  });

  const { effective, horizontalAutoCollapsed, verticalAutoCollapsed } = layout;

  const lastReportedEffectiveRef = useRef<WorkspaceVisibility | null>(null);
  useEffect(() => {
    const prev = lastReportedEffectiveRef.current;
    if (
      prev &&
      prev.files === effective.files &&
      prev.editor === effective.editor &&
      prev.terminal === effective.terminal
    ) {
      return;
    }
    lastReportedEffectiveRef.current = effective;
    onEffectiveVisibilityChange?.(effective);
  }, [effective, onEffectiveVisibilityChange]);

  const showLeft = effective.files;
  const showRight = effective.editor || effective.terminal;
  const showVerticalSplitter = showLeft && showRight;
  const showHorizontalSplitter = effective.editor && effective.terminal;

  useEffect(() => () => finishHorizontalDrag(false), [showVerticalSplitter, finishHorizontalDrag]);
  useEffect(() => () => finishVerticalDrag(false), [showHorizontalSplitter, finishVerticalDrag]);

  useEffect(() => {
    if (!showLeft && blurFocusedDescendant(filesSlotRef.current)) {
      onHiddenPaneHadFocusRef.current?.('files');
    }
  }, [showLeft]);

  useEffect(() => {
    if (!effective.editor && blurFocusedDescendant(editorSlotRef.current)) {
      onHiddenPaneHadFocusRef.current?.('editor');
    }
  }, [effective.editor]);

  useEffect(() => {
    if (!effective.terminal && blurFocusedDescendant(terminalSlotRef.current)) {
      onHiddenPaneHadFocusRef.current?.('terminal');
    }
  }, [effective.terminal]);

  const availableWidth = Math.max(0, size.width - SPLIT_HANDLE_SIZE);
  const maxLeftWidth = Math.max(FILES_MIN_WIDTH, size.width - RIGHT_MIN_WIDTH - SPLIT_HANDLE_SIZE);
  const leftWidth = Math.min(
    maxLeftWidth,
    Math.max(FILES_MIN_WIDTH, availableWidth * leftFraction),
  );

  const availableHeight = Math.max(0, size.height - SPLIT_HANDLE_SIZE);
  const maxEditorHeight = Math.max(
    EDITOR_MIN_HEIGHT,
    size.height - TERMINAL_MIN_HEIGHT - SPLIT_HANDLE_SIZE,
  );
  const editorHeight = Math.min(
    maxEditorHeight,
    Math.max(EDITOR_MIN_HEIGHT, availableHeight * editorFraction),
  );

  function updateLeftWidth(nextPx: number): number | null {
    if (!showVerticalSplitter || availableWidth <= 0) return null;
    const clamped = Math.min(maxLeftWidth, Math.max(FILES_MIN_WIDTH, nextPx));
    const fraction = clamped / availableWidth;
    onLeftFractionChange(fraction);
    return fraction;
  }

  function updateEditorHeight(nextPx: number): number | null {
    if (!showHorizontalSplitter || availableHeight <= 0) return null;
    const clamped = Math.min(maxEditorHeight, Math.max(EDITOR_MIN_HEIGHT, nextPx));
    const fraction = clamped / availableHeight;
    onEditorFractionChange(fraction);
    return fraction;
  }

  const rootGridStyle = showVerticalSplitter
    ? { gridTemplateColumns: `${leftWidth}px ${SPLIT_HANDLE_SIZE}px minmax(0, 1fr)` }
    : undefined;

  const rightStackStyle = showHorizontalSplitter
    ? { gridTemplateRows: `${editorHeight}px ${SPLIT_HANDLE_SIZE}px minmax(0, 1fr)` }
    : undefined;

  return (
    <div className="workspace-split-shell">
      {(horizontalAutoCollapsed || verticalAutoCollapsed) && (
        <div className="workspace-narrow-banner" role="status" data-testid="workspace-narrow-banner">
          <span>
            {horizontalAutoCollapsed && verticalAutoCollapsed
              ? 'Files and Terminal auto-collapsed at narrow workspace dimensions to keep active editing usable.'
              : horizontalAutoCollapsed
                ? 'Files panel auto-collapsed at narrow width to keep the workspace usable.'
                : 'Terminal panel auto-collapsed at compact height to keep the editor usable.'}
          </span>
          <div className="workspace-narrow-actions">
            {horizontalAutoCollapsed && onMaximizePane && (
              <Button onClick={() => onMaximizePane('files')}>Show Files</Button>
            )}
            {horizontalAutoCollapsed && !sidebarCollapsed && onCollapseSidebar && (
              <Button variant="ghost" onClick={onCollapseSidebar}>
                Collapse sidebar
              </Button>
            )}
            {verticalAutoCollapsed && onMaximizePane && (
              <Button onClick={() => onMaximizePane('terminal')}>Show Terminal</Button>
            )}
          </div>
        </div>
      )}

      <div
        ref={rootRef}
        className={`workspace-split-grid ${showVerticalSplitter ? 'workspace-split-grid--split' : ''}`}
        style={rootGridStyle}
        data-testid="workspace-split-grid"
      >
        <div
          id={`${splitId}-files`}
          ref={filesSlotRef}
          className="workspace-slot workspace-slot--files"
          data-pane="files"
          hidden={!showLeft}
          aria-hidden={!showLeft || undefined}
          inert={!showLeft || undefined}
        >
          {filesSlot}
        </div>

        <div
          className="workspace-separator workspace-separator--vertical"
          hidden={!showVerticalSplitter}
          role="separator"
          aria-label="Resize files panel"
          aria-orientation="vertical"
          aria-controls={`${splitId}-files ${splitId}-right`}
          aria-valuemin={FILES_MIN_WIDTH}
          aria-valuemax={Math.round(maxLeftWidth)}
          aria-valuenow={Math.round(leftWidth)}
          aria-valuetext={`${Math.round(leftWidth)} pixels for files`}
          tabIndex={showVerticalSplitter ? 0 : -1}
          onKeyDown={(event) => {
            if (!showVerticalSplitter) return;
            const next =
              event.key === 'ArrowLeft'
                ? leftWidth - KEYBOARD_STEP_PX
                : event.key === 'ArrowRight'
                  ? leftWidth + KEYBOARD_STEP_PX
                  : event.key === 'Home'
                    ? FILES_MIN_WIDTH
                    : event.key === 'End'
                      ? maxLeftWidth
                      : null;
            if (next !== null) {
              event.preventDefault();
              const fraction = updateLeftWidth(next);
              if (fraction !== null) {
                onLeftFractionCommitRef.current?.(fraction);
              }
            }
          }}
          onPointerDown={(event) => {
            if (!showVerticalSplitter || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            horizontalDragRef.current = {
              pointer: event.pointerId,
              element: event.currentTarget,
              startX: event.clientX,
              startLeft: leftWidth,
              initialFraction: leftFraction,
              moved: false,
              lastFraction: leftFraction,
            };
          }}
          onPointerMove={(event) => {
            if (horizontalDragRef.current?.pointer === event.pointerId) {
              const fraction = updateLeftWidth(
                horizontalDragRef.current.startLeft +
                  event.clientX -
                  horizontalDragRef.current.startX,
              );
              if (fraction !== null) {
                horizontalDragRef.current.moved = true;
                horizontalDragRef.current.lastFraction = fraction;
              }
            }
          }}
          onPointerUp={() => finishHorizontalDrag(true)}
          onPointerCancel={() => finishHorizontalDrag(false)}
          onLostPointerCapture={() => finishHorizontalDrag(false)}
        />

        <div
          id={`${splitId}-right`}
          ref={rightStackRef}
          className={`workspace-right-stack ${showHorizontalSplitter ? 'workspace-right-stack--split' : ''}`}
          style={rightStackStyle}
          hidden={!showRight}
          aria-hidden={!showRight || undefined}
          inert={!showRight || undefined}
        >
          <div
            id={`${splitId}-editor`}
            ref={editorSlotRef}
            className="workspace-slot workspace-slot--editor"
            data-pane="editor"
            tabIndex={-1}
            hidden={!effective.editor}
            aria-hidden={!effective.editor || undefined}
            inert={!effective.editor || undefined}
          >
            {editorSlot}
          </div>

          <div
            className="workspace-separator workspace-separator--horizontal"
            hidden={!showHorizontalSplitter}
            role="separator"
            aria-label="Resize editor and terminal panels"
            aria-orientation="horizontal"
            aria-controls={`${splitId}-editor ${splitId}-terminal`}
            aria-valuemin={EDITOR_MIN_HEIGHT}
            aria-valuemax={Math.round(maxEditorHeight)}
            aria-valuenow={Math.round(editorHeight)}
            aria-valuetext={`${Math.round(editorHeight)} pixels for editor`}
            tabIndex={showHorizontalSplitter ? 0 : -1}
            onKeyDown={(event) => {
              if (!showHorizontalSplitter) return;
              const next =
                event.key === 'ArrowUp'
                  ? editorHeight - KEYBOARD_STEP_PX
                  : event.key === 'ArrowDown'
                    ? editorHeight + KEYBOARD_STEP_PX
                    : event.key === 'Home'
                      ? EDITOR_MIN_HEIGHT
                      : event.key === 'End'
                        ? maxEditorHeight
                        : null;
              if (next !== null) {
                event.preventDefault();
                const fraction = updateEditorHeight(next);
                if (fraction !== null) {
                  onEditorFractionCommitRef.current?.(fraction);
                }
              }
            }}
            onPointerDown={(event) => {
              if (!showHorizontalSplitter || event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture?.(event.pointerId);
              verticalDragRef.current = {
                pointer: event.pointerId,
                element: event.currentTarget,
                startY: event.clientY,
                startTop: editorHeight,
                initialFraction: editorFraction,
                moved: false,
                lastFraction: editorFraction,
              };
            }}
            onPointerMove={(event) => {
              if (verticalDragRef.current?.pointer === event.pointerId) {
                const fraction = updateEditorHeight(
                  verticalDragRef.current.startTop + event.clientY - verticalDragRef.current.startY,
                );
                if (fraction !== null) {
                  verticalDragRef.current.moved = true;
                  verticalDragRef.current.lastFraction = fraction;
                }
              }
            }}
            onPointerUp={() => finishVerticalDrag(true)}
            onPointerCancel={() => finishVerticalDrag(false)}
            onLostPointerCapture={() => finishVerticalDrag(false)}
          />

          <div
            id={`${splitId}-terminal`}
            ref={terminalSlotRef}
            className="workspace-slot workspace-slot--terminal"
            data-pane="terminal"
            hidden={!effective.terminal}
            aria-hidden={!effective.terminal || undefined}
            inert={!effective.terminal || undefined}
          >
            {terminalSlot}
          </div>
        </div>
      </div>
    </div>
  );
}
