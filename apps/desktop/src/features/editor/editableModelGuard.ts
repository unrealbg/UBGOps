import type { TextNewline } from '@ubgops/protocol';
import {
  ensureDocumentModel,
  getModelAlternativeVersionId,
  getModelUndoRedoState,
  getModelValueLf,
  getRetainedDocumentMetadata,
  monaco,
  peekRetainedDocumentMetadata,
  resetModelValueLf,
  sanitizeModelUndoWithValidText,
  saveRetainedViewStateIfLive,
} from './monacoSetup';
import { isApplyingProgrammaticRestore } from './sessionVersionHistory';
import {
  MAX_UNDO_HISTORY_BYTES,
  MAX_UNDO_STEPS,
  isPasteAllowed,
  validateEditableText,
} from './textCodec';

const utf8Encoder = new TextEncoder();

export interface EditableModelGuardCallbacks {
  readonly documentId: string;
  readonly editable: boolean;
  readonly newline: TextNewline;
  readonly bom: boolean;
  readonly onContentChange?: (
    valueLf: string,
    alternativeVersionId: number,
    undoRedo: { canUndo: boolean; canRedo: boolean },
  ) => void;
  readonly onCursorChange?: (position: { lineNumber: number; column: number }) => void;
  readonly onSaveShortcut?: () => void;
  readonly onBufferGuardRejected?: (reason: string) => void;
  readonly onUndoHistoryCompacted?: (reason: string) => void;
  /** Optional hook triggered whenever valid content mutates on the guarded editor. */
  readonly onAfterModelMutated?: () => void;
}

interface PendingDeferredAction {
  timerId: number;
  documentId: string;
  model: monaco.editor.ITextModel;
  modelGeneration: number;
  modelRevision: number | undefined;
  restoreEpoch: number;
  context: EditableModelGuardCallbacks;
  rejectedVersionId?: number;
  preInvalidLf?: string;
}

export function getModelVersionToken(model: monaco.editor.ITextModel): number {
  const versioned = model as { getVersionId?: () => number };
  if (typeof versioned.getVersionId === 'function') {
    return versioned.getVersionId();
  }
  return getModelAlternativeVersionId(model);
}

export function isModelDisposed(model: monaco.editor.ITextModel): boolean {
  const disposable = model as { isDisposed?: () => boolean };
  return typeof disposable.isDisposed === 'function' && disposable.isDisposed();
}

export interface AttachedCodeEditorGuard {
  updateCallbacks: (next: EditableModelGuardCallbacks) => void;
  clearPendingDeferredActions: () => void;
  prepareAuthoritativeModel: (params: {
    documentId: string;
    text: string;
    languageId: string;
    modelRevision: number;
    editable: boolean;
    newline: TextNewline;
    bom: boolean;
  }) => {
    model: monaco.editor.ITextModel;
    modelGeneration: number;
    viewState: monaco.editor.ICodeEditorViewState | null;
  };
  saveCurrentViewState: () => void;
  saveViewStateSnapshot: () => monaco.editor.ICodeEditorViewState | null;
  restorePreparedViewState: (viewState: monaco.editor.ICodeEditorViewState | null) => void;
  compactActiveModelUndo: (reason: string) => boolean;
  undo: () => boolean;
  redo: () => boolean;
  getValueLf: () => string | null;
  getAlternativeVersionId: () => number | null;
  syncInitialCursor: () => void;
  dispose: () => void;
}

/**
 * Attaches UBGOps' single authoritative buffer validation, paste interception,
 * bounded-undo compaction, shortcut, cursor, and view-state lifecycle guards to
 * any Monaco `ICodeEditor` (standalone editor OR modified pane of a diff editor).
 */
