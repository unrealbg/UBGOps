import { useCallback, useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import type { TextNewline } from '@ubgops/protocol';
import {
  createInitialDiffSnapshot,
  evaluateDiffComputationResult,
  type DiffComputationSnapshot,
  type DiffLayoutMode,
} from './diffMetrics';
import {
  attachCodeEditorGuard,
  attachStrictReadOnlyDomGuards,
  isModelDisposed,
  validateDiffPaneDomIsolation,
  type AttachedCodeEditorGuard,
} from './editableModelGuard';
import {
  UBGOPS_MONACO_THEME,
  createEphemeralDiffModel,
  disposeEphemeralDiffModel,
  disposeReadOnlyModel,
  ensureMonacoConfigured,
  getModelValueLf,
  monaco,
} from './monacoSetup';
import type { MonacoViewerHandle } from './MonacoViewerSurface';
import { registerReadOnlyModelDisposer } from './ReadOnlyEditorRegistry';

export interface MonacoDiffHandle extends MonacoViewerHandle {
  goToNextChange: () => boolean;
  goToPreviousChange: () => boolean;
  getDiffSnapshot: () => DiffComputationSnapshot;
}

export interface MonacoDiffSurfaceProps {
  mode: 'live' | 'review' | 'history-compare';
  documentId: string;
  originalText: string;
  modifiedText: string;
  languageId: string;
  fontSize: number;
  wordWrap: 'off' | 'on';
  ariaLabel: string;
  visible?: boolean;
  diffRef?: Ref<MonacoDiffHandle>;
  editable?: boolean;
  modelRevision?: number;
  newline?: TextNewline;
  bom?: boolean;
  layoutMode?: DiffLayoutMode;
  hideUnchangedRegions?: boolean;
  narrowBreakpoint?: number;
  diffTimeoutMs?: number;
  onEffectiveLayoutChange?: (effectiveLayout: DiffLayoutMode) => void;
  onDiffStateChange?: (snapshot: DiffComputationSnapshot) => void;
  onContentChange?: (
    valueLf: string,
    alternativeVersionId: number,
    undoRedo: { canUndo: boolean; canRedo: boolean },
  ) => void;
  onCursorChange?: (position: { lineNumber: number; column: number }) => void;
  onSaveShortcut?: () => void;
  onBufferGuardRejected?: (reason: string) => void;
  onUndoHistoryCompacted?: (reason: string) => void;
}

const DEFAULT_DIFF_TIMEOUT_MS = 5_000;
const LIVE_NARROW_BREAKPOINT = 860;
const REVIEW_NARROW_BREAKPOINT = 640;

export default function MonacoDiffSurface({
  mode,
  documentId,
  originalText,
  modifiedText,
  languageId,
  fontSize,
  wordWrap,
  ariaLabel,
  visible = true,
  diffRef,
  editable = false,
  modelRevision = 0,
  newline = 'lf',
  bom = false,
  layoutMode = 'side-by-side',
  hideUnchangedRegions = false,
  narrowBreakpoint,
  diffTimeoutMs = DEFAULT_DIFF_TIMEOUT_MS,
  onEffectiveLayoutChange,
  onDiffStateChange,
  onContentChange,
  onCursorChange,
  onSaveShortcut,
  onBufferGuardRejected,
  onUndoHistoryCompacted,
}: MonacoDiffSurfaceProps) {
  const effectiveBreakpoint =
    narrowBreakpoint ?? (mode === 'review' ? REVIEW_NARROW_BREAKPOINT : LIVE_NARROW_BREAKPOINT);
  const canEditModified = mode === 'live' && editable;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const diffViewModelRef = useRef<monaco.editor.IDiffEditorViewModel | null>(null);
  const paneIsolationFailedRef = useRef(false);
  const liveGuardRef = useRef<AttachedCodeEditorGuard | null>(null);
  const originalModelRef = useRef<monaco.editor.ITextModel | null>(null);
  const boundOriginalTextRef = useRef<string | null>(null);
  const boundOriginalLangRef = useRef<string | null>(null);
  const boundOriginalModeRef = useRef<'live' | 'review' | 'history-compare' | null>(null);
  const reviewModifiedModelRef = useRef<monaco.editor.ITextModel | null>(null);
  const attachedModifiedModelRef = useRef<monaco.editor.ITextModel | null>(null);
  const diffEpochRef = useRef(0);
  const watchdogTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const snapshotRef = useRef<DiffComputationSnapshot>(createInitialDiffSnapshot('idle', false));

  const latestPropsRef = useRef({
    documentId,
    mode,
    canEditModified,
    newline,
    bom,
    layoutMode,
    effectiveBreakpoint,
    diffTimeoutMs,
    onEffectiveLayoutChange,
    onDiffStateChange,
    onContentChange,
    onCursorChange,
    onSaveShortcut,
    onBufferGuardRejected,
    onUndoHistoryCompacted,
  });

  const clearWatchdog = useCallback(() => {
    if (watchdogTimerRef.current !== null) {
      window.clearTimeout(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
  }, []);

  const publishSnapshot = useCallback((next: DiffComputationSnapshot) => {
    snapshotRef.current = next;
    latestPropsRef.current.onDiffStateChange?.(next);
  }, []);

  const scheduleDiffComputationTracking = useCallback(
    (expectedOriginalLf: string, expectedModifiedLf: string) => {
      diffEpochRef.current += 1;
      const epoch = diffEpochRef.current;
      clearWatchdog();
      publishSnapshot(createInitialDiffSnapshot('computing', expectedOriginalLf !== expectedModifiedLf));

      const timeoutWindow = Math.max(100, latestPropsRef.current.diffTimeoutMs) + 250;
      watchdogTimerRef.current = window.setTimeout(() => {
        watchdogTimerRef.current = null;
        if (!mountedRef.current || diffEpochRef.current !== epoch) {
          return;
        }
        const orig = originalModelRef.current;
        const mod = attachedModifiedModelRef.current;
        const currentOriginalLf =
          orig && !isModelDisposed(orig) ? getModelValueLf(orig) : expectedOriginalLf;
        const currentModifiedLf =
          mod && !isModelDisposed(mod) ? getModelValueLf(mod) : expectedModifiedLf;
        publishSnapshot(
          evaluateDiffComputationResult({
            originalLf: currentOriginalLf,
            modifiedLf: currentModifiedLf,
            lineChanges: diffEditorRef.current?.getLineChanges() ?? null,
            quitEarly: true,
            timedOut: true,
            errorReason: null,
          }),
        );
      }, timeoutWindow);

      return epoch;
    },
    [clearWatchdog, publishSnapshot],
  );

  useEffect(() => {
    latestPropsRef.current = {
      documentId,
      mode,
      canEditModified,
      newline,
      bom,
      layoutMode,
      effectiveBreakpoint,
      diffTimeoutMs,
      onEffectiveLayoutChange,
      onDiffStateChange,
      onContentChange,
      onCursorChange,
      onSaveShortcut,
      onBufferGuardRejected,
      onUndoHistoryCompacted,
    };
    liveGuardRef.current?.updateCallbacks({
      documentId,
      editable: canEditModified && !paneIsolationFailedRef.current,
      newline,
      bom,
      onContentChange,
      onCursorChange,
      onSaveShortcut,
      onBufferGuardRejected,
      onUndoHistoryCompacted,
      onAfterModelMutated: () => {
        if (latestPropsRef.current.documentId !== documentId) {
          return;
        }
        const orig = originalModelRef.current;
        const mod = attachedModifiedModelRef.current;
        if (orig && mod && !isModelDisposed(orig) && !isModelDisposed(mod)) {
          scheduleDiffComputationTracking(getModelValueLf(orig), getModelValueLf(mod));
        }
      },
    });
  });

  useImperativeHandle(
    diffRef,
    () => ({
      openFind: () => {
        void diffEditorRef.current?.getModifiedEditor().getAction('actions.find')?.run();
      },
      openReplace: () => {
        if (!latestPropsRef.current.canEditModified || paneIsolationFailedRef.current) return;
        void diffEditorRef.current
          ?.getModifiedEditor()
          .getAction('editor.action.startFindReplaceAction')
          ?.run();
      },
      focusEditor: () => {
        diffEditorRef.current?.getModifiedEditor().focus();
      },
      undo: () => {
        if (!latestPropsRef.current.canEditModified || paneIsolationFailedRef.current) return false;
        return liveGuardRef.current?.undo() ?? false;
      },
      redo: () => {
        if (!latestPropsRef.current.canEditModified || paneIsolationFailedRef.current) return false;
        return liveGuardRef.current?.redo() ?? false;
      },
      compactUndoHistory: () => {
        if (!latestPropsRef.current.canEditModified || paneIsolationFailedRef.current) return false;
        return (
          liveGuardRef.current?.compactActiveModelUndo(
            'Undo history was compacted explicitly while preserving your current buffer.',
          ) ?? false
        );
      },
      getValueLf: () => {
        if (latestPropsRef.current.mode === 'live') {
          return liveGuardRef.current?.getValueLf() ?? null;
        }
        const reviewMod = reviewModifiedModelRef.current;
        return reviewMod && !isModelDisposed(reviewMod) ? getModelValueLf(reviewMod) : null;
      },
      getAlternativeVersionId: () => {
        if (latestPropsRef.current.mode === 'live') {
          return liveGuardRef.current?.getAlternativeVersionId() ?? null;
        }
        return null;
      },
      saveViewState: () => {
        if (latestPropsRef.current.mode === 'live') {
          return liveGuardRef.current?.saveViewStateSnapshot() ?? null;
        }
        return null;
      },
      goToNextChange: () => {
        const diffEditor = diffEditorRef.current;
        const snap = snapshotRef.current;
        if (!diffEditor || !snap.hasChanges || snap.status === 'computing') return false;
        diffEditor.goToDiff('next');
        return true;
      },
      goToPreviousChange: () => {
        const diffEditor = diffEditorRef.current;
        const snap = snapshotRef.current;
        if (!diffEditor || !snap.hasChanges || snap.status === 'computing') return false;
        diffEditor.goToDiff('previous');
        return true;
      },
      getDiffSnapshot: () => snapshotRef.current,
    }),
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    const container = containerRef.current;
    if (!container) return;

    ensureMonacoConfigured();
    registerReadOnlyModelDisposer(disposeReadOnlyModel);

    const diffEditor = monaco.editor.createDiffEditor(container, {
      theme: UBGOPS_MONACO_THEME,
      readOnly: !latestPropsRef.current.canEditModified,
      originalEditable: false,
      renderSideBySide: latestPropsRef.current.layoutMode === 'side-by-side',
      useInlineViewWhenSpaceIsLimited: latestPropsRef.current.layoutMode === 'side-by-side',
      renderSideBySideInlineBreakpoint: latestPropsRef.current.effectiveBreakpoint,
      ignoreTrimWhitespace: false,
      maxComputationTime: latestPropsRef.current.diffTimeoutMs,
      renderOverviewRuler: true,
      renderIndicators: true,
      renderMarginRevertIcon: false,
      renderGutterMenu: false,
      hideUnchangedRegions: {
        enabled: hideUnchangedRegions,
        revealLineCount: 20,
        minimumLineCount: 4,
        contextLineCount: 3,
      },
      links: false,
      minimap: { enabled: false },
      lineNumbers: 'on',
      folding: true,
      matchBrackets: 'always',
      automaticLayout: false,
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      hover: { enabled: 'off' },
      quickSuggestions: false,
      parameterHints: { enabled: false },
      codeLens: false,
      inlayHints: { enabled: 'off' },
      dragAndDrop: false,
      fontSize,
      wordWrap,
      ariaLabel,
    });
    diffEditorRef.current = diffEditor;

    const originalEditor = diffEditor.getOriginalEditor();
    const modifiedEditor = diffEditor.getModifiedEditor();
    originalEditor.updateOptions({
      readOnly: true,
      domReadOnly: true,
      links: false,
      hover: { enabled: 'off' },
    });
    modifiedEditor.updateOptions({
      readOnly: !latestPropsRef.current.canEditModified,
      domReadOnly: !latestPropsRef.current.canEditModified,
      links: false,
      hover: { enabled: 'off' },
    });

    const resolvePaneContainerDom = (editor: monaco.editor.ICodeEditor): HTMLElement | null => {
      const candidate =
        typeof (editor as { getContainerDomNode?: () => HTMLElement }).getContainerDomNode ===
        'function'
          ? (editor as { getContainerDomNode: () => HTMLElement }).getContainerDomNode()
          : null;
      return candidate ?? editor.getDomNode();
    };

    const originalDom = resolvePaneContainerDom(originalEditor);
    const modifiedDom = resolvePaneContainerDom(modifiedEditor);
    const paneIsolation = validateDiffPaneDomIsolation(container, originalDom, modifiedDom);
    paneIsolationFailedRef.current = !paneIsolation.isolated;
    container.setAttribute(
      'data-pane-isolation',
      paneIsolation.isolated ? 'verified' : 'failed-closed',
    );

    let detachOriginalReadOnly: () => void;
    let detachModifiedDomReadOnly: (() => void) | null = null;
    const effectiveCanEditOnMount =
      latestPropsRef.current.canEditModified && paneIsolation.isolated;

    if (!paneIsolation.isolated) {
      // Fail-closed: never expose an editable diff comparison surface or attach
      // original-pane blockers indiscriminately without verified separate pane DOMs.
      diffEditor.updateOptions({ readOnly: true, originalEditable: false });
      originalEditor.updateOptions({ readOnly: true, domReadOnly: true });
      modifiedEditor.updateOptions({ readOnly: true, domReadOnly: true });
      detachOriginalReadOnly = attachStrictReadOnlyDomGuards(container, originalEditor);
      if (latestPropsRef.current.mode === 'live') {
        liveGuardRef.current = attachCodeEditorGuard(modifiedEditor, container, {
          documentId: latestPropsRef.current.documentId,
          editable: false,
          newline: latestPropsRef.current.newline,
          bom: latestPropsRef.current.bom,
          onContentChange: latestPropsRef.current.onContentChange,
          onCursorChange: latestPropsRef.current.onCursorChange,
          onSaveShortcut: latestPropsRef.current.onSaveShortcut,
          onBufferGuardRejected: latestPropsRef.current.onBufferGuardRejected,
          onUndoHistoryCompacted: latestPropsRef.current.onUndoHistoryCompacted,
        });
        if (latestPropsRef.current.canEditModified) {
          latestPropsRef.current.onBufferGuardRejected?.(
            `Diff pane DOM isolation could not be verified (${paneIsolation.reason ?? 'unknown'}); comparison view is locked read-only.`,
          );
        }
      } else {
        detachModifiedDomReadOnly = attachStrictReadOnlyDomGuards(null, modifiedEditor);
      }
    } else {
      detachOriginalReadOnly = attachStrictReadOnlyDomGuards(originalDom, originalEditor);
      if (latestPropsRef.current.mode === 'live') {
        const mountedDocId = latestPropsRef.current.documentId;
        liveGuardRef.current = attachCodeEditorGuard(modifiedEditor, modifiedDom!, {
          documentId: mountedDocId,
          editable: effectiveCanEditOnMount,
          newline: latestPropsRef.current.newline,
          bom: latestPropsRef.current.bom,
          onContentChange: latestPropsRef.current.onContentChange,
          onCursorChange: latestPropsRef.current.onCursorChange,
          onSaveShortcut: latestPropsRef.current.onSaveShortcut,
          onBufferGuardRejected: latestPropsRef.current.onBufferGuardRejected,
          onUndoHistoryCompacted: latestPropsRef.current.onUndoHistoryCompacted,
          onAfterModelMutated: () => {
            if (latestPropsRef.current.documentId !== mountedDocId) {
              return;
            }
            const orig = originalModelRef.current;
            const mod = attachedModifiedModelRef.current;
            if (orig && mod && !isModelDisposed(orig) && !isModelDisposed(mod)) {
              scheduleDiffComputationTracking(getModelValueLf(orig), getModelValueLf(mod));
            }
          },
        });
      } else {
        detachModifiedDomReadOnly = attachStrictReadOnlyDomGuards(modifiedDom, modifiedEditor);
      }
    }

    const diffUpdatedDisposable = diffEditor.onDidUpdateDiff(() => {
      if (!mountedRef.current || diffEditorRef.current !== diffEditor) {
        return;
      }
      const bound = diffEditor.getModel();
      const orig = originalModelRef.current;
      const mod = attachedModifiedModelRef.current;
      if (
        !bound ||
        !orig ||
        !mod ||
        bound.original !== orig ||
        bound.modified !== mod ||
        isModelDisposed(orig) ||
        isModelDisposed(mod)
      ) {
        return;
      }
      clearWatchdog();
      const computeResult = (
        diffEditor as {
          getDiffComputationResult?: () => { quitEarly?: boolean } | null;
        }
      ).getDiffComputationResult?.();
      const snapshot = evaluateDiffComputationResult({
        originalLf: getModelValueLf(orig),
        modifiedLf: getModelValueLf(mod),
        lineChanges: diffEditor.getLineChanges(),
        quitEarly: Boolean(computeResult?.quitEarly),
        timedOut: false,
        errorReason: null,
      });
      publishSnapshot(snapshot);
    });

    const emitLayoutMeasurement = () => {
      const width = container.clientWidth;
      const requested = latestPropsRef.current.layoutMode;
      const bp = latestPropsRef.current.effectiveBreakpoint;
      const effective: DiffLayoutMode =
        requested === 'inline' || (width > 0 && width < bp) ? 'inline' : 'side-by-side';
      latestPropsRef.current.onEffectiveLayoutChange?.(effective);
    };

    const syncDiffLayout = () => {
      if (!mountedRef.current || diffEditorRef.current !== diffEditor) return;
      const w = Math.floor(container.clientWidth);
      const h = Math.floor(container.clientHeight);
      if (w > 0 && h > 0) {
        diffEditor.layout({ width: w, height: h });
      } else {
        diffEditor.layout();
      }
      emitLayoutMeasurement();
    };

    const observer = new ResizeObserver(() => {
      syncDiffLayout();
    });
    observer.observe(container);
    syncDiffLayout();
    const rafId = window.requestAnimationFrame(syncDiffLayout);
    const settleTimerId = window.setTimeout(syncDiffLayout, 60);

    return () => {
      mountedRef.current = false;
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimerId);
      diffEpochRef.current += 1;
      clearWatchdog();
      diffUpdatedDisposable.dispose();
      observer.disconnect();
      detachOriginalReadOnly();
      detachModifiedDomReadOnly?.();
      liveGuardRef.current?.dispose();
      liveGuardRef.current = null;
      diffEditorRef.current = null;
      diffEditor.setModel(null);
      // Dispose the owned DiffEditorViewModel synchronously before disposing ephemeral
      // text models so Monaco cancels in-flight worker diff RPCs instead of rejecting.
      diffViewModelRef.current?.dispose();
      diffViewModelRef.current = null;
      diffEditor.dispose();
      paneIsolationFailedRef.current = false;
      disposeEphemeralDiffModel(originalModelRef.current);
      originalModelRef.current = null;
      boundOriginalTextRef.current = null;
      boundOriginalLangRef.current = null;
      boundOriginalModeRef.current = null;
      disposeEphemeralDiffModel(reviewModifiedModelRef.current);
      reviewModifiedModelRef.current = null;
      attachedModifiedModelRef.current = null;
    };
    // DiffEditor instance is created once per mount; option/model updates flow through dedicated effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearWatchdog, publishSnapshot, scheduleDiffComputationTracking]);

  useEffect(() => {
    if (!visible) return;
    const frame = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      const diffEditor = diffEditorRef.current;
      if (!container || !diffEditor || !mountedRef.current) return;
      const w = Math.floor(container.clientWidth);
      const h = Math.floor(container.clientHeight);
      if (w > 0 && h > 0) {
        diffEditor.layout({ width: w, height: h });
      } else {
        diffEditor.layout();
      }
      const requested = latestPropsRef.current.layoutMode;
      const bp = latestPropsRef.current.effectiveBreakpoint;
      const effective: DiffLayoutMode =
        requested === 'inline' || (w > 0 && w < bp) ? 'inline' : 'side-by-side';
      latestPropsRef.current.onEffectiveLayoutChange?.(effective);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [visible]);

  useEffect(() => {
    const diffEditor = diffEditorRef.current;
    if (!diffEditor || !mountedRef.current) return;

    const prevOriginal = originalModelRef.current;
    const prevReviewModified = reviewModifiedModelRef.current;

    const canReuseOriginal =
      prevOriginal !== null &&
      !isModelDisposed(prevOriginal) &&
      boundOriginalModeRef.current === mode &&
      boundOriginalTextRef.current === originalText &&
      boundOriginalLangRef.current === languageId;

    const nextOriginal = canReuseOriginal
      ? prevOriginal
      : createEphemeralDiffModel(
          mode === 'review'
            ? 'review-original'
            : mode === 'history-compare'
              ? 'history-compare-original'
              : 'original',
          originalText,
          languageId,
        );
    originalModelRef.current = nextOriginal;
    boundOriginalModeRef.current = mode;
    boundOriginalTextRef.current = originalText;
    boundOriginalLangRef.current = languageId;

    const effectiveCanEdit = canEditModified && !paneIsolationFailedRef.current;
    let nextModified: monaco.editor.ITextModel;
    let restoredViewState: monaco.editor.ICodeEditorViewState | null = null;
    let modifiedTextChanged: boolean;

    if (mode === 'live') {
      const guard = liveGuardRef.current;
      if (!guard) {
        if (!canReuseOriginal) {
          disposeEphemeralDiffModel(nextOriginal);
          originalModelRef.current = prevOriginal;
        }
        return;
      }
      const prevModified = attachedModifiedModelRef.current;
      const prevModifiedValue =
        prevModified && !isModelDisposed(prevModified) ? getModelValueLf(prevModified) : null;
      const prepared = guard.prepareAuthoritativeModel({
        documentId,
        text: modifiedText,
        languageId,
        modelRevision,
        editable: effectiveCanEdit,
        newline,
        bom,
      });
      nextModified = prepared.model;
      restoredViewState = prepared.viewState;
      reviewModifiedModelRef.current = null;
      modifiedTextChanged =
        prevModified !== nextModified || prevModifiedValue !== getModelValueLf(nextModified);
    } else {
      const canReuseReviewModified =
        prevReviewModified !== null &&
        !isModelDisposed(prevReviewModified) &&
        getModelValueLf(prevReviewModified) === modifiedText &&
        prevReviewModified.getLanguageId() === languageId;
      nextModified = canReuseReviewModified
        ? prevReviewModified
        : createEphemeralDiffModel(
            mode === 'history-compare' ? 'history-compare-modified' : 'review-modified',
            modifiedText,
            languageId,
          );
      reviewModifiedModelRef.current = nextModified;
      modifiedTextChanged = !canReuseReviewModified;
    }

    attachedModifiedModelRef.current = nextModified;
    const currentBound = diffEditor.getModel();
    const bindingChanged =
      !currentBound || currentBound.original !== nextOriginal || currentBound.modified !== nextModified;

    if (bindingChanged || !canReuseOriginal || modifiedTextChanged) {
      scheduleDiffComputationTracking(
        getModelValueLf(nextOriginal),
        getModelValueLf(nextModified),
      );
    }

    if (bindingChanged) {
      const prevViewModel = diffViewModelRef.current;
      const modelPair: monaco.editor.IDiffEditorModel = {
        original: nextOriginal,
        modified: nextModified,
      };
      if (
        typeof (
          diffEditor as {
            createViewModel?: (m: monaco.editor.IDiffEditorModel) => monaco.editor.IDiffEditorViewModel;
          }
        ).createViewModel === 'function'
      ) {
        const nextViewModel = diffEditor.createViewModel(modelPair);
        diffViewModelRef.current = nextViewModel;
        diffEditor.setModel(nextViewModel);
      } else {
        diffViewModelRef.current = null;
        diffEditor.setModel(modelPair);
      }
      // Dispose the superseded view model synchronously before disposing ephemeral text models.
      prevViewModel?.dispose();
      if (mode === 'live') {
        liveGuardRef.current?.restorePreparedViewState(restoredViewState);
      }
      const w = Math.floor(containerRef.current?.clientWidth ?? 0);
      const h = Math.floor(containerRef.current?.clientHeight ?? 0);
      if (w > 0 && h > 0) {
        diffEditor.layout({ width: w, height: h });
      }
    }

    if (mode === 'live') {
      liveGuardRef.current?.syncInitialCursor();
    }

    if (prevOriginal && prevOriginal !== nextOriginal) {
      disposeEphemeralDiffModel(prevOriginal);
    }
    if (prevReviewModified && prevReviewModified !== nextModified) {
      disposeEphemeralDiffModel(prevReviewModified);
    }
  }, [
    mode,
    documentId,
    originalText,
    modifiedText,
    languageId,
    modelRevision,
    canEditModified,
    newline,
    bom,
    scheduleDiffComputationTracking,
  ]);

  useEffect(() => {
    const diffEditor = diffEditorRef.current;
    if (!diffEditor) return;

    const effectiveCanEdit = canEditModified && !paneIsolationFailedRef.current;
    diffEditor.updateOptions({
      readOnly: !effectiveCanEdit,
      originalEditable: false,
      renderSideBySide: layoutMode === 'side-by-side',
      useInlineViewWhenSpaceIsLimited: layoutMode === 'side-by-side',
      renderSideBySideInlineBreakpoint: effectiveBreakpoint,
      ignoreTrimWhitespace: false,
      maxComputationTime: diffTimeoutMs,
      hideUnchangedRegions: {
        enabled: hideUnchangedRegions,
        revealLineCount: 20,
        minimumLineCount: 4,
        contextLineCount: 3,
      },
      fontSize,
      wordWrap,
      ariaLabel,
    });
    diffEditor.getOriginalEditor().updateOptions({
      readOnly: true,
      domReadOnly: true,
    });
    diffEditor.getModifiedEditor().updateOptions({
      readOnly: !effectiveCanEdit,
      domReadOnly: !effectiveCanEdit,
    });

    const width = containerRef.current?.clientWidth ?? 0;
    const effective: DiffLayoutMode =
      layoutMode === 'inline' || (width > 0 && width < effectiveBreakpoint)
        ? 'inline'
        : 'side-by-side';
    latestPropsRef.current.onEffectiveLayoutChange?.(effective);
  }, [
    canEditModified,
    layoutMode,
    hideUnchangedRegions,
    effectiveBreakpoint,
    diffTimeoutMs,
    fontSize,
    wordWrap,
    ariaLabel,
  ]);

  return (
    <div
      ref={containerRef}
      className={`monaco-diff-surface monaco-diff-surface--${mode}`}
      data-testid={
        mode === 'review'
          ? 'monaco-save-review-diff-surface'
          : mode === 'history-compare'
            ? 'monaco-history-compare-diff-surface'
            : 'monaco-diff-surface'
      }
      data-diff-mode={mode}
      data-layout-mode={layoutMode}
    />
  );
}
