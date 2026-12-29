import { Suspense, lazy, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { Button, Modal, Notice, Spinner } from '@ubgops/ui';
import { Icon } from '../../components/Icon';
import { exportRetainedViewState } from './monacoViewStateCache';
import {
  createInitialDiffSnapshot,
  describeEncodingSemantics,
  formatDiffStatsSummary,
  type DiffComputationSnapshot,
  type DiffLayoutMode,
} from './diffMetrics';
import type { MonacoDiffHandle } from './MonacoDiffSurface';
import type { MonacoViewerHandle } from './MonacoViewerSurface';
import { ConflictRecoveryView } from './ConflictRecoveryView';
import { SUPPORTED_LANGUAGES } from './languageDetection';
import {
  MAX_HISTORY_VERSIONS_PER_DOCUMENT,
  MAX_READONLY_DOCUMENTS,
  type ApplyConflictRecoveryInput,
  type ApplyConflictRecoveryResult,
  type ConflictRecoveryDraftPatch,
  type ConflictRecoveryState,
  type ConflictResolutionDraft,
  type PendingReadOnlyOpen,
  type ReadOnlyDocumentTab,
  type RestoreHistoryResult,
  type RestoreHistoryVersionOptions,
  type SessionHistoryBudgetStats,
  type SessionHistoryVersion,
  type StartConflictRecoveryOptions,
  peekRegisteredModelGeneration,
  useOptionalReadOnlyEditor,
} from './ReadOnlyEditorRegistry';
import { calculateEncodedBytes } from './textCodec';

const LazyMonacoViewerSurface = lazy(() => import('./MonacoViewerSurface'));
const LazyMonacoDiffSurface = lazy(() => import('./MonacoDiffSurface'));
const LazyMonacoHistoryPreviewSurface = lazy(() => import('./MonacoHistoryPreviewSurface'));

function formatHistoryBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatProvenanceLabel(provenance: SessionHistoryVersion['provenance']): string {
  switch (provenance) {
    case 'confirmedRemote':
      return 'Confirmed remote';
    case 'localDraft':
      return 'Local draft';
    case 'uncertainOutcome':
      return 'Uncertain outcome';
  }
}

export type EditorPresentationMode = 'docked' | 'focus' | 'detached';

export interface ReadOnlyEditorPanelUiState {
  readonly viewMode: 'editor' | 'diff' | 'history' | 'recovery';
  readonly fontSize: number;
  readonly wordWrap: 'off' | 'on';
}

export interface ReadOnlyEditorPanelHandle {
  readonly captureViewStates: () => Record<string, unknown>;
  readonly getLiveDraftSnapshot: (documentId: string) => string | null;
  readonly getUiState: () => ReadOnlyEditorPanelUiState;
  readonly setUiState: (next: Partial<ReadOnlyEditorPanelUiState>) => void;
  readonly focusEditor: () => void;
}

export interface QuickOpenRemoteFile {
  readonly name: string;
  readonly displayName: string;
  readonly path: string;
  readonly sizeBytes: string | null;
}

type SaveAndCloseIntent =
  | {
      readonly phase: 'preparing';
      readonly tabId: string;
      readonly baselineBufferGeneration: number;
      readonly authorityDocumentId: string | null;
      readonly initialLastSaveOpId: number;
    }
  | {
      readonly phase: 'executing';
      readonly tabId: string;
      readonly approvedBufferGeneration: number;
      readonly approvedSnapshotText: string;
      readonly authorityDocumentId: string | null;
      readonly initialLastSaveOpId: number;
    };

type ConfirmDialogState =
  | { type: 'closeTab'; tab: ReadOnlyDocumentTab }
  | { type: 'closeAll' }
  | { type: 'reload'; tab: ReadOnlyDocumentTab }
  | { type: 'discardChanges'; tab: ReadOnlyDocumentTab }
  | null;

function basenameDisplay(displayPath: string): string {
  const trimmed = displayPath.trimEnd();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

function getAuthorityStatusLabel(tab: ReadOnlyDocumentTab): {
  label: string;
  tone: 'neutral' | 'accent' | 'warning' | 'danger' | 'success';
  stateKey: string;
} {
  if (tab.disconnected || tab.editState === 'disconnected') {
    return { label: 'Disconnected', tone: 'warning', stateKey: 'disconnected' };
  }
  if (tab.reloadPending || tab.editState === 'reloading') {
    return { label: 'Reloading', tone: 'accent', stateKey: 'reloading' };
  }
  if (tab.refreshPending) {
    return { label: 'Refreshing authority', tone: 'accent', stateKey: 'refreshingAuthority' };
  }
  if (tab.editState === 'openingForEdit') {
    return { label: 'Opening for edit', tone: 'accent', stateKey: 'openingForEdit' };
  }
  if (tab.editState === 'savePreparation') {
    return tab.savePlan
      ? { label: 'Awaiting approval', tone: 'accent', stateKey: 'awaitingApproval' }
      : { label: 'Preparing save', tone: 'accent', stateKey: 'preparingSave' };
  }
  if (tab.editState === 'cancellingSave') {
    return { label: 'Cancelling preparation', tone: 'warning', stateKey: 'cancellingSave' };
  }
  if (tab.editState === 'saving' || tab.activeSaveOpId !== null) {
    return { label: 'Saving', tone: 'accent', stateKey: 'saving' };
  }
  if (tab.editState === 'outcomeUnknown' || tab.lastSaveOutcome === 'outcomeUnknown') {
    return { label: 'Outcome unknown', tone: 'danger', stateKey: 'outcomeUnknown' };
  }
  if (tab.editState === 'conflictDetected') {
    return { label: 'Revision conflict', tone: 'warning', stateKey: 'conflictDetected' };
  }
  if (tab.authorityExpired && tab.editState === 'saveFailed') {
    return { label: 'Authority expired', tone: 'warning', stateKey: 'authorityExpired' };
  }
  if (tab.editState === 'saveFailed') {
    return { label: 'Save failed', tone: 'danger', stateKey: 'saveFailed' };
  }
  if (!tab.editable) {
    return { label: 'Read-only', tone: 'neutral', stateKey: 'readOnly' };
  }
  if (tab.staleRevision || !tab.editDocumentId) {
    return { label: 'Stale authority', tone: 'warning', stateKey: 'staleAuthority' };
  }
  if (tab.lastSaveOutcome === 'confirmed' && !tab.dirty) {
    return { label: 'Save confirmed', tone: 'success', stateKey: 'saveConfirmed' };
  }
  if (tab.dirty) {
    return { label: 'Modified', tone: 'warning', stateKey: 'editableModified' };
  }
  return { label: 'Editable clean', tone: 'success', stateKey: 'editableClean' };
}

function getSaveOutcomeLabel(tab: ReadOnlyDocumentTab): string | null {
  if (tab.lastSaveOutcome === 'confirmed') return 'Save confirmed';
  if (tab.lastSaveOutcome === 'conflict') return 'Revision conflict';
  if (tab.lastSaveOutcome === 'failed') return 'Save failed';
  if (tab.lastSaveOutcome === 'outcomeUnknown') return 'Outcome unknown';
  return null;
}

function DiffModeToolbar({
  scope,
  layoutMode,
  effectiveLayout,
  hideUnchanged,
  snapshot,
  editableModified,
  onChangeLayout,
  onToggleHideUnchanged,
  onPrevChange,
  onNextChange,
}: {
  scope: 'live' | 'review' | 'history-compare';
  layoutMode: DiffLayoutMode;
  effectiveLayout: DiffLayoutMode;
  hideUnchanged: boolean;
  snapshot: DiffComputationSnapshot;
  editableModified: boolean;
  onChangeLayout: (mode: DiffLayoutMode) => void;
  onToggleHideUnchanged: () => void;
  onPrevChange: () => void;
  onNextChange: () => void;
}) {
  const navDisabled =
    !snapshot.hasChanges || snapshot.status === 'computing' || snapshot.status === 'error';
  const summary = formatDiffStatsSummary(snapshot);
  const statsToneClass =
    snapshot.status === 'timedOut' || snapshot.status === 'incomplete' || snapshot.status === 'error'
      ? 'diff-stat-pill--warning'
      : snapshot.hasChanges
        ? 'diff-stat-pill--changed'
        : 'diff-stat-pill--clean';

  return (
    <div
      className={`diff-toolbar diff-toolbar--${scope}`}
      data-testid={`${scope}-diff-toolbar`}
      role="toolbar"
      aria-label={
        scope === 'review'
          ? 'Save approval diff controls'
          : scope === 'history-compare'
            ? 'Historical comparison diff controls'
            : 'Diff viewer controls'
      }
    >
      <div className="diff-toolbar-group" role="group" aria-label="Diff layout">
        <Button
          aria-pressed={layoutMode === 'side-by-side'}
          onClick={() => onChangeLayout('side-by-side')}
        >
          Side-by-side
        </Button>
        <Button
          aria-pressed={layoutMode === 'inline'}
          onClick={() => onChangeLayout('inline')}
        >
          Inline
        </Button>
        {layoutMode === 'side-by-side' && effectiveLayout === 'inline' && (
          <span
            className="diff-flag-pill"
            data-testid={`${scope}-diff-auto-inline`}
            title="Collapsed automatically to inline view for narrow viewport width"
          >
            Auto inline
          </span>
        )}
      </div>

      <div className="diff-toolbar-group">
        <Button aria-pressed={hideUnchanged} onClick={onToggleHideUnchanged}>
          Hide unchanged
        </Button>
        <Button
          disabled={navDisabled}
          onClick={onPrevChange}
          title="Jump to previous change"
        >
          Prev change
        </Button>
        <Button
          disabled={navDisabled}
          onClick={onNextChange}
          title="Jump to next change"
        >
          Next change
        </Button>
      </div>

      <div className="diff-toolbar-meta">
        <span
          className={`diff-stat-pill ${statsToneClass}`}
          data-testid={`${scope}-diff-stats`}
          data-diff-status={snapshot.status}
          data-added={snapshot.stats.added}
          data-modified={snapshot.stats.modified}
          data-removed={snapshot.stats.removed}
          data-hunks={snapshot.stats.hunks}
        >
          {summary}
        </span>
        {snapshot.hasWhitespaceOnlyChange && (
          <span className="diff-flag-pill" data-testid={`${scope}-diff-whitespace-flag`}>
            Whitespace-only change
          </span>
        )}
        {snapshot.hasTrailingNewlineChange && (
          <span className="diff-flag-pill" data-testid={`${scope}-diff-newline-flag`}>
            Final newline changed
          </span>
        )}
        <span className="diff-pane-roles" data-testid={`${scope}-diff-pane-roles`}>
          {scope === 'history-compare'
            ? 'Original: History Snapshot (Read-only) · Modified: Current Buffer (Read-only)'
            : `Original: Read-only · ${scope === 'review' ? 'Snapshot: Read-only' : editableModified ? 'Modified: Editable' : 'Modified: Read-only'}`}
        </span>
      </div>
    </div>
  );
}

export function ReadOnlyEditorPanel({
  hostDisplayName,
  tabs,
  totalOpenCount,
  activeTab,
  pendingOpens,
  error,
  visible = true,
  filesPanelVisible = false,
  hostConnected = true,
  canPromoteToEditable = true,
  browseFilesLabel = 'Browse files',
  onSelectTab,
  onCloseTab,
  onCloseAllHostTabs,
  onConfirmForceCloseTab,
  onConfirmForceCloseHostTabs,
  onCanCloseTab,
  onCancelPending,
  onDismissError,
  onDismissAuditWarning,
  onBrowseFiles,
  onConfirmDialogChange,
  onChangeLanguage,
  onPromoteToEditable,
  onBufferChange,
  onPrepareSave,
  onCancelSaveApproval,
  onApproveSave,
  onReloadDocument,
  onDiscardChanges,
  focused = false,
  onToggleFocus,
  maximized = false,
  onToggleMaximize,
  availableFiles,
  currentDirectoryPath = null,
  canOpenFiles = true,
  onOpenFile,
  activeTransferCount = 0,
  transfersExpanded = false,
  onToggleTransfers,
  historyVersions,
  historyBudget,
  onRestoreHistoryVersion,
  onStartConflictRecovery,
  onApplyConflictRecovery,
  onCancelConflictRecovery,
  onUpdateConflictRecoveryDraft,
  presentationModeOverride,
  closeAdmissionFrozen: closeAdmissionFrozenProp,
  editingFrozen = false,
  canDetach = false,
  detachDisabledReason = null,
  onDetach,
  onReattach,
  undoResetNotice = null,
  onDismissUndoResetNotice,
  syncError = null,
  onRetrySyncAction,
  onDismissSyncError,
  initialUiState,
  panelActionsRef,
}: {
  hostDisplayName: string;
  tabs: readonly ReadOnlyDocumentTab[];
  totalOpenCount: number;
  activeTab: ReadOnlyDocumentTab | null;
  pendingOpens: readonly PendingReadOnlyOpen[];
  error: string | null;
  visible?: boolean;
  filesPanelVisible?: boolean;
  hostConnected?: boolean;
  canPromoteToEditable?: boolean;
  browseFilesLabel?: string;
  onSelectTab: (documentId: string) => void;
  onCloseTab: (documentId: string) => void;
  onCloseAllHostTabs: () => void;
  onConfirmForceCloseTab?: (documentId: string) => void;
  onConfirmForceCloseHostTabs?: () => void;
  onCanCloseTab?: (documentId: string) => { allowed: boolean; reason: string | null };
  onCancelPending: (requestId: string) => void;
  onDismissError: () => void;
  onDismissAuditWarning?: (documentId: string) => void;
  onBrowseFiles: () => void;
  onConfirmDialogChange?: (open: boolean) => void;
  onChangeLanguage?: (documentId: string, languageId: string) => void;
  onPromoteToEditable?: (documentId: string) => void;
  onBufferChange?: (
    documentId: string,
    nextLfText: string,
    undoRedo: { canUndo: boolean; canRedo: boolean },
  ) => void;
  onPrepareSave?: (documentId: string) => Promise<unknown> | unknown;
  onCancelSaveApproval?: (documentId: string) => Promise<boolean> | unknown;
  onApproveSave?: (documentId: string) => Promise<unknown> | unknown;
  onReloadDocument?: (
    documentId: string,
    options?: { allowDirtyDiscard?: boolean },
  ) => Promise<unknown> | unknown;
  onDiscardChanges?: (documentId: string) => Promise<boolean> | unknown;
  focused?: boolean;
  onToggleFocus?: () => void;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  availableFiles?: readonly QuickOpenRemoteFile[];
  currentDirectoryPath?: string | null;
  canOpenFiles?: boolean;
  onOpenFile?: (path: string) => void;
  activeTransferCount?: number;
  transfersExpanded?: boolean;
  onToggleTransfers?: () => void;
  historyVersions?: readonly SessionHistoryVersion[];
  historyBudget?: SessionHistoryBudgetStats;
  onRestoreHistoryVersion?: (
    documentId: string,
    versionId: string,
    options?: RestoreHistoryVersionOptions,
  ) => RestoreHistoryResult;
  onStartConflictRecovery?: (
    documentId: string,
    options?: StartConflictRecoveryOptions,
  ) => Promise<ConflictRecoveryState | null>;
  onApplyConflictRecovery?: (
    documentId: string,
    input: ApplyConflictRecoveryInput,
  ) => ApplyConflictRecoveryResult;
  onCancelConflictRecovery?: (documentId: string) => Promise<boolean> | boolean;
  onUpdateConflictRecoveryDraft?: (
    documentId: string,
    recoveryId: string,
    patchOrUpdater:
      | ConflictRecoveryDraftPatch
      | ((current: ConflictResolutionDraft) => ConflictRecoveryDraftPatch),
  ) => boolean;
  presentationModeOverride?: EditorPresentationMode;
  closeAdmissionFrozen?: boolean;
  editingFrozen?: boolean;
  canDetach?: boolean;
  detachDisabledReason?: string | null;
  onDetach?: () => void;
  onReattach?: () => void;
  undoResetNotice?: string | null;
  onDismissUndoResetNotice?: () => void;
  syncError?: string | null;
  onRetrySyncAction?: () => void;
  onDismissSyncError?: () => void;
  initialUiState?: Partial<ReadOnlyEditorPanelUiState> | null;
  panelActionsRef?: Ref<ReadOnlyEditorPanelHandle>;
}) {
  const registry = useOptionalReadOnlyEditor();
  const dismissAuditWarningHandler = onDismissAuditWarning ?? registry?.dismissAuditWarning ?? null;
  const closeFrozen = Boolean(
    (closeAdmissionFrozenProp ?? registry?.closeAdmissionFrozen) || editingFrozen,
  );
  const [fontSize, setFontSize] = useState(initialUiState?.fontSize ?? 13);
  const [wordWrap, setWordWrap] = useState<'off' | 'on'>(initialUiState?.wordWrap ?? 'off');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState('');
  const [cursorPos, setCursorPos] = useState<{ lineNumber: number; column: number }>({
    lineNumber: 1,
    column: 1,
  });
  const [viewMode, setViewMode] = useState<'editor' | 'diff' | 'history' | 'recovery'>(
    initialUiState?.viewMode ?? 'editor',
  );
  const [conflictNotice, setConflictNotice] = useState<{
    docId: string;
    message: string;
  } | null>(null);
  const [historyInspectorMode, setHistoryInspectorMode] = useState<'preview' | 'compare'>('preview');
  const [selectedHistorySelection, setSelectedHistorySelection] = useState<{
    docId: string;
    versionId: string;
  } | null>(null);
  const [historyCompareLayout, setHistoryCompareLayout] = useState<DiffLayoutMode>('side-by-side');
  const [effectiveHistoryCompareLayout, setEffectiveHistoryCompareLayout] =
    useState<DiffLayoutMode>('side-by-side');
  const [historyCompareHideUnchanged, setHistoryCompareHideUnchanged] = useState(false);
  const [historyCompareDiffSnapshotState, setHistoryCompareDiffSnapshotState] = useState<{
    compareKey: string | null;
    snapshot: DiffComputationSnapshot;
  }>(() => ({
    compareKey: null,
    snapshot: createInitialDiffSnapshot('idle', false),
  }));
  const [historyNotice, setHistoryNotice] = useState<{
    docId: string;
    message: string;
  } | null>(null);
  const [diffLayout, setDiffLayout] = useState<DiffLayoutMode>('side-by-side');
  const [effectiveDiffLayout, setEffectiveDiffLayout] = useState<DiffLayoutMode>('side-by-side');
  const [hideUnchangedRegions, setHideUnchangedRegions] = useState(false);
  const [diffSnapshotState, setDiffSnapshotState] = useState<{
    docId: string | null;
    snapshot: DiffComputationSnapshot;
  }>(() => ({
    docId: null,
    snapshot: createInitialDiffSnapshot('idle', false),
  }));
  const [reviewLayout, setReviewLayout] = useState<DiffLayoutMode>('side-by-side');
  const [effectiveReviewLayout, setEffectiveReviewLayout] = useState<DiffLayoutMode>('side-by-side');
  const [reviewHideUnchanged, setReviewHideUnchanged] = useState(true);
  const [reviewDiffSnapshotState, setReviewDiffSnapshotState] = useState<{
    planId: string | null;
    snapshot: DiffComputationSnapshot;
  }>(() => ({
    planId: null,
    snapshot: createInitialDiffSnapshot('idle', false),
  }));
  const [guardNotice, setGuardNotice] = useState<string | null>(null);
  const [compactionNotice, setCompactionNotice] = useState<string | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>(null);
  const [saveAndCloseIntent, setSaveAndCloseIntent] = useState<SaveAndCloseIntent | null>(null);
  const [tabOverflow, setTabOverflow] = useState({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  });
  const viewerRef = useRef<MonacoViewerHandle | null>(null);
  const diffViewerRef = useRef<MonacoDiffHandle | null>(null);
  const historyDiffRef = useRef<MonacoDiffHandle | null>(null);
  const reviewDiffRef = useRef<MonacoDiffHandle | null>(null);
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const autoEnteredRecoveryIdsRef = useRef<Set<string>>(new Set());
  const presentationMode: EditorPresentationMode =
    presentationModeOverride ?? (focused ? 'focus' : 'docked');

  const confirmDialogOpen = confirmDialog !== null;
  useLayoutEffect(() => {
    onConfirmDialogChange?.(confirmDialogOpen);
  }, [confirmDialogOpen, onConfirmDialogChange]);

  useEffect(
    () => () => {
      onConfirmDialogChange?.(false);
    },
    [onConfirmDialogChange],
  );

  const openConfirmDialog = useCallback(
    (next: Exclude<ConfirmDialogState, null>) => {
      onConfirmDialogChange?.(true);
      setConfirmDialog(next);
    },
    [onConfirmDialogChange],
  );

  const closeConfirmDialog = useCallback(() => {
    setConfirmDialog(null);
    onConfirmDialogChange?.(false);
  }, [onConfirmDialogChange]);

  const liveConfirmTab = useMemo(() => {
    if (!confirmDialog || confirmDialog.type === 'closeAll') return null;
    return tabs.find((tab) => tab.id === confirmDialog.tab.id) ?? confirmDialog.tab;
  }, [confirmDialog, tabs]);

  const confirmDialogTabExists =
    !confirmDialog ||
    confirmDialog.type === 'closeAll' ||
    tabs.some((tab) => tab.id === confirmDialog.tab.id);

  useEffect(() => {
    if (!confirmDialogTabExists) {
      let active = true;
      void Promise.resolve().then(() => {
        if (active) closeConfirmDialog();
      });
      return () => {
        active = false;
      };
    }
  }, [closeConfirmDialog, confirmDialogTabExists]);

  const effectiveViewMode: 'editor' | 'diff' | 'history' | 'recovery' =
    viewMode === 'recovery' && !activeTab?.conflictRecovery ? 'editor' : viewMode;

  const activeRecoveryId = activeTab?.conflictRecovery?.recoveryId ?? null;
  const activeRecoveryPhase = activeTab?.conflictRecovery?.phase ?? null;
  useEffect(() => {
    if (!activeRecoveryId) return;
    if (activeRecoveryPhase !== 'resolving' && activeRecoveryPhase !== 'acquiringRemote') {
      return;
    }
    if (autoEnteredRecoveryIdsRef.current.has(activeRecoveryId)) {
      return;
    }
    if (autoEnteredRecoveryIdsRef.current.size >= 64) {
      const oldest = autoEnteredRecoveryIdsRef.current.values().next().value;
      if (oldest !== undefined) {
        autoEnteredRecoveryIdsRef.current.delete(oldest);
      }
    }
    autoEnteredRecoveryIdsRef.current.add(activeRecoveryId);
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        setViewMode('recovery');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeRecoveryId, activeRecoveryPhase]);

  const getActiveSurfaceHandle = useCallback((): MonacoViewerHandle | null => {
    if (effectiveViewMode === 'diff') return diffViewerRef.current;
    if (effectiveViewMode === 'history' || effectiveViewMode === 'recovery') return null;
    return viewerRef.current;
  }, [effectiveViewMode]);

  useImperativeHandle(
    panelActionsRef,
    () => ({
      captureViewStates: () => {
        const result: Record<string, unknown> = {};
        for (const tab of tabs) {
          const retained = exportRetainedViewState(tab.id);
          if (retained) {
            result[tab.id] = retained;
          }
        }
        if (activeTab) {
          const liveViewState = getActiveSurfaceHandle()?.saveViewState?.();
          if (liveViewState) {
            result[activeTab.id] = liveViewState;
          }
        }
        return result;
      },
      getLiveDraftSnapshot: (documentId: string) => {
        if (activeTab && activeTab.id === documentId) {
          const liveValue = getActiveSurfaceHandle()?.getValueLf();
          if (typeof liveValue === 'string') {
            return liveValue;
          }
        }
        const matched = tabs.find((tab) => tab.id === documentId);
        return matched ? (matched.editable ? matched.draftText : matched.text) : null;
      },
      getUiState: () => ({
        viewMode,
        fontSize,
        wordWrap,
      }),
      setUiState: (next) => {
        if (next.viewMode) setViewMode(next.viewMode);
        if (typeof next.fontSize === 'number') setFontSize(next.fontSize);
        if (next.wordWrap) setWordWrap(next.wordWrap);
      },
      focusEditor: () => {
        getActiveSurfaceHandle()?.focusEditor();
      },
    }),
    [activeTab, fontSize, getActiveSurfaceHandle, tabs, viewMode, wordWrap],
  );

  const measureTabOverflow = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const hasOverflow = el.scrollWidth > el.clientWidth + 1;
    const canScrollLeft = hasOverflow && el.scrollLeft > 1;
    const canScrollRight = hasOverflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabOverflow((current) =>
      current.hasOverflow === hasOverflow &&
      current.canScrollLeft === canScrollLeft &&
      current.canScrollRight === canScrollRight
        ? current
        : { hasOverflow, canScrollLeft, canScrollRight },
    );
  }, []);

  useEffect(() => {
    measureTabOverflow();
    const el = tabListRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureTabOverflow());
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureTabOverflow, tabs.length]);

  useEffect(() => {
    if (!activeTab?.id) return;
    const btn = tabButtonRefs.current.get(activeTab.id);
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    measureTabOverflow();
  }, [activeTab?.id, measureTabOverflow]);

  useEffect(() => {
    const active = tabs.find((t) => t.id === activeTab?.id);
    if (!active && tabs[0]) {
      onSelectTab(tabs[0].id);
    }
  }, [tabs, activeTab, onSelectTab]);

  // Operation-scoped Save-and-Close (DEF-08): closes ONLY when the exact approved operation
  // confirms with zero subsequent buffer edits (even if later undone) and no reload/failure.
  useEffect(() => {
    if (!saveAndCloseIntent) return;
    let cancelled = false;
    const target = tabs.find((tab) => tab.id === saveAndCloseIntent.tabId);
    if (!target) {
      queueMicrotask(() => {
        if (!cancelled) setSaveAndCloseIntent(null);
      });
      return () => {
        cancelled = true;
      };
    }

    const terminalInvalid =
      target.disconnected ||
      target.reloadPending ||
      target.editState === 'reloading' ||
      target.editState === 'saveFailed' ||
      target.editState === 'conflictDetected' ||
      target.editState === 'outcomeUnknown' ||
      target.editState === 'disconnected';
    if (terminalInvalid) {
      queueMicrotask(() => {
        if (!cancelled) setSaveAndCloseIntent(null);
      });
      return () => {
        cancelled = true;
      };
    }

    if (saveAndCloseIntent.phase === 'preparing') {
      const stillMatchesPreparing =
        target.bufferGeneration === saveAndCloseIntent.baselineBufferGeneration &&
        (!target.lastSettledSave ||
          target.lastSettledSave.saveOpId === saveAndCloseIntent.initialLastSaveOpId);
      if (!stillMatchesPreparing) {
        queueMicrotask(() => {
          if (!cancelled) setSaveAndCloseIntent(null);
        });
      }
      return () => {
        cancelled = true;
      };
    }

    // phase === 'executing'
    if (target.bufferGeneration !== saveAndCloseIntent.approvedBufferGeneration) {
      queueMicrotask(() => {
        if (!cancelled) setSaveAndCloseIntent(null);
      });
      return () => {
        cancelled = true;
      };
    }

    const settled = target.lastSettledSave;
    const hasNewSettlement =
      settled !== null && settled.saveOpId > saveAndCloseIntent.initialLastSaveOpId;
    if (hasNewSettlement && settled.outcome !== 'confirmed') {
      queueMicrotask(() => {
        if (!cancelled) setSaveAndCloseIntent(null);
      });
      return () => {
        cancelled = true;
      };
    }

    if (
      hasNewSettlement &&
      settled.outcome === 'confirmed' &&
      target.activeSaveOpId === null &&
      !target.refreshPending &&
      !target.reloadPending &&
      target.editState !== 'saving' &&
      target.editState !== 'savePreparation' &&
      target.editState !== 'cancellingSave'
    ) {
      const exactApprovedMatch =
        settled.approvedBufferGeneration === saveAndCloseIntent.approvedBufferGeneration &&
        settled.approvedSnapshotText === saveAndCloseIntent.approvedSnapshotText &&
        target.bufferGeneration === saveAndCloseIntent.approvedBufferGeneration &&
        !target.dirty &&
        target.draftText === saveAndCloseIntent.approvedSnapshotText;
      queueMicrotask(() => {
        if (cancelled) return;
        setSaveAndCloseIntent(null);
        if (exactApprovedMatch) {
          onCloseTab(target.id);
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [onCloseTab, saveAndCloseIntent, tabs]);

  const openPathSet = useMemo(() => {
    const map = new Map<string, ReadOnlyDocumentTab>();
    for (const tab of tabs) {
      if (!tab.disconnected) {
        map.set(tab.path, tab);
      }
    }
    return map;
  }, [tabs]);

  const filteredFiles = useMemo(() => {
    if (!availableFiles) return [];
    const query = pickerFilter.trim().toLocaleLowerCase();
    if (!query) return availableFiles;
    return availableFiles.filter(
      (entry) =>
        entry.displayName.toLocaleLowerCase().includes(query) ||
        entry.path.toLocaleLowerCase().includes(query),
    );
  }, [availableFiles, pickerFilter]);

  function handleTabListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (tabs.length < 2) return;
    const currentIndex = tabs.findIndex((t) => t.id === activeTab?.id);
    if (currentIndex === -1) return;
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabs.length - 1;
    if (nextIndex >= 0) {
      event.preventDefault();
      const target = tabs[nextIndex]!;
      onSelectTab(target.id);
      tabButtonRefs.current.get(target.id)?.focus();
    }
  }

  function handleAddButtonClick() {
    if (!availableFiles || !onOpenFile) {
      onBrowseFiles();
      return;
    }
    setPickerFilter('');
    setPickerOpen((current) => !current);
  }

  function requestCloseTab(tab: ReadOnlyDocumentTab) {
    if (
      tab.editState === 'openingForEdit' ||
      tab.editState === 'savePreparation' ||
      tab.editState === 'cancellingSave' ||
      tab.editState === 'saving' ||
      tab.activeSaveOpId !== null ||
      tab.refreshPending ||
      tab.reloadPending ||
      tab.editState === 'reloading' ||
      tab.conflictRecovery?.phase === 'acquiringRemote' ||
      tab.conflictRecovery?.phase === 'cancelling'
    ) {
      onCloseTab(tab.id);
      return;
    }
    if (tab.dirty || tab.editState === 'outcomeUnknown' || tab.lastSaveOutcome === 'outcomeUnknown') {
      const check = onCanCloseTab?.(tab.id);
      if (check && !check.allowed) {
        openConfirmDialog({ type: 'closeTab', tab });
        return;
      }
      openConfirmDialog({ type: 'closeTab', tab });
      return;
    }
    onCloseTab(tab.id);
  }

  function requestCloseAllTabs() {
    const blockedActive = tabs.find(
      (tab) =>
        tab.editState === 'openingForEdit' ||
        tab.editState === 'savePreparation' ||
        tab.editState === 'cancellingSave' ||
        tab.editState === 'saving' ||
        tab.activeSaveOpId !== null ||
        tab.refreshPending ||
        tab.reloadPending ||
        tab.editState === 'reloading' ||
        tab.conflictRecovery?.phase === 'acquiringRemote' ||
        tab.conflictRecovery?.phase === 'cancelling',
    );
    if (blockedActive) {
      onCloseAllHostTabs();
      return;
    }
    const needsConfirm = tabs.some(
      (tab) =>
        tab.dirty ||
        tab.editState === 'outcomeUnknown' ||
        tab.lastSaveOutcome === 'outcomeUnknown',
    );
    if (needsConfirm) {
      openConfirmDialog({ type: 'closeAll' });
      return;
    }
    onCloseAllHostTabs();
  }

  const isEmptyState = !activeTab && pendingOpens.length === 0 && !error;
  const showBrowseFilesAction = !filesPanelVisible;

  const limitReached = totalOpenCount >= MAX_READONLY_DOCUMENTS;
  const activeStatus = activeTab ? getAuthorityStatusLabel(activeTab) : null;
  const saveOutcomeLabel = activeTab ? getSaveOutcomeLabel(activeTab) : null;
  // Separate buffer-editing lock from save/reload/discard lock so concurrent local edits remain
  // unblocked during active remote save transfer and post-save authority refresh (DEF-09).
  const editLockedByLifecycle = Boolean(
    activeTab &&
      (closeFrozen ||
        activeTab.editState === 'openingForEdit' ||
        activeTab.editState === 'savePreparation' ||
        activeTab.editState === 'cancellingSave' ||
        activeTab.editState === 'reloading' ||
        activeTab.reloadPending ||
        activeTab.conflictRecovery?.phase === 'acquiringRemote' ||
        activeTab.conflictRecovery?.phase === 'cancelling' ||
        activeTab.editState === 'outcomeUnknown'),
  );
  const saveInProgress = Boolean(
    activeTab &&
      (activeTab.editState === 'saving' ||
        activeTab.activeSaveOpId !== null ||
        activeTab.refreshPending),
  );
  const activeBusy = Boolean(editLockedByLifecycle || saveInProgress);
  const canEditBufferNow = Boolean(
    activeTab &&
      activeTab.editable &&
      !activeTab.disconnected &&
      !editLockedByLifecycle,
  );
  const hasUsableOrRecoverableAuthority = Boolean(
    activeTab &&
      ((!activeTab.staleRevision && activeTab.editDocumentId) || activeTab.authorityExpired),
  );
  const canPrepareSaveNow = Boolean(
    activeTab &&
      onPrepareSave &&
      activeTab.editable &&
      hostConnected &&
      !activeTab.disconnected &&
      hasUsableOrRecoverableAuthority &&
      activeTab.dirty &&
      !activeBusy &&
      activeTab.editState !== 'conflictDetected' &&
      activeTab.editState !== 'outcomeUnknown',
  );
  const canReloadNow = Boolean(
    activeTab && onReloadDocument && hostConnected && !activeTab.disconnected && !activeBusy,
  );
  const canDiscardNow = Boolean(
    activeTab && onDiscardChanges && activeTab.editable && activeTab.dirty && !activeBusy,
  );
  const showEditableActions = Boolean(
    activeTab && (activeTab.editable || (onPrepareSave && hostConnected && !activeTab.disconnected)),
  );
  const pendingApprovalTab =
    activeTab &&
    !activeTab.disconnected &&
    activeTab.editState === 'savePreparation' &&
    activeTab.savePlan
      ? activeTab
      : (tabs.find(
          (tab) =>
            !tab.disconnected &&
            tab.editState === 'savePreparation' &&
            tab.savePlan !== null,
        ) ?? null);
  const pendingApproval = pendingApprovalTab?.savePlan ?? null;
  const otherConflictRecoveryTab =
    tabs.find((tab) => tab.id !== activeTab?.id && Boolean(tab.conflictRecovery)) ?? null;

  const reviewBaselineText =
    pendingApproval?.baselineText ?? pendingApprovalTab?.baselineText ?? '';
  const reviewSnapshotText = pendingApproval?.snapshotText ?? '';
  const reviewNewline = pendingApproval?.newline ?? pendingApprovalTab?.newline ?? 'lf';
  const reviewBom = pendingApproval?.bom ?? pendingApprovalTab?.bom ?? false;

  const reviewEncoding = useMemo(
    () =>
      pendingApproval
        ? describeEncodingSemantics(reviewNewline, reviewBom, reviewBaselineText, reviewSnapshotText)
        : null,
    [pendingApproval, reviewNewline, reviewBom, reviewBaselineText, reviewSnapshotText],
  );

  const activeDiffSnapshot = useMemo(
    () =>
      activeTab && diffSnapshotState.docId === activeTab.id
        ? diffSnapshotState.snapshot
        : createInitialDiffSnapshot('idle', false),
    [activeTab, diffSnapshotState],
  );

  const activeReviewDiffSnapshot = useMemo(
    () =>
      pendingApproval && reviewDiffSnapshotState.planId === pendingApproval.plan.id
        ? reviewDiffSnapshotState.snapshot
        : createInitialDiffSnapshot('idle', false),
    [pendingApproval, reviewDiffSnapshotState],
  );

  const activeHistoryVersions: readonly SessionHistoryVersion[] =
    historyVersions ??
    (activeTab && registry ? registry.getDocumentHistory(activeTab.id) : []);

  const activeHistoryBudget: SessionHistoryBudgetStats =
    historyBudget ??
    (registry
      ? registry.getHistoryBudgetStats()
      : {
          totalVersions: activeHistoryVersions.length,
          totalPayloadBytes: 0,
          maxAggregateBytes: 20 * 1024 * 1024,
          maxVersionsPerDocument: MAX_HISTORY_VERSIONS_PER_DOCUMENT,
          documentCount: activeTab ? 1 : 0,
          evictionCount: 0,
        });

  const selectedHistoryVersion: SessionHistoryVersion | null = (() => {
    if (!activeTab || activeHistoryVersions.length === 0) return null;
    if (selectedHistorySelection && selectedHistorySelection.docId === activeTab.id) {
      const matched = activeHistoryVersions.find(
        (v) => v.versionId === selectedHistorySelection.versionId,
      );
      if (matched) return matched;
    }
    return activeHistoryVersions[0] ?? null;
  })();

  const activeHistoryCompareKey =
    activeTab && selectedHistoryVersion
      ? `${activeTab.id}:${selectedHistoryVersion.versionId}:${activeTab.bufferGeneration}`
      : null;

  const activeHistoryCompareDiffSnapshot = useMemo(
    () =>
      activeHistoryCompareKey &&
      historyCompareDiffSnapshotState.compareKey === activeHistoryCompareKey
        ? historyCompareDiffSnapshotState.snapshot
        : createInitialDiffSnapshot('idle', false),
    [activeHistoryCompareKey, historyCompareDiffSnapshotState],
  );

  const projectedRestoreMetrics = useMemo(() => {
    if (!activeTab || !selectedHistoryVersion) return null;
    return calculateEncodedBytes(selectedHistoryVersion.text, activeTab.newline, activeTab.bom);
  }, [activeTab, selectedHistoryVersion]);

  const targetEncodingDiffers = Boolean(
    activeTab &&
      selectedHistoryVersion &&
      (selectedHistoryVersion.newline !== activeTab.newline ||
        selectedHistoryVersion.bom !== activeTab.bom),
  );

  const restoreHandler = onRestoreHistoryVersion ?? registry?.restoreHistoryVersion ?? null;
  const canRestoreSelectedHistory = Boolean(
    activeTab &&
      selectedHistoryVersion &&
      projectedRestoreMetrics &&
      !projectedRestoreMetrics.exceedsLocalBufferCap &&
      restoreHandler &&
      activeTab.editable &&
      hostConnected &&
      !activeTab.disconnected &&
      !closeFrozen &&
      !activeBusy &&
      activeTab.editState !== 'outcomeUnknown' &&
      activeTab.lastSaveOutcome !== 'outcomeUnknown',
  );

  const handleRestoreSelectedHistory = useCallback(() => {
    if (!activeTab || !selectedHistoryVersion || !restoreHandler) return;
    const expectedModelGeneration =
      presentationMode === 'detached'
        ? undefined
        : (peekRegisteredModelGeneration(activeTab.id) ?? undefined);
    const result = restoreHandler(activeTab.id, selectedHistoryVersion.versionId, {
      expectedModelGeneration,
      expectedBufferGeneration: activeTab.bufferGeneration,
      expectedHostSessionId: activeTab.hostSessionId,
      expectedSftpSessionId: activeTab.sftpSessionId,
    });
    if (!result.ok) {
      setGuardNotice(result.reason ?? 'Historical restoration could not be applied.');
      return;
    }
    setGuardNotice(result.saveLimitWarning ?? null);
    setHistoryNotice({
      docId: activeTab.id,
      message: result.saveLimitWarning
        ? 'Restored historical version into local editor buffer only (cannot be saved remotely while exceeding 1 MiB).'
        : 'Restored historical version into local editor buffer. Remote file remains unchanged until Save and Approve.',
    });
    setViewMode('editor');
  }, [activeTab, presentationMode, restoreHandler, selectedHistoryVersion]);

  const applyRecoveryHandler = onApplyConflictRecovery ?? registry?.applyConflictRecovery ?? null;
  const cancelRecoveryHandler =
    onCancelConflictRecovery ?? registry?.cancelConflictRecovery ?? null;
  const updateRecoveryDraftHandler =
    onUpdateConflictRecoveryDraft ?? registry?.updateConflictRecoveryDraft ?? null;

  const canStartConflictRecovery = Boolean(
    activeTab &&
      onStartConflictRecovery &&
      activeTab.editable &&
      hostConnected &&
      !activeTab.disconnected &&
      !closeFrozen &&
      !activeBusy &&
      activeTab.editState === 'conflictDetected' &&
      activeTab.lastSaveOutcome !== 'outcomeUnknown',
  );

  const handleStartConflictRecovery = useCallback(() => {
    if (!activeTab || !onStartConflictRecovery) return;
    const expectedModelGeneration =
      presentationMode === 'detached'
        ? undefined
        : (peekRegisteredModelGeneration(activeTab.id) ?? undefined);
    setViewMode('recovery');
    setConflictNotice(null);
    void onStartConflictRecovery(activeTab.id, {
      expectedModelGeneration,
    });
  }, [activeTab, onStartConflictRecovery, presentationMode]);

  const handleApplyConflictRecovery = useCallback(
    (input: ApplyConflictRecoveryInput) => {
      if (!activeTab || !applyRecoveryHandler) return;
      const result = applyRecoveryHandler(activeTab.id, input);
      if (!result.ok) {
        setGuardNotice(result.reason ?? 'Conflict recovery could not be applied.');
        return;
      }
      setGuardNotice(result.saveLimitWarning ?? null);
      setConflictNotice({
        docId: activeTab.id,
        message: result.saveLimitWarning
          ? 'Applied conflict recovery into local editor buffer only (remote save remains blocked above 1 MiB).'
          : 'Applied conflict recovery into local editor buffer against fresh remote baseline. Remote file remains unchanged until Save and Approve.',
      });
      setViewMode('editor');
    },
    [activeTab, applyRecoveryHandler],
  );

  const handleCancelConflictRecovery = useCallback(() => {
    if (!activeTab || !cancelRecoveryHandler) return;
    const isPendingCancel =
      activeTab.conflictRecovery?.phase === 'acquiringRemote' ||
      activeTab.conflictRecovery?.phase === 'cancelling';
    void cancelRecoveryHandler(activeTab.id);
    if (!isPendingCancel) {
      setViewMode('editor');
    }
  }, [activeTab, cancelRecoveryHandler]);

  return (
    <section
      className={`readonly-editor-panel readonly-editor-panel--${presentationMode}`}
      aria-label={`${activeTab?.editable ? 'Monaco editor' : 'Read-only viewer'} on ${hostDisplayName}`}
      data-testid="readonly-editor-panel"
      data-presentation-mode={presentationMode}
    >
      <div className="readonly-editor-header">
        <div className="readonly-editor-badges">
          <span
            className={`readonly-badge ${activeTab?.editable ? 'readonly-badge--editable' : ''}`}
            data-testid="readonly-status-badge"
          >
            {activeTab?.editable ? 'Editable' : 'Read-Only'}
          </span>
          {activeStatus && activeTab && (
            <span
              className={`editor-state-pill editor-state-pill--${activeStatus.tone}`}
              data-testid="editor-status-badge"
              data-edit-state={activeStatus.stateKey}
            >
              {activeStatus.label}
            </span>
          )}
          <span
            className={`editor-conn-pill ${hostConnected && !activeTab?.disconnected ? 'is-online' : 'is-offline'}`}
            data-testid="editor-connection-status"
          >
            {hostConnected && !activeTab?.disconnected ? 'Connected' : 'Disconnected'}
          </span>
          <span className="readonly-count" title="Open documents application-wide">
            {totalOpenCount} / {MAX_READONLY_DOCUMENTS} open
          </span>
          {focused && (
            <span className="readonly-focus-pill" title={hostDisplayName}>
              {hostDisplayName}
            </span>
          )}
        </div>
        <div className="readonly-editor-controls">
          {activeTab && (
            <div className="view-mode-switch" role="group" aria-label="Document view mode">
              <Button
                aria-pressed={effectiveViewMode === 'editor'}
                onClick={() => setViewMode('editor')}
              >
                Editor
              </Button>
              <Button
                aria-pressed={effectiveViewMode === 'diff'}
                onClick={() => setViewMode('diff')}
              >
                Diff
              </Button>
              <Button
                aria-pressed={effectiveViewMode === 'history'}
                data-testid="view-mode-history-button"
                onClick={() => setViewMode('history')}
              >
                {activeHistoryVersions.length > 0
                  ? `History (${activeHistoryVersions.length})`
                  : 'History'}
              </Button>
              {activeTab.conflictRecovery && (
                <Button
                  aria-pressed={effectiveViewMode === 'recovery'}
                  data-testid="view-mode-recovery-button"
                  onClick={() => setViewMode('recovery')}
                >
                  Conflict Recovery
                </Button>
              )}
            </div>
          )}
          {activeTab && !activeTab.editable && onPromoteToEditable && (
            <Button
              variant="primary"
              disabled={
                !canPromoteToEditable ||
                !hostConnected ||
                activeTab.disconnected ||
                activeBusy
              }
              title="Enable editable mode with fresh remote revision"
              onClick={() => onPromoteToEditable(activeTab.id)}
            >
              Edit file
            </Button>
          )}
          {activeTab && activeTab.editState === 'conflictDetected' && onStartConflictRecovery && (
            <Button
              variant="primary"
              disabled={!canStartConflictRecovery}
              data-testid="resolve-conflict-button"
              title="Open three-way conflict recovery against fresh remote revision"
              onClick={handleStartConflictRecovery}
            >
              Resolve conflict…
            </Button>
          )}
          {showEditableActions && onPrepareSave && (
            <Button
              variant="primary"
              disabled={!canPrepareSaveNow}
              title="Review & save changes safely (Ctrl+S)"
              onClick={() => {
                if (activeTab) void onPrepareSave(activeTab.id);
              }}
            >
              Save
            </Button>
          )}
          {activeTab?.editable && (
            <>
              <Button
                disabled={
                  !canEditBufferNow ||
                  !activeTab.canUndo ||
                  effectiveViewMode === 'history' ||
                  effectiveViewMode === 'recovery'
                }
                title="Undo (Ctrl+Z)"
                onClick={() => {
                  const handle = getActiveSurfaceHandle();
                  handle?.undo();
                  handle?.focusEditor();
                }}
              >
                Undo
              </Button>
              <Button
                disabled={
                  !canEditBufferNow ||
                  !activeTab.canRedo ||
                  effectiveViewMode === 'history' ||
                  effectiveViewMode === 'recovery'
                }
                title="Redo (Ctrl+Y / Ctrl+Shift+Z)"
                onClick={() => {
                  const handle = getActiveSurfaceHandle();
                  handle?.redo();
                  handle?.focusEditor();
                }}
              >
                Redo
              </Button>
            </>
          )}
          <Button
            onClick={() => getActiveSurfaceHandle()?.openFind()}
            disabled={!activeTab || effectiveViewMode === 'history' || effectiveViewMode === 'recovery'}
            title="Search within document (Ctrl+F)"
          >
            Find
          </Button>
          {activeTab?.editable && (
            <Button
              onClick={() => getActiveSurfaceHandle()?.openReplace()}
              disabled={!canEditBufferNow || effectiveViewMode === 'history' || effectiveViewMode === 'recovery'}
              title="Find and Replace (Ctrl+H)"
            >
              Replace
            </Button>
          )}
          {onReloadDocument && (
            <Button
              disabled={!canReloadNow}
              title="Reload remote file content and refresh authority"
              onClick={() => {
                if (!activeTab) return;
                if (
                  activeTab.dirty ||
                  activeTab.editState === 'conflictDetected' ||
                  activeTab.editState === 'outcomeUnknown' ||
                  activeTab.lastSaveOutcome === 'outcomeUnknown'
                ) {
                  openConfirmDialog({ type: 'reload', tab: activeTab });
                } else {
                  void onReloadDocument(activeTab.id);
                }
              }}
            >
              Reload
            </Button>
          )}
          {activeTab?.editable && onDiscardChanges && (
            <Button
              variant="ghost"
              disabled={!canDiscardNow}
              title="Revert local unsaved edits back to last saved baseline"
              onClick={() => {
                if (activeTab) {
                  openConfirmDialog({ type: 'discardChanges', tab: activeTab });
                }
              }}
            >
              Discard changes
            </Button>
          )}
          <Button
            aria-pressed={wordWrap === 'on'}
            onClick={() => setWordWrap((current) => (current === 'off' ? 'on' : 'off'))}
            disabled={!activeTab}
          >
            Wrap: {wordWrap === 'on' ? 'On' : 'Off'}
          </Button>
          <div className="readonly-font-controls" role="group" aria-label="Editor font size">
            <Button
              onClick={() => setFontSize((size) => Math.max(11, size - 1))}
              disabled={!activeTab || fontSize <= 11}
              aria-label="Decrease font size"
            >
              A-
            </Button>
            <span className="readonly-font-value">{fontSize}px</span>
            <Button
              onClick={() => setFontSize((size) => Math.min(20, size + 1))}
              disabled={!activeTab || fontSize >= 20}
              aria-label="Increase font size"
            >
              A+
            </Button>
          </div>
          {onToggleMaximize && (
            <Button
              variant="ghost"
              aria-pressed={maximized}
              title={maximized ? 'Restore workspace split' : 'Maximize editor panel'}
              onClick={onToggleMaximize}
            >
              <Icon name={maximized ? 'minimize' : 'maximize'} size={14} />
              {maximized ? 'Restore split' : 'Maximize'}
            </Button>
          )}
          {onToggleFocus && presentationMode !== 'detached' && (
            <Button
              variant="ghost"
              aria-pressed={focused}
              title={focused ? 'Exit editor focus mode' : 'Focus editor workspace'}
              onClick={onToggleFocus}
            >
              <Icon name={focused ? 'minimize' : 'maximize'} size={14} />
              {focused ? 'Exit focus' : 'Focus'}
            </Button>
          )}
          {presentationMode !== 'detached' && onDetach && canDetach && (
            <Button
              variant="ghost"
              disabled={Boolean(detachDisabledReason) || closeFrozen}
              data-testid="editor-detach-btn"
              title={
                detachDisabledReason ??
                'Detach Monaco editor into a native secondary window'
              }
              onClick={onDetach}
            >
              Detach window
            </Button>
          )}
          {presentationMode === 'detached' && onReattach && (
            <Button
              variant="ghost"
              disabled={closeFrozen}
              data-testid="editor-reattach-btn"
              title="Dock editor back into main UBGOps window"
              onClick={onReattach}
            >
              Dock into main
            </Button>
          )}
          {focused && activeTransferCount > 0 && onToggleTransfers && (
            <Button variant="ghost" aria-pressed={transfersExpanded} onClick={onToggleTransfers}>
              Transfers ({activeTransferCount})
            </Button>
          )}
          {showBrowseFilesAction && !isEmptyState && (
            <Button onClick={onBrowseFiles}>{browseFilesLabel}</Button>
          )}
          {tabs.length > 1 && (
            <Button variant="ghost" onClick={requestCloseAllTabs}>
              Close all
            </Button>
          )}
        </div>
      </div>

      {syncError && (
        <Notice tone="warning">
          <span data-testid="editor-sync-error-notice">{syncError}</span>
          {(onRetrySyncAction || onDismissSyncError) && (
            <div className="notice-action">
              {onRetrySyncAction && (
                <Button data-testid="editor-sync-retry-btn" onClick={onRetrySyncAction}>
                  Retry sync
                </Button>
              )}
              {onDismissSyncError && <Button onClick={onDismissSyncError}>Dismiss</Button>}
            </div>
          )}
        </Notice>
      )}

      {undoResetNotice && (
        <Notice tone="neutral">
          <span data-testid="editor-undo-reset-notice">{undoResetNotice}</span>
          {onDismissUndoResetNotice && (
            <div className="notice-action">
              <Button onClick={onDismissUndoResetNotice}>Dismiss</Button>
            </div>
          )}
        </Notice>
      )}

      {error && (
        <Notice>
          {error}
          <div className="notice-action">
            <Button onClick={onDismissError}>Dismiss</Button>
          </div>
        </Notice>
      )}

      {guardNotice && (
        <Notice>
          {guardNotice}
          <div className="notice-action">
            <Button onClick={() => setGuardNotice(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}

      {compactionNotice && (
        <Notice tone="neutral">
          {compactionNotice}
          <div className="notice-action">
            <Button onClick={() => setCompactionNotice(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}

      {historyNotice && activeTab && historyNotice.docId === activeTab.id && (
        <Notice tone="neutral">
          <span data-testid="history-restore-notice">{historyNotice.message}</span>
          <div className="notice-action">
            <Button onClick={() => setHistoryNotice(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}

      {conflictNotice && activeTab && conflictNotice.docId === activeTab.id && (
        <Notice tone="neutral">
          <span data-testid="conflict-apply-notice">{conflictNotice.message}</span>
          <div className="notice-action">
            <Button onClick={() => setConflictNotice(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}

      {otherConflictRecoveryTab && (
        <Notice tone="warning" data-testid="background-conflict-recovery-notice">
          Conflict recovery is active on{' '}
          <strong>{basenameDisplay(otherConflictRecoveryTab.displayName)}</strong> (
          <code className="mono">{otherConflictRecoveryTab.path}</code>).
          <div className="notice-action">
            <Button
              onClick={() => {
                onSelectTab(otherConflictRecoveryTab.id);
                setViewMode('recovery');
              }}
            >
              Switch to conflict recovery
            </Button>
          </div>
        </Notice>
      )}

      {pendingOpens.length > 0 && (
        <div className="readonly-pending-bar" role="status">
          {pendingOpens.map((item) => (
            <div className="readonly-pending-item" key={item.requestId}>
              <Spinner label={`Loading ${basenameDisplay(item.path)}…`} />
              <Button onClick={() => onCancelPending(item.requestId)}>Cancel load</Button>
            </div>
          ))}
        </div>
      )}

      {(tabs.length > 0 || availableFiles !== undefined) && (
        <div className="readonly-tabs-bar">
          {tabOverflow.hasOverflow && (
            <button
              type="button"
              className="readonly-tabs-scroll-btn readonly-tabs-scroll-btn--left"
              aria-label="Scroll tabs left"
              title="Scroll tabs left"
              disabled={!tabOverflow.canScrollLeft}
              onClick={() => {
                tabListRef.current?.scrollBy({ left: -180, behavior: 'smooth' });
              }}
            >
              ‹
            </button>
          )}
          <div
            ref={tabListRef}
            className="readonly-tabs"
            role="tablist"
            aria-label="Open remote documents"
            onKeyDown={handleTabListKeyDown}
            onScroll={measureTabOverflow}
            onWheel={(event) => {
              const el = tabListRef.current;
              if (!el || el.scrollWidth <= el.clientWidth) return;
              if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                el.scrollLeft += event.deltaY;
              }
            }}
          >
            {tabs.map((tab) => {
              const selected = tab.id === activeTab?.id;
              const label = basenameDisplay(tab.displayName);
              const tabUnknown =
                tab.editState === 'outcomeUnknown' || tab.lastSaveOutcome === 'outcomeUnknown';
              return (
                <div
                  key={tab.id}
                  className={`readonly-tab ${selected ? 'is-active' : 'is-inactive'} ${tab.disconnected ? 'is-disconnected' : ''} ${tab.dirty ? 'is-dirty' : ''}`}
                >
                  <button
                    ref={(el) => {
                      if (el) tabButtonRefs.current.set(tab.id, el);
                      else tabButtonRefs.current.delete(tab.id);
                    }}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    className="readonly-tab-trigger"
                    title={tab.displayName}
                    onClick={() => onSelectTab(tab.id)}
                  >
                    {tab.dirty && (
                      <span className="readonly-tab-dirty" aria-label="Modified" title="Unsaved changes">
                        ●
                      </span>
                    )}
                    <span className="readonly-tab-name">{label}</span>
                    <span className="readonly-tab-lang">{tab.languageLabel}</span>
                    {tabUnknown && (
                      <span className="readonly-tab-stale" title="Save outcome unknown">
                        Unknown
                      </span>
                    )}
                    {tab.disconnected && (
                      <span className="readonly-tab-stale" title="Disconnected snapshot">
                        Offline
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="readonly-tab-close"
                    aria-label={`Close ${label}`}
                    title={`Close ${label}`}
                    onClick={() => requestCloseTab(tab)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          {tabOverflow.hasOverflow && (
            <button
              type="button"
              className="readonly-tabs-scroll-btn readonly-tabs-scroll-btn--right"
              aria-label="Scroll tabs right"
              title="Scroll tabs right"
              disabled={!tabOverflow.canScrollRight}
              onClick={() => {
                tabListRef.current?.scrollBy({ left: 180, behavior: 'smooth' });
              }}
            >
              ›
            </button>
          )}
          <button
            type="button"
            className="readonly-tab-add"
            aria-label="Open another remote file"
            aria-expanded={availableFiles ? pickerOpen : undefined}
            title="Open another remote file (+)"
            disabled={availableFiles !== undefined && !canOpenFiles}
            onClick={handleAddButtonClick}
          >
            +
          </button>
        </div>
      )}

      {pickerOpen && availableFiles && onOpenFile && (
        <div
          className="readonly-quick-open"
          role="region"
          aria-label="Open another remote file"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setPickerOpen(false);
            }
          }}
        >
          <div className="readonly-quick-open-bar">
            <span className="readonly-quick-open-title">
              Files in <code className="mono">{currentDirectoryPath ?? 'current directory'}</code>
            </span>
            <input
              type="search"
              className="readonly-quick-open-filter"
              aria-label="Filter files in current directory"
              placeholder="Filter current directory files…"
              value={pickerFilter}
              autoFocus
              onChange={(event) => setPickerFilter(event.target.value)}
            />
            {showBrowseFilesAction && (
              <Button
                onClick={() => {
                  setPickerOpen(false);
                  onBrowseFiles();
                }}
              >
                Browse directories…
              </Button>
            )}
            <Button variant="ghost" onClick={() => setPickerOpen(false)}>
              Close
            </Button>
          </div>
          {limitReached && (
            <div className="readonly-quick-open-hint" role="status">
              Document limit reached ({MAX_READONLY_DOCUMENTS} / {MAX_READONLY_DOCUMENTS} open). Selecting an already open tab switches to it; close a tab to open a new file.
            </div>
          )}
          <div className="readonly-quick-open-list">
            {filteredFiles.length === 0 ? (
              <div className="readonly-quick-open-empty">
                {showBrowseFilesAction
                  ? 'No matching regular files in this directory. Use Browse directories… to navigate elsewhere.'
                  : 'No matching regular files in this directory. Use the Files panel to navigate elsewhere.'}
              </div>
            ) : (
              filteredFiles.map((file) => {
                const alreadyOpen = openPathSet.get(file.path);
                return (
                  <button
                    key={file.path}
                    type="button"
                    className={`readonly-quick-open-item ${alreadyOpen ? 'is-open' : ''}`}
                    title={file.displayName}
                    disabled={!alreadyOpen && limitReached}
                    onClick={() => {
                      if (alreadyOpen) {
                        onSelectTab(alreadyOpen.id);
                      } else {
                        onOpenFile(file.path);
                      }
                      setPickerOpen(false);
                    }}
                  >
                    <span className="readonly-quick-open-name">{file.displayName}</span>
                    <span className="readonly-quick-open-meta">
                      {alreadyOpen
                        ? 'Already open'
                        : file.sizeBytes !== null
                          ? `${file.sizeBytes} B`
                          : 'file'}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {!activeTab && pendingOpens.length === 0 && !error && (
        <div className="readonly-editor-empty" data-testid="readonly-editor-empty">
          <span className="large-icon">
            <Icon name="files" size={26} />
          </span>
          <h2>No open documents</h2>
          <p>
            Select a file in the Files panel and choose <strong>Edit in Monaco</strong> or{' '}
            <strong>View</strong> to open it here.
          </p>
          {showBrowseFilesAction && (
            <Button onClick={onBrowseFiles}>{browseFilesLabel}</Button>
          )}
        </div>
      )}

      {activeTab && (
        <>
          <div className="readonly-meta" data-testid="readonly-document-meta">
            <span className="readonly-meta-path mono" title={activeTab.path}>
              {basenameDisplay(activeTab.displayName)} — {activeTab.path} ({hostDisplayName})
            </span>
            <span className="readonly-meta-items">
              {onChangeLanguage ? (
                <label className="readonly-lang-label">
                  <span className="sr-only">Language mode</span>
                  <select
                    className="readonly-lang-select"
                    aria-label="Language mode"
                    value={activeTab.languageId}
                    onChange={(event) => onChangeLanguage(activeTab.id, event.target.value)}
                  >
                    {SUPPORTED_LANGUAGES.map((lang) => (
                      <option key={lang.id} value={lang.id}>
                        {lang.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span>{activeTab.languageLabel}</span>
              )}
              <span>·</span>
              <span>UTF-8{activeTab.bom ? ' (BOM)' : ''}</span>
              <span>·</span>
              <span>{activeTab.newline === 'crLf' ? 'CRLF' : 'LF'}</span>
              {activeTab.editable && (
                <>
                  <span>·</span>
                  <span data-testid="editor-cursor-position">
                    Ln {cursorPos.lineNumber}, Col {cursorPos.column}
                  </span>
                  <span>·</span>
                  <span data-testid="editor-dirty-status">
                    {activeTab.dirty ? 'Modified' : 'Clean'}
                  </span>
                </>
              )}
              {saveOutcomeLabel && (
                <>
                  <span>·</span>
                  <span data-testid="editor-save-outcome">
                    {saveOutcomeLabel}
                    {activeTab.lastSavedAt
                      ? ` (${new Date(activeTab.lastSavedAt).toLocaleTimeString()})`
                      : ''}
                  </span>
                </>
              )}
              <span>·</span>
              <span>{activeTab.originalBytes} B</span>
              {activeTab.permissions && (
                <>
                  <span>·</span>
                  <span>{activeTab.permissions}</span>
                </>
              )}
            </span>
          </div>

          {activeTab.auditWarning && (
            <Notice tone="warning" data-testid="editor-audit-warning-notice">
              <span>{activeTab.auditWarning}</span>
              {dismissAuditWarningHandler && (
                <div className="notice-action">
                  <Button onClick={() => dismissAuditWarningHandler(activeTab.id)}>
                    Dismiss
                  </Button>
                </div>
              )}
            </Notice>
          )}

          {activeTab.editError && (
            <Notice>
              {activeTab.editError}
              {(activeTab.editState === 'conflictDetected' ||
                activeTab.editState === 'outcomeUnknown') &&
                hostConnected &&
                !activeTab.disconnected && (
                  <div className="notice-action">
                    {activeTab.editState === 'conflictDetected' && onStartConflictRecovery && (
                      <Button
                        variant="primary"
                        disabled={!canStartConflictRecovery}
                        data-testid="notice-resolve-conflict-button"
                        onClick={handleStartConflictRecovery}
                      >
                        Resolve conflict…
                      </Button>
                    )}
                    {onReloadDocument && (
                      <Button
                        onClick={() => openConfirmDialog({ type: 'reload', tab: activeTab })}
                      >
                        Reload remote file…
                      </Button>
                    )}
                  </div>
                )}
            </Notice>
          )}

          {activeTab.editState === 'outcomeUnknown' && !activeTab.editError && (
            <Notice>
              Remote save settlement could not be established. Retry and authority reuse are disabled; your local buffer is retained, and destination fencing remains active until reload or session retirement.
            </Notice>
          )}

          {activeTab.refreshPending && (
            <Notice tone="neutral">
              <Spinner label="Save confirmed remotely. Refreshing write authority…" />
            </Notice>
          )}

          {activeTab.reloadPending && (
            <Notice tone="neutral">
              <Spinner label="Reloading remote file content and authority…" />
            </Notice>
          )}

          {activeTab.disconnected && !activeTab.editError && (
            <Notice>
              {activeTab.editable
                ? 'Disconnected session. Local edits are preserved read-only; reconnect to reload before saving.'
                : 'Disconnected read-only snapshot. Reconnect and reopen the file from Files to refresh its contents.'}
            </Notice>
          )}

          {effectiveViewMode === 'diff' && (
            <DiffModeToolbar
              scope="live"
              layoutMode={diffLayout}
              effectiveLayout={effectiveDiffLayout}
              hideUnchanged={hideUnchangedRegions}
              snapshot={activeDiffSnapshot}
              editableModified={canEditBufferNow}
              onChangeLayout={setDiffLayout}
              onToggleHideUnchanged={() => setHideUnchangedRegions((current) => !current)}
              onPrevChange={() => {
                diffViewerRef.current?.goToPreviousChange();
              }}
              onNextChange={() => {
                diffViewerRef.current?.goToNextChange();
              }}
            />
          )}

          <div className="readonly-viewer-frame">
            {effectiveViewMode === 'recovery' && activeTab.conflictRecovery ? (
              <ConflictRecoveryView
                tab={activeTab}
                recovery={activeTab.conflictRecovery}
                hostConnected={hostConnected}
                closeFrozen={closeFrozen}
                busy={activeBusy}
                fontSize={fontSize}
                wordWrap={wordWrap}
                onApplyRecovery={handleApplyConflictRecovery}
                onCancelRecovery={handleCancelConflictRecovery}
                onReacquireRemote={handleStartConflictRecovery}
                onUpdateDraft={updateRecoveryDraftHandler ?? undefined}
              />
            ) : effectiveViewMode === 'history' ? (
              <div className="session-history-shell" data-testid="session-history-shell">
                <aside className="session-history-sidebar" aria-label="Session version history">
                  <div className="session-history-sidebar-header">
                    <strong>Session History</strong>
                    <span className="session-history-budget" data-testid="session-history-budget">
                      {activeHistoryVersions.length} / {activeHistoryBudget.maxVersionsPerDocument}{' '}
                      versions · {formatHistoryBytes(activeHistoryBudget.totalPayloadBytes)} / 20 MiB
                    </span>
                  </div>
                  {activeHistoryVersions.length === 0 ? (
                    <div className="session-history-empty" data-testid="session-history-empty">
                      No historical versions captured in this session yet.
                    </div>
                  ) : (
                    <div
                      className="session-history-list"
                      data-testid="session-history-list"
                      role="listbox"
                      aria-label="Document version snapshots"
                    >
                      {activeHistoryVersions.map((version, index) => {
                        const isSelected = selectedHistoryVersion?.versionId === version.versionId;
                        return (
                          <button
                            key={version.versionId}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            data-testid={`history-version-item-${version.versionId}`}
                            data-provenance={version.provenance}
                            data-sequence={version.sequence}
                            className={`session-history-item ${isSelected ? 'is-selected' : ''}`}
                            onClick={() =>
                              setSelectedHistorySelection({
                                docId: activeTab.id,
                                versionId: version.versionId,
                              })
                            }
                          >
                            <div className="session-history-item-top">
                              <span className="session-history-seq">
                                #{version.sequence}
                                {index === 0 ? ' (Latest)' : ''}
                              </span>
                              <span
                                className={`history-provenance-pill history-provenance--${version.provenance}`}
                                data-testid={`history-provenance-${version.versionId}`}
                              >
                                {formatProvenanceLabel(version.provenance)}
                              </span>
                            </div>
                            <div className="session-history-item-label">{version.label}</div>
                            <div className="session-history-item-meta">
                              <span>{new Date(version.capturedAt).toLocaleTimeString()}</span>
                              <span>·</span>
                              <span>{formatHistoryBytes(version.payloadBytes)}</span>
                              <span>·</span>
                              <span>
                                {version.newline === 'crLf' ? 'CRLF' : 'LF'}
                                {version.bom ? ' BOM' : ''}
                                {version.hasTrailingNewline ? '' : ' (No EOF NL)'}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </aside>
                <div className="session-history-inspector" data-testid="session-history-inspector">
                  {selectedHistoryVersion ? (
                    <>
                      <div className="session-history-toolbar">
                        <div
                          className="view-mode-switch"
                          role="group"
                          aria-label="Historical inspection mode"
                        >
                          <Button
                            aria-pressed={historyInspectorMode === 'preview'}
                            onClick={() => setHistoryInspectorMode('preview')}
                          >
                            Preview
                          </Button>
                          <Button
                            aria-pressed={historyInspectorMode === 'compare'}
                            onClick={() => setHistoryInspectorMode('compare')}
                          >
                            Compare with buffer
                          </Button>
                        </div>
                        <div className="session-history-toolbar-meta">
                          <span className="diff-flag-pill" data-testid="history-readonly-badge">
                            {historyInspectorMode === 'preview'
                              ? 'Preview: Read-only'
                              : 'Compare: Read-only'}
                          </span>
                          {targetEncodingDiffers && projectedRestoreMetrics && (
                            <span
                              className="diff-flag-pill"
                              data-testid="history-projected-encoding"
                              title="Restoration preserves the active tab encoding without rewriting line endings or BOM"
                            >
                              Captured: {selectedHistoryVersion.newline === 'crLf' ? 'CRLF' : 'LF'}
                              {selectedHistoryVersion.bom ? ' BOM' : ''} (
                              {formatHistoryBytes(selectedHistoryVersion.encodedBytes)}) · Restores
                              as: {activeTab.newline === 'crLf' ? 'CRLF' : 'LF'}
                              {activeTab.bom ? ' BOM' : ''} (
                              {formatHistoryBytes(projectedRestoreMetrics.encodedBytes)})
                            </span>
                          )}
                          {projectedRestoreMetrics?.exceedsPayloadCap && (
                            <span
                              className="diff-stat-pill diff-stat-pill--warning"
                              data-testid="history-save-cap-warning"
                            >
                              Exceeds 1 MiB remote save limit under{' '}
                              {activeTab.newline === 'crLf' ? 'CRLF' : 'LF'}
                              {activeTab.bom ? '+BOM' : ''} (
                              {formatHistoryBytes(projectedRestoreMetrics.encodedBytes)})
                            </span>
                          )}
                          <Button
                            variant="primary"
                            disabled={!canRestoreSelectedHistory}
                            data-testid="history-restore-button"
                            title="Copy this snapshot into the local editable buffer without saving remotely"
                            onClick={handleRestoreSelectedHistory}
                          >
                            Restore to buffer
                          </Button>
                        </div>
                      </div>

                      {historyInspectorMode === 'compare' && (
                        <DiffModeToolbar
                          scope="history-compare"
                          layoutMode={historyCompareLayout}
                          effectiveLayout={effectiveHistoryCompareLayout}
                          hideUnchanged={historyCompareHideUnchanged}
                          snapshot={activeHistoryCompareDiffSnapshot}
                          editableModified={false}
                          onChangeLayout={setHistoryCompareLayout}
                          onToggleHideUnchanged={() =>
                            setHistoryCompareHideUnchanged((current) => !current)
                          }
                          onPrevChange={() => {
                            historyDiffRef.current?.goToPreviousChange();
                          }}
                          onNextChange={() => {
                            historyDiffRef.current?.goToNextChange();
                          }}
                        />
                      )}

                      <div className="session-history-surface-frame">
                        {historyInspectorMode === 'compare' ? (
                          <Suspense fallback={<Spinner label="Loading history diff viewer…" />}>
                            <LazyMonacoDiffSurface
                              mode="history-compare"
                              documentId={`history-compare-${activeTab.id}-${selectedHistoryVersion.versionId}`}
                              originalText={selectedHistoryVersion.text}
                              modifiedText={activeTab.editable ? activeTab.draftText : activeTab.text}
                              languageId={activeTab.languageId}
                              fontSize={fontSize}
                              wordWrap={wordWrap}
                              visible={visible}
                              ariaLabel={`Read-only historical diff for ${basenameDisplay(activeTab.displayName)}`}
                              diffRef={historyDiffRef}
                              editable={false}
                              newline={activeTab.newline}
                              bom={activeTab.bom}
                              layoutMode={historyCompareLayout}
                              hideUnchangedRegions={historyCompareHideUnchanged}
                              onEffectiveLayoutChange={setEffectiveHistoryCompareLayout}
                              onDiffStateChange={(snapshot) => {
                                if (activeHistoryCompareKey) {
                                  setHistoryCompareDiffSnapshotState({
                                    compareKey: activeHistoryCompareKey,
                                    snapshot,
                                  });
                                }
                              }}
                            />
                          </Suspense>
                        ) : (
                          <Suspense fallback={<Spinner label="Loading history preview…" />}>
                            <LazyMonacoHistoryPreviewSurface
                              versionId={selectedHistoryVersion.versionId}
                              text={selectedHistoryVersion.text}
                              languageId={activeTab.languageId}
                              fontSize={fontSize}
                              wordWrap={wordWrap}
                              ariaLabel={`Read-only historical snapshot preview for ${basenameDisplay(activeTab.displayName)}`}
                            />
                          </Suspense>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="session-history-empty">
                      Select a captured session version to inspect or restore locally.
                    </div>
                  )}
                </div>
              </div>
            ) : effectiveViewMode === 'diff' ? (
              <Suspense fallback={<Spinner label="Loading Monaco diff viewer…" />}>
                <LazyMonacoDiffSurface
                  mode="live"
                  documentId={activeTab.id}
                  originalText={activeTab.baselineText}
                  modifiedText={activeTab.editable ? activeTab.draftText : activeTab.text}
                  languageId={activeTab.languageId}
                  fontSize={fontSize}
                  wordWrap={wordWrap}
                  visible={visible}
                  ariaLabel={`${activeTab.editable ? 'Editable diff view for' : 'Read-only diff view of'} ${basenameDisplay(activeTab.displayName)}`}
                  diffRef={diffViewerRef}
                  editable={canEditBufferNow}
                  modelRevision={activeTab.modelRevision}
                  newline={activeTab.newline}
                  bom={activeTab.bom}
                  layoutMode={diffLayout}
                  hideUnchangedRegions={hideUnchangedRegions}
                  onEffectiveLayoutChange={setEffectiveDiffLayout}
                  onDiffStateChange={(snapshot) =>
                    setDiffSnapshotState({ docId: activeTab.id, snapshot })
                  }
                  onCursorChange={setCursorPos}
                  onContentChange={
                    onBufferChange && activeTab.editable
                      ? (nextLfText, _altVer, undoRedo) =>
                          onBufferChange(activeTab.id, nextLfText, undoRedo)
                      : undefined
                  }
                  onSaveShortcut={() => {
                    if (canPrepareSaveNow && activeTab && onPrepareSave) {
                      void onPrepareSave(activeTab.id);
                    }
                  }}
                  onBufferGuardRejected={(reason) => setGuardNotice(reason)}
                  onUndoHistoryCompacted={(reason) => setCompactionNotice(reason)}
                />
              </Suspense>
            ) : (
              <Suspense fallback={<Spinner label="Loading Monaco viewer…" />}>
                <LazyMonacoViewerSurface
                  documentId={activeTab.id}
                  text={activeTab.editable ? activeTab.draftText : activeTab.text}
                  languageId={activeTab.languageId}
                  fontSize={fontSize}
                  wordWrap={wordWrap}
                  visible={visible}
                  ariaLabel={`${activeTab.editable ? 'Editable Monaco buffer for' : 'Read-only view of'} ${basenameDisplay(activeTab.displayName)}`}
                  viewerRef={viewerRef}
                  editable={canEditBufferNow}
                  modelRevision={activeTab.modelRevision}
                  newline={activeTab.newline}
                  bom={activeTab.bom}
                  onCursorChange={setCursorPos}
                  onContentChange={
                    onBufferChange && activeTab.editable
                      ? (nextLfText, _altVer, undoRedo) =>
                          onBufferChange(activeTab.id, nextLfText, undoRedo)
                      : undefined
                  }
                  onSaveShortcut={() => {
                    if (canPrepareSaveNow && activeTab && onPrepareSave) {
                      void onPrepareSave(activeTab.id);
                    }
                  }}
                  onBufferGuardRejected={(reason) => setGuardNotice(reason)}
                  onUndoHistoryCompacted={(reason) => setCompactionNotice(reason)}
                />
              </Suspense>
            )}
          </div>
        </>
      )}

      {pendingApproval && pendingApprovalTab && onApproveSave && onCancelSaveApproval && (
        <Modal
          title="Approve remote text save"
          wide
          onClose={() => {
            setSaveAndCloseIntent(null);
            void onCancelSaveApproval(pendingApprovalTab.id);
          }}
        >
          <div className="save-review-diff-shell" data-testid="save-review-modal-body">
            {activeTab && pendingApprovalTab.id !== activeTab.id && (
              <div data-testid="background-tab-approval-indicator">
                <Notice tone="neutral">
                  Save approval belongs to{' '}
                  <strong>{basenameDisplay(pendingApprovalTab.displayName)}</strong> (
                  <code className="mono">{pendingApprovalTab.path}</code>). Your selected tab (
                  <strong>{basenameDisplay(activeTab.displayName)}</strong>) remains unchanged.
                </Notice>
              </div>
            )}
            <p className="dialog-description">
              Host: <strong>{hostDisplayName}</strong> · Target path:{' '}
              <code className="mono">{pendingApprovalTab.path}</code>
            </p>
            <dl className="properties">
              <dt>Operation</dt>
              <dd>Safe-save remote text replace ({pendingApproval.plan.risk} risk)</dd>
              <dt>Revision validation</dt>
              <dd>
                Valid against opened baseline ({pendingApprovalTab.originalBytes} B remote →{' '}
                {pendingApproval.plan.items[0]?.sizeBytes ?? '0'} B new)
              </dd>
              <dt>Encoding &amp; newlines</dt>
              <dd data-testid="save-review-encoding-meta">
                UTF-8 · {reviewBom ? 'BOM preserved' : 'No BOM'} ·{' '}
                {reviewNewline === 'crLf' ? 'CRLF' : 'LF'}
                {reviewEncoding?.trailingNewlineChanged
                  ? reviewEncoding.modifiedHasTrailingNewline
                    ? ' · Trailing newline added'
                    : ' · Trailing newline removed'
                  : reviewEncoding?.modifiedHasTrailingNewline
                    ? ' · Trailing newline preserved'
                    : ' · No trailing newline'}
              </dd>
              <dt>Plan expiration</dt>
              <dd>{new Date(pendingApproval.plan.expiresAt).toLocaleTimeString()}</dd>
            </dl>

            <DiffModeToolbar
              scope="review"
              layoutMode={reviewLayout}
              effectiveLayout={effectiveReviewLayout}
              hideUnchanged={reviewHideUnchanged}
              snapshot={activeReviewDiffSnapshot}
              editableModified={false}
              onChangeLayout={setReviewLayout}
              onToggleHideUnchanged={() => setReviewHideUnchanged((current) => !current)}
              onPrevChange={() => {
                reviewDiffRef.current?.goToPreviousChange();
              }}
              onNextChange={() => {
                reviewDiffRef.current?.goToNextChange();
              }}
            />

            <div className="save-review-diff-frame">
              <Suspense fallback={<Spinner label="Loading save review diff…" />}>
                <LazyMonacoDiffSurface
                  mode="review"
                  documentId={`save-review-${pendingApproval.plan.id}`}
                  originalText={reviewBaselineText}
                  modifiedText={reviewSnapshotText}
                  languageId={pendingApprovalTab.languageId}
                  fontSize={fontSize}
                  wordWrap={wordWrap}
                  ariaLabel={`Frozen snapshot diff for ${basenameDisplay(pendingApprovalTab.displayName)}`}
                  diffRef={reviewDiffRef}
                  editable={false}
                  newline={reviewNewline}
                  bom={reviewBom}
                  layoutMode={reviewLayout}
                  hideUnchangedRegions={reviewHideUnchanged}
                  onEffectiveLayoutChange={setEffectiveReviewLayout}
                  onDiffStateChange={(snapshot) =>
                    setReviewDiffSnapshotState({ planId: pendingApproval.plan.id, snapshot })
                  }
                />
              </Suspense>
            </div>

            <Notice tone="neutral">
              SFTP v3 safe-save replaces file content atomically where supported; remote permissions, ownership (UID/GID), ACLs/xattrs, and timestamps depend on remote server behavior. Concurrent edits made after approval remain local and will not alter this approved snapshot.
            </Notice>
            {saveAndCloseIntent?.tabId === pendingApprovalTab.id && (
              <p className="dialog-description">
                Save and close requested: this tab will close only after confirmed settlement.
              </p>
            )}
            <div className="modal-actions">
              <Button
                onClick={() => {
                  setSaveAndCloseIntent(null);
                  void onCancelSaveApproval(pendingApprovalTab.id);
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setSaveAndCloseIntent((current) =>
                    current &&
                    current.phase === 'preparing' &&
                    current.tabId === pendingApprovalTab.id &&
                    current.baselineBufferGeneration === pendingApproval.bufferGeneration
                      ? {
                          phase: 'executing',
                          tabId: pendingApprovalTab.id,
                          approvedBufferGeneration: pendingApproval.bufferGeneration,
                          approvedSnapshotText: pendingApproval.snapshotText,
                          authorityDocumentId: pendingApprovalTab.editDocumentId,
                          initialLastSaveOpId: current.initialLastSaveOpId,
                        }
                      : null,
                  );
                  void onApproveSave(pendingApprovalTab.id);
                }}
              >
                Approve and Save
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {confirmDialog && (
        <Modal
          title={
            confirmDialog.type === 'closeTab' && liveConfirmTab
              ? liveConfirmTab.editState === 'outcomeUnknown' ||
                liveConfirmTab.lastSaveOutcome === 'outcomeUnknown'
                ? 'Close document with uncertain save outcome?'
                : 'Discard unsaved changes?'
              : confirmDialog.type === 'closeAll'
                ? 'Close all open editor tabs?'
                : confirmDialog.type === 'reload'
                  ? 'Reload remote file?'
                  : 'Discard local edits?'
          }
          onClose={closeConfirmDialog}
        >
          {confirmDialog.type === 'closeTab' && liveConfirmTab && (
            <>
              {liveConfirmTab.editState === 'outcomeUnknown' ||
              liveConfirmTab.lastSaveOutcome === 'outcomeUnknown' ? (
                <p className="dialog-description">
                  The outcome of the previous remote save for{' '}
                  <code className="mono">{liveConfirmTab.path}</code> could not be confirmed.
                  Closing this tab discards the local buffer without proving whether the remote file
                  was modified; destination fencing remains active while this session lives.
                </p>
              ) : (
                <p className="dialog-description">
                  <code className="mono">{liveConfirmTab.path}</code> has unsaved local edits
                  that will be lost if you close this tab without saving.
                </p>
              )}
              <div className="modal-actions">
                <Button onClick={closeConfirmDialog}>Keep editing</Button>
                {onPrepareSave &&
                  liveConfirmTab.editable &&
                  liveConfirmTab.dirty &&
                  !liveConfirmTab.disconnected &&
                  hostConnected &&
                  !liveConfirmTab.staleRevision &&
                  liveConfirmTab.editState !== 'outcomeUnknown' &&
                  liveConfirmTab.lastSaveOutcome !== 'outcomeUnknown' && (
                    <Button
                      variant="primary"
                      onClick={() => {
                        const targetTab = liveConfirmTab;
                        closeConfirmDialog();
                        setSaveAndCloseIntent({
                          phase: 'preparing',
                          tabId: targetTab.id,
                          baselineBufferGeneration: targetTab.bufferGeneration,
                          authorityDocumentId: targetTab.editDocumentId,
                          initialLastSaveOpId: targetTab.lastSettledSave?.saveOpId ?? 0,
                        });
                        void onPrepareSave(targetTab.id);
                      }}
                    >
                      Save and close…
                    </Button>
                  )}
                <Button
                  variant="danger"
                  onClick={() => {
                    const id = liveConfirmTab.id;
                    closeConfirmDialog();
                    if (onConfirmForceCloseTab) onConfirmForceCloseTab(id);
                    else onCloseTab(id);
                  }}
                >
                  Discard and close
                </Button>
              </div>
            </>
          )}

          {confirmDialog.type === 'closeAll' && (
            <>
              <p className="dialog-description">
                One or more open documents on <strong>{hostDisplayName}</strong> have unsaved edits
                or uncertain save outcomes. Closing all tabs discards retained local buffers without
                saving or settling remote state.
              </p>
              <div className="modal-actions">
                <Button onClick={closeConfirmDialog}>Keep editing</Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    closeConfirmDialog();
                    if (onConfirmForceCloseHostTabs) onConfirmForceCloseHostTabs();
                    else onCloseAllHostTabs();
                  }}
                >
                  Discard all and close
                </Button>
              </div>
            </>
          )}

          {confirmDialog.type === 'reload' && liveConfirmTab && (
            <>
              <p className="dialog-description">
                Reloading <code className="mono">{liveConfirmTab.path}</code> fetches fresh
                remote content and discards local edits
                {liveConfirmTab.editState === 'outcomeUnknown' ||
                liveConfirmTab.lastSaveOutcome === 'outcomeUnknown'
                  ? ' without proving earlier remote save settlement'
                  : ''}
                .
              </p>
              {(!hostConnected || liveConfirmTab.disconnected) && (
                <Notice tone="warning">
                  Host disconnected. Reconnect before reloading from remote; your local draft is preserved.
                </Notice>
              )}
              <div className="modal-actions">
                <Button onClick={closeConfirmDialog}>Keep editing</Button>
                <Button
                  variant="danger"
                  disabled={!hostConnected || liveConfirmTab.disconnected}
                  onClick={() => {
                    const id = liveConfirmTab.id;
                    closeConfirmDialog();
                    if (onReloadDocument) {
                      void onReloadDocument(id, { allowDirtyDiscard: true });
                    }
                  }}
                >
                  Discard and reload
                </Button>
              </div>
            </>
          )}

          {confirmDialog.type === 'discardChanges' && liveConfirmTab && (
            <>
              <p className="dialog-description">
                Revert local edits in <code className="mono">{liveConfirmTab.path}</code> back
                to the last confirmed baseline?
              </p>
              <div className="modal-actions">
                <Button onClick={closeConfirmDialog}>Keep editing</Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    const id = liveConfirmTab.id;
                    closeConfirmDialog();
                    if (onDiscardChanges) {
                      void onDiscardChanges(id);
                    }
                  }}
                >
                  Discard changes
                </Button>
              </div>
            </>
          )}
        </Modal>
      )}
    </section>
  );
}