export function attachCodeEditorGuard(
  editor: monaco.editor.ICodeEditor,
  pasteHostElement: HTMLElement,
  initialCallbacks: EditableModelGuardCallbacks,
): AttachedCodeEditorGuard {
  let activeContext: EditableModelGuardCallbacks = initialCallbacks;
  let activeDocumentId: string | null = null;
  let activeModel: monaco.editor.ITextModel | null = null;
  let activeModelGeneration: number | null = null;
  let applyingGuard = false;
  let pendingCompaction: PendingDeferredAction | null = null;
  let pendingRevert: PendingDeferredAction | null = null;
  let pendingSanitize: PendingDeferredAction | null = null;

  const clearPendingDeferredActions = () => {
    if (pendingCompaction !== null) {
      window.clearTimeout(pendingCompaction.timerId);
      pendingCompaction = null;
    }
    if (pendingRevert !== null) {
      window.clearTimeout(pendingRevert.timerId);
      pendingRevert = null;
    }
    if (pendingSanitize !== null) {
      window.clearTimeout(pendingSanitize.timerId);
      pendingSanitize = null;
    }
  };

  const compactModelUndoNow = (
    targetDocId: string,
    expectedModel: monaco.editor.ITextModel | null,
    expectedModelGeneration: number | null,
    expectedRevision: number | undefined,
    ctx: EditableModelGuardCallbacks | null,
    reason: string,
    allowCallbacks = true,
  ): boolean => {
    const model = editor.getModel();
    const meta = peekRetainedDocumentMetadata(targetDocId);
    if (
      !model ||
      isModelDisposed(model) ||
      (expectedModel !== null && model !== expectedModel) ||
      activeDocumentId !== targetDocId ||
      !meta ||
      (expectedModelGeneration !== null && meta.modelGeneration !== expectedModelGeneration) ||
      (expectedRevision !== undefined && meta.appliedRevision !== expectedRevision)
    ) {
      return false;
    }
    const currentText = getModelValueLf(model);
    const savedState = editor.saveViewState();
    applyingGuard = true;
    let finalLf: string;
    try {
      resetModelValueLf(model, currentText);
      if (savedState) {
        editor.restoreViewState(savedState);
      }
      finalLf = getModelValueLf(model);
      meta.undoBytes = 0;
      meta.undoSteps = 0;
      meta.lastValidLf = finalLf;
      meta.pendingInvalidRecovery = null;
    } finally {
      applyingGuard = false;
    }
    const callbackCtx = allowCallbacks && ctx && ctx.documentId === targetDocId ? ctx : null;
    if (callbackCtx) {
      callbackCtx.onUndoHistoryCompacted?.(reason);
      callbackCtx.onContentChange?.(
        finalLf,
        getModelAlternativeVersionId(model),
        getModelUndoRedoState(model),
      );
    }
    return true;
  };

  const compactActiveModelUndo = (reason: string): boolean => {
    if (!activeDocumentId || activeContext.documentId !== activeDocumentId) return false;
    clearPendingDeferredActions();
    return compactModelUndoNow(
      activeDocumentId,
      activeModel,
      activeModelGeneration,
      undefined,
      activeContext,
      reason,
      activeContext.editable,
    );
  };

  const scheduleDeferredUndoCompaction = (
    targetDocId: string,
    targetModel: monaco.editor.ITextModel,
    expectedModelGeneration: number,
    expectedRevision: number | undefined,
    scheduledCtx: EditableModelGuardCallbacks,
    reason: string,
  ) => {
    if (scheduledCtx.documentId !== targetDocId) return;
    if (
      pendingCompaction &&
      pendingCompaction.documentId === targetDocId &&
      pendingCompaction.model === targetModel &&
      pendingCompaction.modelGeneration === expectedModelGeneration &&
      pendingCompaction.modelRevision === expectedRevision
    ) {
      pendingCompaction.context = scheduledCtx;
      return;
    }
    if (pendingCompaction !== null) {
      window.clearTimeout(pendingCompaction.timerId);
    }
    const expectedRestoreEpoch = peekRetainedDocumentMetadata(targetDocId)?.restoreEpoch ?? 0;
    const timerId = window.setTimeout(() => {
      const fired = pendingCompaction;
      pendingCompaction = null;
      const metaNow = peekRetainedDocumentMetadata(targetDocId);
      if (
        !fired ||
        fired.documentId !== targetDocId ||
        editor.getModel() !== targetModel ||
        isModelDisposed(targetModel) ||
        activeDocumentId !== targetDocId ||
        activeContext.documentId !== targetDocId ||
        !activeContext.editable ||
        !metaNow ||
        (metaNow.restoreEpoch ?? 0) !== expectedRestoreEpoch
      ) {
        return;
      }
      compactModelUndoNow(
        targetDocId,
        targetModel,
        expectedModelGeneration,
        expectedRevision,
        activeContext,
        reason,
        true,
      );
    }, 0);
    pendingCompaction = {
      timerId,
      documentId: targetDocId,
      model: targetModel,
      modelGeneration: expectedModelGeneration,
      modelRevision: expectedRevision,
      restoreEpoch: expectedRestoreEpoch,
      context: scheduledCtx,
    };
  };

  const scheduleDeferredUndoSanitize = (
    targetDocId: string,
    targetModel: monaco.editor.ITextModel,
    expectedModelGeneration: number,
    expectedRevision: number | undefined,
    preInvalidLf: string,
    scheduledCtx: EditableModelGuardCallbacks,
  ) => {
    if (scheduledCtx.documentId !== targetDocId) return;
    if (pendingSanitize !== null) {
      window.clearTimeout(pendingSanitize.timerId);
      pendingSanitize = null;
    }
    const expectedRestoreEpoch = peekRetainedDocumentMetadata(targetDocId)?.restoreEpoch ?? 0;
    const timerId = window.setTimeout(() => {
      pendingSanitize = null;
      const meta = peekRetainedDocumentMetadata(targetDocId);
      if (
        editor.getModel() !== targetModel ||
        isModelDisposed(targetModel) ||
        activeDocumentId !== targetDocId ||
        activeContext.documentId !== targetDocId ||
        !activeContext.editable ||
        !meta ||
        meta.modelGeneration !== expectedModelGeneration ||
        meta.appliedRevision !== expectedRevision ||
        (meta.restoreEpoch ?? 0) !== expectedRestoreEpoch ||
        meta.pendingInvalidRecovery?.kind !== 'sanitize'
      ) {
        return;
      }
      const docNewline = activeContext.newline;
      const docBom = activeContext.bom;
      const currentValidLf = getModelValueLf(targetModel);
      const validation = validateEditableText(currentValidLf, docNewline, docBom);
      if (!validation.canHoldLocally) {
        return;
      }
      const savedState = editor.saveViewState();
      applyingGuard = true;
      let rejectedMessage: string | null = null;
      let finalLf: string;
      try {
        const sanitizedOk = sanitizeModelUndoWithValidText(targetModel, preInvalidLf, currentValidLf);
        let verifiedLf = getModelValueLf(targetModel);
        let verifiedValid = validateEditableText(verifiedLf, docNewline, docBom);
        if (!sanitizedOk || verifiedLf !== currentValidLf || !verifiedValid.canHoldLocally) {
          resetModelValueLf(targetModel, currentValidLf);
          verifiedLf = getModelValueLf(targetModel);
          verifiedValid = validateEditableText(verifiedLf, docNewline, docBom);
          if (verifiedLf !== currentValidLf || !verifiedValid.canHoldLocally) {
            const fallbackLf = meta.lastValidLf ?? '';
            resetModelValueLf(targetModel, fallbackLf);
            verifiedLf = getModelValueLf(targetModel);
            rejectedMessage =
              'Editor sanitization detected a buffer mismatch and restored the last verified content.';
          }
        }
        if (savedState) {
          editor.restoreViewState(savedState);
        }
        finalLf = verifiedLf;
        meta.lastValidLf = finalLf;
        meta.undoSteps = preInvalidLf === finalLf ? 0 : 1;
        meta.undoBytes = preInvalidLf === finalLf ? 0 : utf8Encoder.encode(finalLf).length;
        meta.pendingInvalidRecovery = null;
      } finally {
        applyingGuard = false;
      }
      if (rejectedMessage) {
        activeContext.onBufferGuardRejected?.(rejectedMessage);
      }
      activeContext.onContentChange?.(
        finalLf,
        getModelAlternativeVersionId(targetModel),
        getModelUndoRedoState(targetModel),
      );
      activeContext.onAfterModelMutated?.();
    }, 0);
    const metaForSanitize = peekRetainedDocumentMetadata(targetDocId);
    if (
      metaForSanitize &&
      metaForSanitize.modelGeneration === expectedModelGeneration &&
      metaForSanitize.appliedRevision === expectedRevision
    ) {
      metaForSanitize.pendingInvalidRecovery = {
        kind: 'sanitize',
        modelGeneration: expectedModelGeneration,
        appliedRevision: expectedRevision,
        preInvalidLf,
        reason: null,
        newline: scheduledCtx.newline,
        bom: scheduledCtx.bom,
      };
    }
    pendingSanitize = {
      timerId,
      documentId: targetDocId,
      model: targetModel,
      modelGeneration: expectedModelGeneration,
      modelRevision: expectedRevision,
      restoreEpoch: expectedRestoreEpoch,
      context: scheduledCtx,
      preInvalidLf,
    };
  };

  const scheduleDeferredInvalidRevert = (
    targetDocId: string,
    targetModel: monaco.editor.ITextModel,
    expectedModelGeneration: number,
    expectedRevision: number | undefined,
    rejectedVersionId: number,
    reason: string | null,
    scheduledCtx: EditableModelGuardCallbacks,
  ) => {
    if (scheduledCtx.documentId !== targetDocId) return;
    if (pendingCompaction !== null) {
      window.clearTimeout(pendingCompaction.timerId);
      pendingCompaction = null;
    }
    if (pendingSanitize !== null) {
      window.clearTimeout(pendingSanitize.timerId);
      pendingSanitize = null;
    }
    const existing = pendingRevert;
    const preservedPreInvalidLf =
      existing &&
      existing.documentId === targetDocId &&
      existing.model === targetModel &&
      existing.modelGeneration === expectedModelGeneration &&
      existing.modelRevision === expectedRevision &&
      existing.preInvalidLf !== undefined
        ? existing.preInvalidLf
        : (peekRetainedDocumentMetadata(targetDocId)?.lastValidLf ?? '');
    if (existing !== null) {
      window.clearTimeout(existing.timerId);
    }
    const expectedRestoreEpoch = peekRetainedDocumentMetadata(targetDocId)?.restoreEpoch ?? 0;
    const timerId = window.setTimeout(() => {
      pendingRevert = null;
      const meta = peekRetainedDocumentMetadata(targetDocId);
      if (
        editor.getModel() !== targetModel ||
        isModelDisposed(targetModel) ||
        activeDocumentId !== targetDocId ||
        activeContext.documentId !== targetDocId ||
        !activeContext.editable ||
        !meta ||
        meta.modelGeneration !== expectedModelGeneration ||
        meta.appliedRevision !== expectedRevision ||
        (meta.restoreEpoch ?? 0) !== expectedRestoreEpoch ||
        meta.pendingInvalidRecovery?.kind !== 'revert' ||
        getModelVersionToken(targetModel) !== rejectedVersionId
      ) {
        return;
      }
      const currentValidation = validateEditableText(
        getModelValueLf(targetModel),
        activeContext.newline,
        activeContext.bom,
      );
      if (currentValidation.canHoldLocally) {
        return;
      }
      const savedState = editor.saveViewState();
      applyingGuard = true;
      let revertedLf: string;
      try {
        resetModelValueLf(targetModel, preservedPreInvalidLf);
        if (savedState) {
          editor.restoreViewState(savedState);
        }
        revertedLf = getModelValueLf(targetModel);
        meta.lastValidLf = revertedLf;
        meta.undoBytes = 0;
        meta.undoSteps = 0;
        meta.pendingInvalidRecovery = null;
      } finally {
        applyingGuard = false;
      }
      if (reason) {
        activeContext.onBufferGuardRejected?.(reason);
      }
      activeContext.onContentChange?.(
        revertedLf,
        getModelAlternativeVersionId(targetModel),
        getModelUndoRedoState(targetModel),
      );
      activeContext.onAfterModelMutated?.();
    }, 0);
    const metaForRevert = peekRetainedDocumentMetadata(targetDocId);
    if (
      metaForRevert &&
      metaForRevert.modelGeneration === expectedModelGeneration &&
      metaForRevert.appliedRevision === expectedRevision
    ) {
      metaForRevert.pendingInvalidRecovery = {
        kind: 'revert',
        modelGeneration: expectedModelGeneration,
        appliedRevision: expectedRevision,
        preInvalidLf: preservedPreInvalidLf,
        reason,
        newline: scheduledCtx.newline,
        bom: scheduledCtx.bom,
      };
    }
    pendingRevert = {
      timerId,
      documentId: targetDocId,
      model: targetModel,
      modelGeneration: expectedModelGeneration,
      modelRevision: expectedRevision,
      restoreEpoch: expectedRestoreEpoch,
      context: scheduledCtx,
      rejectedVersionId,
      preInvalidLf: preservedPreInvalidLf,
    };
  };

  const handleCapturePaste = (event: ClipboardEvent) => {
    if (
      !activeDocumentId ||
      activeContext.documentId !== activeDocumentId ||
      !activeContext.editable ||
      applyingGuard
    ) {
      return;
    }
    const model = editor.getModel();
    if (!model) return;
    const rawPaste = event.clipboardData?.getData('text/plain');
    if (rawPaste === undefined) return;
    const selections = editor.getSelections() ?? [];
    const replacedSelections = selections.map((selection) =>
      model.getValueInRange(selection, monaco.editor.EndOfLinePreference.LF),
    );
    const gate = isPasteAllowed(
      getModelValueLf(model),
      rawPaste,
      replacedSelections,
      activeContext.newline,
      activeContext.bom,
    );
    if (!gate.allowed) {
      event.preventDefault();
      event.stopPropagation();
      if (gate.reason) {
        activeContext.onBufferGuardRejected?.(gate.reason);
      }
    }
  };
  pasteHostElement.addEventListener('paste', handleCapturePaste, true);

  const keyDownDisposable = editor.onKeyDown((event) => {
    if (!activeDocumentId || activeContext.documentId !== activeDocumentId) {
      return;
    }
    if (
      !activeContext.editable &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.browserEvent.code === 'KeyH'
    ) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (
      activeContext.editable &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.browserEvent.code === 'KeyS'
    ) {
      event.preventDefault();
      event.stopPropagation();
      activeContext.onSaveShortcut?.();
    }
  });

  const cursorDisposable =
    typeof (editor as { onDidChangeCursorPosition?: unknown }).onDidChangeCursorPosition === 'function'
      ? editor.onDidChangeCursorPosition((event) => {
          if (!activeDocumentId || activeContext.documentId !== activeDocumentId) {
            return;
          }
          activeContext.onCursorChange?.({
            lineNumber: event.position.lineNumber,
            column: event.position.column,
          });
        })
      : { dispose: () => {} };

  const contentDisposable = editor.onDidChangeModelContent((event) => {
    if (applyingGuard) return;
    const docId = activeDocumentId;
    if (docId && isApplyingProgrammaticRestore(docId)) return;
    const ctx = activeContext;
    if (!docId || ctx.documentId !== docId || !ctx.editable) return;
    const model = editor.getModel();
    if (!model || isModelDisposed(model)) return;

    const meta = peekRetainedDocumentMetadata(docId);
    const expectedGen = activeModelGeneration;
    if (!meta || activeModel !== model || expectedGen === null || meta.modelGeneration !== expectedGen) {
      return;
    }
    const valueLf = getModelValueLf(model);
    const validation = validateEditableText(valueLf, ctx.newline, ctx.bom);
    if (!validation.canHoldLocally) {
      scheduleDeferredInvalidRevert(
        docId,
        model,
        meta.modelGeneration,
        meta.appliedRevision,
        getModelVersionToken(model),
        validation.reason,
        ctx,
      );
      return;
    }

    const obsoleteRevert = pendingRevert;
    const metaRecovery = meta.pendingInvalidRecovery;
    let preInvalidForSanitize: string | null = null;
    if (
      obsoleteRevert &&
      obsoleteRevert.documentId === docId &&
      obsoleteRevert.model === model &&
      obsoleteRevert.modelGeneration === meta.modelGeneration
    ) {
      window.clearTimeout(obsoleteRevert.timerId);
      pendingRevert = null;
      preInvalidForSanitize = obsoleteRevert.preInvalidLf ?? meta.lastValidLf ?? '';
    } else if (
      metaRecovery &&
      metaRecovery.kind === 'revert' &&
      metaRecovery.modelGeneration === meta.modelGeneration &&
      metaRecovery.appliedRevision === meta.appliedRevision
    ) {
      preInvalidForSanitize = metaRecovery.preInvalidLf;
    }

    meta.lastValidLf = valueLf;

    if (preInvalidForSanitize !== null && (model.canUndo() || model.canRedo())) {
      scheduleDeferredUndoSanitize(
        docId,
        model,
        meta.modelGeneration,
        meta.appliedRevision,
        preInvalidForSanitize,
        ctx,
      );
    } else if (
      meta.pendingInvalidRecovery &&
      meta.pendingInvalidRecovery.kind === 'revert' &&
      meta.pendingInvalidRecovery.modelGeneration === meta.modelGeneration &&
      meta.pendingInvalidRecovery.appliedRevision === meta.appliedRevision
    ) {
      meta.pendingInvalidRecovery = null;
    }

    if (!event.isUndoing && !event.isRedoing) {
      let deltaBytes = 0;
      for (const change of event.changes) {
        deltaBytes += utf8Encoder.encode(change.text).length + change.rangeLength * 2;
      }
      meta.undoBytes += deltaBytes;
      meta.undoSteps += 1;

      if (meta.undoBytes > MAX_UNDO_HISTORY_BYTES || meta.undoSteps > MAX_UNDO_STEPS) {
        scheduleDeferredUndoCompaction(
          docId,
          model,
          meta.modelGeneration,
          meta.appliedRevision,
          ctx,
          'Undo history exceeded local safety bounds and was compacted while preserving your current buffer.',
        );
      }
    }

    ctx.onContentChange?.(
      valueLf,
      getModelAlternativeVersionId(model),
      getModelUndoRedoState(model),
    );
    ctx.onAfterModelMutated?.();
  });

  const flushPendingRecoveryForModel = (
    targetDocId: string | null,
    targetModel: monaco.editor.ITextModel | null,
    expectedGen: number | null,
    ctx: EditableModelGuardCallbacks | null,
    allowCallbacks: boolean,
    allowUnattachedModel = false,
    emitDiffRetrack = false,
  ) => {
    if (!targetDocId || !targetModel || expectedGen === null || isModelDisposed(targetModel)) {
      return;
    }
    const meta = peekRetainedDocumentMetadata(targetDocId);
    if (!meta || meta.modelGeneration !== expectedGen) {
      return;
    }
    const editorModel = editor.getModel();
    if (!allowUnattachedModel && editorModel !== null && editorModel !== targetModel) {
      return;
    }

    const activeRev =
      pendingRevert &&
      pendingRevert.documentId === targetDocId &&
      pendingRevert.model === targetModel &&
      pendingRevert.modelGeneration === expectedGen &&
      pendingRevert.modelRevision === meta.appliedRevision
        ? pendingRevert
        : null;
    const metaRec =
      meta.pendingInvalidRecovery &&
      meta.pendingInvalidRecovery.modelGeneration === expectedGen &&
      meta.pendingInvalidRecovery.appliedRevision === meta.appliedRevision
        ? meta.pendingInvalidRecovery
        : null;

    if (activeRev !== null) {
      window.clearTimeout(activeRev.timerId);
      pendingRevert = null;
    }

    const matchedCtx = ctx && ctx.documentId === targetDocId ? ctx : null;
    const callbackCtx = allowCallbacks ? matchedCtx : null;
    const recNewline =
      activeRev?.context.newline ?? metaRec?.newline ?? matchedCtx?.newline ?? meta.newline ?? 'lf';
    const recBom = activeRev?.context.bom ?? metaRec?.bom ?? matchedCtx?.bom ?? meta.bom ?? false;

    const currentLf = getModelValueLf(targetModel);
    const currentValidation = validateEditableText(currentLf, recNewline, recBom);

    if (activeRev !== null || metaRec?.kind === 'revert' || !currentValidation.canHoldLocally) {
      if (!currentValidation.canHoldLocally) {
        const preInvalidLf = activeRev?.preInvalidLf ?? metaRec?.preInvalidLf ?? meta.lastValidLf ?? '';
        const rejectReason = metaRec?.reason ?? currentValidation.reason;
        const savedState = editorModel === targetModel ? editor.saveViewState() : null;
        applyingGuard = true;
        let revertedLf: string;
        try {
          resetModelValueLf(targetModel, preInvalidLf);
          if (savedState) {
            editor.restoreViewState(savedState);
          }
          revertedLf = getModelValueLf(targetModel);
          meta.lastValidLf = revertedLf;
          meta.undoBytes = 0;
          meta.undoSteps = 0;
          meta.pendingInvalidRecovery = null;
        } finally {
          applyingGuard = false;
        }
        if (callbackCtx) {
          if (rejectReason) {
            callbackCtx.onBufferGuardRejected?.(rejectReason);
          }
          callbackCtx.onContentChange?.(
            revertedLf,
            getModelAlternativeVersionId(targetModel),
            getModelUndoRedoState(targetModel),
          );
          if (emitDiffRetrack) {
            callbackCtx.onAfterModelMutated?.();
          }
        }
        return;
      }
      if (metaRec?.kind === 'revert') {
        meta.pendingInvalidRecovery = null;
      }
    }

    const activeSanitize =
      pendingSanitize &&
      pendingSanitize.documentId === targetDocId &&
      pendingSanitize.model === targetModel &&
      pendingSanitize.modelGeneration === expectedGen &&
      pendingSanitize.modelRevision === meta.appliedRevision
        ? pendingSanitize
        : null;
    const metaRecAfterRevert =
      meta.pendingInvalidRecovery &&
      meta.pendingInvalidRecovery.modelGeneration === expectedGen &&
      meta.pendingInvalidRecovery.appliedRevision === meta.appliedRevision
        ? meta.pendingInvalidRecovery
        : null;

    if (activeSanitize !== null) {
      window.clearTimeout(activeSanitize.timerId);
      pendingSanitize = null;
    }

    if (activeSanitize !== null || metaRecAfterRevert?.kind === 'sanitize') {
      const preInvalidLf =
        activeSanitize?.preInvalidLf ?? metaRecAfterRevert?.preInvalidLf ?? meta.lastValidLf ?? '';
      const sanNewline =
        activeSanitize?.context.newline ??
        metaRecAfterRevert?.newline ??
        matchedCtx?.newline ??
        meta.newline ??
        'lf';
      const sanBom =
        activeSanitize?.context.bom ?? metaRecAfterRevert?.bom ?? matchedCtx?.bom ?? meta.bom ?? false;
      const currentValidLf = getModelValueLf(targetModel);
      const validCheck = validateEditableText(currentValidLf, sanNewline, sanBom);
      if (validCheck.canHoldLocally) {
        const savedState = editorModel === targetModel ? editor.saveViewState() : null;
        applyingGuard = true;
        let rejectedMessage: string | null = null;
        let finalLf: string;
        try {
          const sanitizedOk = sanitizeModelUndoWithValidText(targetModel, preInvalidLf, currentValidLf);
          let verifiedLf = getModelValueLf(targetModel);
          let verifiedValid = validateEditableText(verifiedLf, sanNewline, sanBom);
          if (!sanitizedOk || verifiedLf !== currentValidLf || !verifiedValid.canHoldLocally) {
            resetModelValueLf(targetModel, currentValidLf);
            verifiedLf = getModelValueLf(targetModel);
            verifiedValid = validateEditableText(verifiedLf, sanNewline, sanBom);
            if (verifiedLf !== currentValidLf || !verifiedValid.canHoldLocally) {
              const fallbackLf = meta.lastValidLf ?? '';
              resetModelValueLf(targetModel, fallbackLf);
              verifiedLf = getModelValueLf(targetModel);
              rejectedMessage =
                'Editor sanitization detected a buffer mismatch and restored the last verified content.';
            }
          }
          if (savedState) {
            editor.restoreViewState(savedState);
          }
          finalLf = verifiedLf;
          meta.lastValidLf = finalLf;
          meta.undoSteps = preInvalidLf === finalLf ? 0 : 1;
          meta.undoBytes = preInvalidLf === finalLf ? 0 : utf8Encoder.encode(finalLf).length;
          meta.pendingInvalidRecovery = null;
        } finally {
          applyingGuard = false;
        }
        if (callbackCtx) {
          if (rejectedMessage) {
            callbackCtx.onBufferGuardRejected?.(rejectedMessage);
          }
          callbackCtx.onContentChange?.(
            finalLf,
            getModelAlternativeVersionId(targetModel),
            getModelUndoRedoState(targetModel),
          );
          if (emitDiffRetrack) {
            callbackCtx.onAfterModelMutated?.();
          }
        }
      }
    }

    if (
      pendingCompaction &&
      pendingCompaction.documentId === targetDocId &&
      pendingCompaction.model === targetModel &&
      pendingCompaction.modelGeneration === expectedGen &&
      pendingCompaction.modelRevision === meta.appliedRevision
    ) {
      const firedCompaction = pendingCompaction;
      window.clearTimeout(firedCompaction.timerId);
      pendingCompaction = null;
      const compCtx =
        firedCompaction.context.documentId === targetDocId ? firedCompaction.context : callbackCtx;
      if (allowCallbacks && compCtx && editorModel === targetModel) {
        compactModelUndoNow(
          targetDocId,
          targetModel,
          expectedGen,
          meta.appliedRevision,
          compCtx,
          'Undo history exceeded local safety bounds and was compacted while preserving your current buffer.',
          true,
        );
      }
    }
  };

  const saveCurrentViewState = () => {
    if (!activeDocumentId) return;
    saveRetainedViewStateIfLive(
      activeDocumentId,
      activeModel,
      activeModelGeneration,
      editor.saveViewState(),
    );
  };

  return {
    updateCallbacks(next) {
      if (activeDocumentId === null) {
        activeContext = next;
        return;
      }
      if (next.documentId !== activeDocumentId) {
        // React runs callback updates in an earlier effect than model preparation.
        // Settle and retire the outgoing document strictly under its own context BEFORE
        // installing the incoming document's callbacks or encoding metadata.
        const outgoingCtx = activeContext.documentId === activeDocumentId ? activeContext : null;
        flushPendingRecoveryForModel(
          activeDocumentId,
          activeModel,
          activeModelGeneration,
          outgoingCtx,
          Boolean(outgoingCtx?.editable),
          false,
          false,
        );
        saveCurrentViewState();
        clearPendingDeferredActions();
        activeDocumentId = null;
        activeModel = null;
        activeModelGeneration = null;
        activeContext = next;
        return;
      }
      const prevCtx = activeContext;
      const sameDoc = prevCtx.documentId === next.documentId;
      const lostEditAuthority = sameDoc && prevCtx.editable && !next.editable;
      const encodingChanged = sameDoc && (prevCtx.newline !== next.newline || prevCtx.bom !== next.bom);
      if (lostEditAuthority) {
        // Close freeze, disconnect, or retirement transitions must settle any pending local
        // recovery silently on the retained model without emitting edits into a locked registry.
        flushPendingRecoveryForModel(
          activeDocumentId,
          activeModel,
          activeModelGeneration,
          prevCtx,
          false,
          false,
          false,
        );
      } else if (encodingChanged) {
        // Settle pending recovery under the prior encoding before switching encoding metadata.
        flushPendingRecoveryForModel(
          activeDocumentId,
          activeModel,
          activeModelGeneration,
          prevCtx,
          prevCtx.editable,
          false,
          false,
        );
      }
      activeContext = next;
      const meta = peekRetainedDocumentMetadata(activeDocumentId);
      if (meta) {
        meta.newline = next.newline;
        meta.bom = next.bom;
      }
    },
    clearPendingDeferredActions,
    prepareAuthoritativeModel({ documentId, text, languageId, modelRevision, editable, newline, bom }) {
      if (activeDocumentId && activeDocumentId !== documentId) {
        const outgoingCtx = activeContext.documentId === activeDocumentId ? activeContext : null;
        flushPendingRecoveryForModel(
          activeDocumentId,
          activeModel,
          activeModelGeneration,
          outgoingCtx,
          Boolean(outgoingCtx?.editable),
          false,
          false,
        );
        saveCurrentViewState();
        clearPendingDeferredActions();
      }

      const existingRaw = monaco.editor.getModel(
        monaco.Uri.parse(`ubgops-ro://document/${encodeURIComponent(documentId)}`),
      );
      const existing = existingRaw && !isModelDisposed(existingRaw) ? existingRaw : null;
      const model = existing ?? ensureDocumentModel(documentId, text, languageId);
      const meta = getRetainedDocumentMetadata(documentId);
      const prevRevision = meta.appliedRevision;

      if (!existing) {
        meta.appliedRevision = modelRevision;
        meta.undoBytes = 0;
        meta.undoSteps = 0;
        meta.lastValidLf = text;
        meta.newline = newline;
        meta.bom = bom;
        meta.pendingInvalidRecovery = null;
      } else if (prevRevision !== modelRevision || (!editable && getModelValueLf(model) !== text)) {
        clearPendingDeferredActions();
        applyingGuard = true;
        try {
          resetModelValueLf(model, text);
          meta.appliedRevision = modelRevision;
          meta.undoBytes = 0;
          meta.undoSteps = 0;
          meta.lastValidLf = text;
          meta.newline = newline;
          meta.bom = bom;
          meta.pendingInvalidRecovery = null;
          if (prevRevision !== undefined && prevRevision !== modelRevision) {
            meta.viewState = null;
          }
        } finally {
          applyingGuard = false;
        }
      } else {
        if (meta.appliedRevision === undefined) {
          meta.appliedRevision = modelRevision;
          if (meta.lastValidLf === undefined) {
            meta.lastValidLf = getModelValueLf(model);
          }
        }
        const liveVal = getModelValueLf(model);
        const retainedRec =
          meta.pendingInvalidRecovery &&
          meta.pendingInvalidRecovery.modelGeneration === meta.modelGeneration &&
          meta.pendingInvalidRecovery.appliedRevision === meta.appliedRevision
            ? meta.pendingInvalidRecovery
            : null;
        const recNewline = retainedRec?.newline ?? meta.newline ?? newline;
        const recBom = retainedRec?.bom ?? meta.bom ?? bom;
        const liveCheck = validateEditableText(liveVal, recNewline, recBom);
        if (!liveCheck.canHoldLocally || retainedRec !== null) {
          // Belt-and-suspenders guard: settle retained recovery strictly under the document's own
          // encoding metadata and only notify if activeContext currently belongs to this document.
          const matchedCtx: EditableModelGuardCallbacks =
            activeContext.documentId === documentId
              ? { ...activeContext, newline: recNewline, bom: recBom }
              : { documentId, editable, newline: recNewline, bom: recBom };
          flushPendingRecoveryForModel(
            documentId,
            model,
            meta.modelGeneration,
            matchedCtx,
            editable && activeContext.documentId === documentId,
            true,
            false,
          );
        }
        meta.newline = newline;
        meta.bom = bom;
      }

      if (model.getLanguageId() !== languageId) {
        monaco.editor.setModelLanguage(model, languageId);
      }

      activeDocumentId = documentId;
      activeModel = model;
      activeModelGeneration = meta.modelGeneration;

      return {
        model,
        modelGeneration: meta.modelGeneration,
        viewState: meta.viewState,
      };
    },
    saveCurrentViewState,
    saveViewStateSnapshot() {
      const snapshot = editor.saveViewState();
      if (activeDocumentId) {
        saveRetainedViewStateIfLive(
          activeDocumentId,
          activeModel,
          activeModelGeneration,
          snapshot,
        );
      }
      return snapshot;
    },
    restorePreparedViewState(viewState) {
      if (viewState) {
        editor.restoreViewState(viewState);
      } else {
        editor.setScrollTop(0);
        editor.setScrollLeft(0);
      }
    },
    compactActiveModelUndo,
    undo() {
      if (!activeDocumentId || activeContext.documentId !== activeDocumentId || !activeContext.editable) {
        return false;
      }
      const model = editor.getModel();
      if (!model || !model.canUndo()) return false;
      editor.trigger('ubgops', 'undo', null);
      return true;
    },
    redo() {
      if (!activeDocumentId || activeContext.documentId !== activeDocumentId || !activeContext.editable) {
        return false;
      }
      const model = editor.getModel();
      if (!model || !model.canRedo()) return false;
      editor.trigger('ubgops', 'redo', null);
      return true;
    },
    getValueLf() {
      const model = editor.getModel();
      return model && !isModelDisposed(model) ? getModelValueLf(model) : null;
    },
    getAlternativeVersionId() {
      const model = editor.getModel();
      return model && !isModelDisposed(model) ? getModelAlternativeVersionId(model) : null;
    },
    syncInitialCursor() {
      if (!activeDocumentId || activeContext.documentId !== activeDocumentId) return;
      const pos =
        typeof (editor as { getPosition?: unknown }).getPosition === 'function'
          ? editor.getPosition()
          : null;
      activeContext.onCursorChange?.(
        pos ? { lineNumber: pos.lineNumber, column: pos.column } : { lineNumber: 1, column: 1 },
      );
    },
    dispose() {
      const outgoingCtx =
        activeDocumentId && activeContext.documentId === activeDocumentId ? activeContext : null;
      flushPendingRecoveryForModel(
        activeDocumentId,
        activeModel,
        activeModelGeneration,
        outgoingCtx,
        Boolean(outgoingCtx?.editable),
        false,
        false,
      );
      clearPendingDeferredActions();
      saveCurrentViewState();
      pasteHostElement.removeEventListener('paste', handleCapturePaste, true);
      keyDownDisposable.dispose();
      cursorDisposable.dispose();
      contentDisposable.dispose();
      activeDocumentId = null;
      activeModel = null;
      activeModelGeneration = null;
    },
  };
}

/**
 * Validates that original and modified diff pane container elements exist inside the
 * outer diff container, do not alias the outer container, and do not alias or nest each other.
 */
export function validateDiffPaneDomIsolation(
  outerContainer: HTMLElement,
  originalDom: HTMLElement | null,
  modifiedDom: HTMLElement | null,
): { isolated: boolean; reason: string | null } {
  if (!originalDom || !modifiedDom) {
    return { isolated: false, reason: 'missing pane container' };
  }
  if (originalDom === outerContainer || modifiedDom === outerContainer) {
    return { isolated: false, reason: 'pane aliases outer container' };
  }
  if (originalDom === modifiedDom) {
    return { isolated: false, reason: 'original and modified panes share one DOM container' };
  }
  if (!outerContainer.contains(originalDom) || !outerContainer.contains(modifiedDom)) {
    return { isolated: false, reason: 'pane container is detached from diff surface host' };
  }
  if (originalDom.contains(modifiedDom) || modifiedDom.contains(originalDom)) {
    return { isolated: false, reason: 'pane containers are nested inside each other' };
  }
  return { isolated: true, reason: null };
}

/**
 * Enforces strict read-only behavior on a Monaco code editor pane through DOM
 * capture listeners and Monaco keydown interception in addition to `readOnly`/`domReadOnly`.
 */
export function attachStrictReadOnlyDomGuards(
  hostElement: HTMLElement | null,
  editor: monaco.editor.ICodeEditor,
): () => void {
  const blockMutationEvent = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };

  if (hostElement) {
    hostElement.addEventListener('paste', blockMutationEvent, true);
    hostElement.addEventListener('drop', blockMutationEvent, true);
    hostElement.addEventListener('beforeinput', blockMutationEvent, true);
    hostElement.addEventListener('cut', blockMutationEvent, true);
  }

  const keyDisposable = editor.onKeyDown((event) => {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (event.browserEvent.code === 'KeyH' ||
        event.browserEvent.code === 'KeyX' ||
        event.browserEvent.code === 'KeyV')
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  return () => {
    if (hostElement) {
      hostElement.removeEventListener('paste', blockMutationEvent, true);
      hostElement.removeEventListener('drop', blockMutationEvent, true);
      hostElement.removeEventListener('beforeinput', blockMutationEvent, true);
      hostElement.removeEventListener('cut', blockMutationEvent, true);
    }
    keyDisposable.dispose();
  };
}
