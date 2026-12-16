// Lazy local-only Monaco Editor initialization for UBGOps read-only viewing.
// Zero CDN requests, zero external LSP/extensions, zero hover Markdown UI.
import '@ubgops/monaco-codicon.css';
import '@ubgops/monaco-codicon-modifiers.css';
import 'monaco-editor/editor/browser/widget/codeEditor/codeEditorWidget';
import 'monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution';
import 'monaco-editor/editor/browser/widget/diffEditor/diffEditorWidget';
import 'monaco-editor/editor/browser/widget/diffEditor/diffProviderFactoryService';
import 'monaco-editor/editor/browser/coreCommands';
import 'monaco-editor/editor/common/services/treeViewsDndService';
import 'monaco-editor/editor/contrib/anchorSelect/browser/anchorSelect';
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching';
import 'monaco-editor/editor/contrib/clipboard/browser/clipboard';
import 'monaco-editor/editor/contrib/codelens/browser/codeLensCache';
import 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu';
import 'monaco-editor/editor/contrib/find/browser/findController';
import 'monaco-editor/features/find/register';
import 'monaco-editor/editor/contrib/folding/browser/folding';
import 'monaco-editor/editor/contrib/fontZoom/browser/fontZoom';
import 'monaco-editor/editor/contrib/indentation/browser/indentation';
import 'monaco-editor/editor/contrib/inlayHints/browser/inlayHintsController';
import 'monaco-editor/editor/contrib/lineSelection/browser/lineSelection';
import 'monaco-editor/editor/contrib/multicursor/browser/multicursor';
import 'monaco-editor/editor/contrib/readOnlyMessage/browser/contribution';
import 'monaco-editor/editor/contrib/suggest/browser/suggestMemory';
import 'monaco-editor/editor/contrib/toggleTabFocusMode/browser/toggleTabFocusMode';
import 'monaco-editor/editor/contrib/unicodeHighlighter/browser/unicodeHighlighter';
import 'monaco-editor/editor/contrib/unusualLineTerminators/browser/unusualLineTerminators';
import 'monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter';
import 'monaco-editor/editor/contrib/wordOperations/browser/wordOperations';

// Curated infrastructure & systems Monarch grammars (no TS/CSS/HTML language-server workers)
import 'monaco-editor/languages/definitions/cpp/register';
import 'monaco-editor/languages/definitions/csharp/register';
import 'monaco-editor/languages/definitions/css/register';
import 'monaco-editor/languages/definitions/dockerfile/register';
import 'monaco-editor/languages/definitions/go/register';
import 'monaco-editor/languages/definitions/hcl/register';
import 'monaco-editor/languages/definitions/html/register';
import 'monaco-editor/languages/definitions/ini/register';
import 'monaco-editor/languages/definitions/java/register';
import 'monaco-editor/languages/definitions/javascript/register';
import 'monaco-editor/languages/definitions/markdown/register';
import 'monaco-editor/languages/definitions/php/register';
import 'monaco-editor/languages/definitions/powershell/register';
import 'monaco-editor/languages/definitions/python/register';
import 'monaco-editor/languages/definitions/rust/register';
import 'monaco-editor/languages/definitions/shell/register';
import 'monaco-editor/languages/definitions/sql/register';
import 'monaco-editor/languages/definitions/typescript/register';
import 'monaco-editor/languages/definitions/xml/register';
import 'monaco-editor/languages/definitions/yaml/register';

import * as jsonFeature from 'monaco-editor/languages/features/json/register';
import * as monaco from 'monaco-editor/editor/editor.api';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/languages/features/json/json.worker?worker';
import type { TextNewline } from '@ubgops/protocol';
import { registerCustomInfraLanguages } from './customGrammars';
import {
  registerReadOnlyModelDisposer,
  registerReadOnlyModelGenerationPeeker,
  registerReadOnlyModelRestorer,
} from './ReadOnlyEditorRegistry';
import { beginProgrammaticRestore, endProgrammaticRestore } from './sessionVersionHistory';
import {
  clearAllRetainedViewStates,
  clearRetainedViewStateMirror,
  exportRetainedViewState as exportCachedRetainedViewState,
  registerLazyAllModelsDisposer,
  registerLazyModelCountPeeker,
  registerLazyModelDisposer,
  registerLazyViewStateUpdater,
  seedRetainedViewState as seedCachedRetainedViewState,
  setRetainedViewStateMirror,
} from './monacoViewStateCache';
import { MAX_UNDO_HISTORY_BYTES, MAX_UNDO_STEPS, validateEditableText } from './textCodec';
import { registerTomlLanguage } from './tomlGrammar';

export const UBGOPS_MONACO_THEME = 'ubgops-neon-cyan';
export const READONLY_MODEL_SCHEME = 'ubgops-ro';
export const EPHEMERAL_DIFF_MODEL_SCHEME = 'ubgops-diff';
export type EphemeralDiffModelRole =
  | 'original'
  | 'review-original'
  | 'review-modified'
  | 'history-preview'
  | 'history-compare-original'
  | 'history-compare-modified';

interface MonacoEnvironmentScope {
  MonacoEnvironment?: {
    getWorker: (moduleId: string, label: string) => Worker;
  };
}

let initialized = false;

export function ensureMonacoConfigured(): void {
  registerReadOnlyModelDisposer(disposeReadOnlyModel);
  registerReadOnlyModelRestorer(applyHistoryRestoreToRetainedModel);
  registerReadOnlyModelGenerationPeeker(peekRetainedModelGeneration);
  registerLazyModelDisposer(disposeReadOnlyModel);
  registerLazyAllModelsDisposer(disposeAllDetachedModels);
  registerLazyModelCountPeeker(getRetainedModelCount);
  registerLazyViewStateUpdater((documentId, viewState) => {
    const existing = retainedDocumentMetadata.get(documentId);
    if (existing) {
      existing.viewState = viewState as monaco.editor.ICodeEditorViewState | null;
    }
  });
  if (initialized) return;
  initialized = true;

  const workerScope = self as unknown as MonacoEnvironmentScope;
  workerScope.MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === 'json') {
        return new JsonWorker();
      }
      return new EditorWorker();
    },
  };

  registerTomlLanguage(monaco);
  registerCustomInfraLanguages(monaco);

  // Strictly offline JSON worker: allow local syntax diagnostics/folding/selection only;
  // disable external schema fetches and Markdown hover/completion UI.
  jsonFeature.jsonDefaults.setDiagnosticsOptions({
    validate: true,
    allowComments: true,
    schemas: [],
    enableSchemaRequest: false,
  });
  jsonFeature.jsonDefaults.setModeConfiguration({
    tokens: true,
    diagnostics: true,
    foldingRanges: true,
    selectionRanges: true,
    hovers: false,
    completionItems: false,
    documentFormattingEdits: false,
    documentRangeFormattingEdits: false,
    documentSymbols: false,
    colors: false,
  });

  monaco.editor.defineTheme(UBGOPS_MONACO_THEME, {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '829AB5', fontStyle: 'italic' },
      { token: 'keyword', foreground: '22D3EE' },
      { token: 'string', foreground: '35D994' },
      { token: 'string.value.json', foreground: '35D994' },
      { token: 'string.key.json', foreground: 'E9F1FB' },
      { token: 'number', foreground: 'FCD34D' },
      { token: 'type', foreground: '249CF3' },
      { token: 'type.identifier', foreground: '249CF3' },
      { token: 'tag', foreground: '22D3EE' },
      { token: 'metatag', foreground: '22D3EE' },
      { token: 'attribute.name', foreground: '93C5FD' },
      { token: 'attribute.value', foreground: '35D994' },
      { token: 'variable', foreground: 'F59E0B' },
      { token: 'key', foreground: 'E9F1FB' },
      { token: 'delimiter', foreground: 'A1B6CE' },
    ],
    colors: {
      'editor.background': '#060c17',
      'editor.foreground': '#e9f1fb',
      'editorLineNumber.foreground': '#829ab5',
      'editorLineNumber.activeForeground': '#22d3ee',
      'editorCursor.foreground': '#22d3ee',
      'editor.selectionBackground': '#22d3ee2e',
      'editor.lineHighlightBackground': '#10203366',
      'editorWidget.background': '#0b1526',
      'editorWidget.border': '#2a4661',
      'input.background': '#080f1c',
      'input.border': '#2a4661',
      focusBorder: '#22d3ee',
      'diffEditor.insertedTextBackground': '#10b98133',
      'diffEditor.insertedLineBackground': '#10b9811c',
      'diffEditor.removedTextBackground': '#ef444438',
      'diffEditor.removedLineBackground': '#ef44441f',
      'diffEditor.border': '#2a4661',
      'diffEditor.diagonalFill': '#1e3a5f55',
      'diffEditor.unchangedRegionBackground': '#0b1526',
      'diffEditor.unchangedRegionForeground': '#829ab5',
      'diffEditor.unchangedCodeBackground': '#080f1c',
      'diffEditorOverview.insertedForeground': '#35d99499',
      'diffEditorOverview.removedForeground': '#f8717199',
    },
  });
}

export function opaqueReadOnlyModelUri(documentId: string): monaco.Uri {
  return monaco.Uri.parse(`${READONLY_MODEL_SCHEME}://document/${encodeURIComponent(documentId)}`);
}

export function getModelValueLf(model: monaco.editor.ITextModel): string {
  return model.getValue(monaco.editor.EndOfLinePreference.LF);
}

export function getModelAlternativeVersionId(model: monaco.editor.ITextModel): number {
  return model.getAlternativeVersionId();
}

export function getModelUndoRedoState(model: monaco.editor.ITextModel): {
  canUndo: boolean;
  canRedo: boolean;
} {
  return {
    canUndo: model.canUndo(),
    canRedo: model.canRedo(),
  };
}

export function ensureDocumentModel(
  documentId: string,
  text: string,
  languageId: string,
): monaco.editor.ITextModel {
  ensureMonacoConfigured();
  const uri = opaqueReadOnlyModelUri(documentId);
  const existing = monaco.editor.getModel(uri);
  if (existing) {
    existing.setEOL(monaco.editor.EndOfLineSequence.LF);
    if (getModelValueLf(existing) !== text) {
      existing.setValue(text);
    }
    if (existing.getLanguageId() !== languageId) {
      monaco.editor.setModelLanguage(existing, languageId);
    }
    return existing;
  }
  const created = monaco.editor.createModel(text, languageId, uri);
  created.setEOL(monaco.editor.EndOfLineSequence.LF);
  return created;
}

export function resetModelValueLf(
  model: monaco.editor.ITextModel,
  text: string,
): void {
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  model.setValue(text);
}

export function ensureReadOnlyModel(
  documentId: string,
  text: string,
  languageId: string,
): monaco.editor.ITextModel {
  return ensureDocumentModel(documentId, text, languageId);
}

export interface PendingInvalidRecoveryState {
  readonly kind: 'revert' | 'sanitize';
  readonly modelGeneration: number;
  readonly appliedRevision: number | undefined;
  readonly preInvalidLf: string;
  readonly reason: string | null;
  readonly newline: TextNewline;
  readonly bom: boolean;
}

export interface RetainedDocumentMetadata {
  modelGeneration: number;
  appliedRevision?: number;
  undoBytes: number;
  undoSteps: number;
  restoreEpoch: number;
  lastValidLf?: string;
  newline?: TextNewline;
  bom?: boolean;
  pendingInvalidRecovery?: PendingInvalidRecoveryState | null;
  viewState: monaco.editor.ICodeEditorViewState | null;
}

let nextModelGeneration = 0;
const retainedDocumentMetadata = new Map<string, RetainedDocumentMetadata>();

function nextGenerationId(): number {
  nextModelGeneration += 1;
  return nextModelGeneration;
}

function getLiveModelById(documentId: string): monaco.editor.ITextModel | null {
  const model = monaco.editor.getModel(opaqueReadOnlyModelUri(documentId));
  if (!model) return null;
  if (typeof (model as { isDisposed?: () => boolean }).isDisposed === 'function' && (model as { isDisposed: () => boolean }).isDisposed()) {
    return null;
  }
  return model;
}

export function hasLiveDocumentModel(documentId: string): boolean {
  return getLiveModelById(documentId) !== null;
}

export function peekRetainedDocumentMetadata(documentId: string): RetainedDocumentMetadata | undefined {
  return retainedDocumentMetadata.get(documentId);
}

export function getRetainedMetadataCount(): number {
  return retainedDocumentMetadata.size;
}

export function getRetainedDocumentMetadata(documentId: string): RetainedDocumentMetadata {
  let entry = retainedDocumentMetadata.get(documentId);
  if (!entry) {
    entry = {
      modelGeneration: nextGenerationId(),
      undoBytes: 0,
      undoSteps: 0,
      restoreEpoch: 0,
      pendingInvalidRecovery: null,
      viewState:
        (exportCachedRetainedViewState(documentId) as monaco.editor.ICodeEditorViewState | null) ??
        null,
    };
    retainedDocumentMetadata.set(documentId, entry);
  }
  return entry;
}

export function saveRetainedViewStateIfLive(
  documentId: string,
  expectedModel: monaco.editor.ITextModel | null,
  expectedModelGeneration: number | null,
  viewState: monaco.editor.ICodeEditorViewState | null,
): boolean {
  const liveModel = getLiveModelById(documentId);
  const entry = retainedDocumentMetadata.get(documentId);
  if (!liveModel || !entry) {
    return false;
  }
  if (expectedModel !== null && liveModel !== expectedModel) {
    return false;
  }
  if (expectedModelGeneration !== null && entry.modelGeneration !== expectedModelGeneration) {
    return false;
  }
  entry.viewState = viewState;
  setRetainedViewStateMirror(documentId, viewState);
  return true;
}

export function exportRetainedViewState(documentId: string): unknown | null {
  return (
    retainedDocumentMetadata.get(documentId)?.viewState ??
    exportCachedRetainedViewState(documentId)
  );
}

export function seedRetainedViewState(
  documentId: string,
  viewState: unknown | null | undefined,
): void {
  seedCachedRetainedViewState(documentId, viewState);
  const entry = getRetainedDocumentMetadata(documentId);
  entry.viewState =
    viewState && typeof viewState === 'object' && !Array.isArray(viewState)
      ? (viewState as monaco.editor.ICodeEditorViewState)
      : null;
}

/**
 * Rebuilds a clean Monaco undo step from `preInvalidLf` to `currentValidLf` after an
 * invalid edit is superseded synchronously. This intentionally clears undo history prior
 * to `preInvalidLf` via `setValue(preInvalidLf)` because Monaco cannot selectively excise
 * tainted undo frames, ensuring invalid bytes can never be resurrected via Undo/Redo.
 *
 * Returns `true` when the live model text strictly equals `currentValidLf`.
 */
export function sanitizeModelUndoWithValidText(
  model: monaco.editor.ITextModel,
  preInvalidLf: string,
  currentValidLf: string,
): boolean {
  if (preInvalidLf === currentValidLf) {
    resetModelValueLf(model, currentValidLf);
    return getModelValueLf(model) === currentValidLf;
  }
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  model.setValue(preInvalidLf);
  const hasRangeOps =
    typeof (model as { getFullModelRange?: () => monaco.IRange }).getFullModelRange === 'function' &&
    typeof model.pushEditOperations === 'function';
  if (hasRangeOps) {
    model.pushStackElement?.();
    // Compute replacement range AFTER restoring preInvalidLf so shorter valid edits replace all lines/cols.
    const fullRange = (model as { getFullModelRange: () => monaco.IRange }).getFullModelRange();
    model.pushEditOperations([], [{ range: fullRange, text: currentValidLf }], () => null);
    model.pushStackElement?.();
    if (getModelValueLf(model) === currentValidLf) {
      return true;
    }
  }
  resetModelValueLf(model, currentValidLf);
  return getModelValueLf(model) === currentValidLf;
}

export function peekRetainedModelGeneration(documentId: string): number | null {
  const liveModel = getLiveModelById(documentId);
  const entry = retainedDocumentMetadata.get(documentId);
  if (!liveModel || !entry) {
    return null;
  }
  return entry.modelGeneration;
}

const utf8HistoryEncoder = new TextEncoder();

export interface RetainedModelRestoreResult {
  readonly ok: boolean;
  readonly staleGeneration: boolean;
  readonly appliedToModel: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly compacted: boolean;
  readonly partialMutation?: boolean;
  readonly recoveredTextLf?: string | null;
}

/**
 * Applies a local historical restoration onto the authoritative retained Monaco model
 * as an undoable edit step when bounds permit, while eliminating any tainted undo frames
 * from pending R1 invalid recovery and rolling back cleanly if mutation fails.
 */
export function applyHistoryRestoreToRetainedModel(
  documentId: string,
  nextLfText: string,
  expectedModelGeneration: number | undefined,
  newline: TextNewline,
  bom: boolean,
): RetainedModelRestoreResult {
  const liveModel = getLiveModelById(documentId);
  const meta = retainedDocumentMetadata.get(documentId);
  if (expectedModelGeneration !== undefined && (!meta || meta.modelGeneration !== expectedModelGeneration)) {
    return {
      ok: false,
      staleGeneration: true,
      appliedToModel: false,
      canUndo: false,
      canRedo: false,
      compacted: false,
    };
  }
  if (!liveModel) {
    return {
      ok: true,
      staleGeneration: false,
      appliedToModel: false,
      canUndo: false,
      canRedo: false,
      compacted: false,
    };
  }
  const validation = validateEditableText(nextLfText, newline, bom);
  if (!validation.canHoldLocally) {
    return {
      ok: false,
      staleGeneration: false,
      appliedToModel: false,
      canUndo: liveModel.canUndo(),
      canRedo: liveModel.canRedo(),
      compacted: false,
    };
  }

  const targetMeta = meta ?? getRetainedDocumentMetadata(documentId);
  const pendingRec = targetMeta.pendingInvalidRecovery ?? null;
  const currentLiveLf = getModelValueLf(liveModel);
  const recNewline = pendingRec?.newline ?? targetMeta.newline ?? newline;
  const recBom = pendingRec?.bom ?? targetMeta.bom ?? bom;
  const currentLiveValid = validateEditableText(currentLiveLf, recNewline, recBom).canHoldLocally;
  const hasTaintedRecovery = pendingRec !== null || !currentLiveValid;

  if (currentLiveLf === nextLfText && !hasTaintedRecovery) {
    targetMeta.newline = newline;
    targetMeta.bom = bom;
    return {
      ok: true,
      staleGeneration: false,
      appliedToModel: true,
      canUndo: liveModel.canUndo(),
      canRedo: liveModel.canRedo(),
      compacted: false,
      partialMutation: false,
    };
  }

  const cleanPreRestoreLf = currentLiveValid
    ? currentLiveLf
    : (pendingRec?.preInvalidLf ?? targetMeta.lastValidLf ?? '');
  const addedUndoBytes = utf8HistoryEncoder.encode(nextLfText).length;
  const exceedsUndoBounds =
    targetMeta.undoSteps + 1 > MAX_UNDO_STEPS ||
    targetMeta.undoBytes + addedUndoBytes > MAX_UNDO_HISTORY_BYTES;
  let compacted = false;

  beginProgrammaticRestore(documentId);
  try {
    liveModel.setEOL(monaco.editor.EndOfLineSequence.LF);
    if (hasTaintedRecovery) {
      // Eliminate any tainted undo frames before or during restoration so Undo/Redo cannot
      // resurrect invalid bytes. Preserve valid cleanPreRestoreLf step when bounds allow.
      compacted = true;
      const canRebuildCleanUndo =
        !exceedsUndoBounds &&
        cleanPreRestoreLf !== nextLfText &&
        validateEditableText(cleanPreRestoreLf, newline, bom).canHoldLocally;
      if (canRebuildCleanUndo) {
        const sanitizedOk = sanitizeModelUndoWithValidText(liveModel, cleanPreRestoreLf, nextLfText);
        if (sanitizedOk && getModelValueLf(liveModel) === nextLfText) {
          targetMeta.undoSteps = 1;
          targetMeta.undoBytes = addedUndoBytes;
        } else {
          resetModelValueLf(liveModel, nextLfText);
          targetMeta.undoSteps = 0;
          targetMeta.undoBytes = 0;
        }
      } else {
        resetModelValueLf(liveModel, nextLfText);
        targetMeta.undoSteps = 0;
        targetMeta.undoBytes = 0;
      }
    } else {
      const hasRangeOps =
        !exceedsUndoBounds &&
        typeof (liveModel as { getFullModelRange?: () => monaco.IRange }).getFullModelRange ===
          'function' &&
        typeof liveModel.pushEditOperations === 'function';
      if (hasRangeOps) {
        liveModel.pushStackElement?.();
        const fullRange = (liveModel as { getFullModelRange: () => monaco.IRange }).getFullModelRange();
        liveModel.pushEditOperations([], [{ range: fullRange, text: nextLfText }], () => null);
        liveModel.pushStackElement?.();
        if (getModelValueLf(liveModel) === nextLfText) {
          targetMeta.undoSteps += 1;
          targetMeta.undoBytes += addedUndoBytes;
        } else {
          resetModelValueLf(liveModel, nextLfText);
          targetMeta.undoSteps = 0;
          targetMeta.undoBytes = 0;
          compacted = true;
        }
      } else {
        resetModelValueLf(liveModel, nextLfText);
        targetMeta.undoSteps = 0;
        targetMeta.undoBytes = 0;
        compacted = true;
      }
    }

    if (getModelValueLf(liveModel) !== nextLfText) {
      throw new Error('Restored model text verification mismatch.');
    }

    targetMeta.lastValidLf = nextLfText;
    targetMeta.newline = newline;
    targetMeta.bom = bom;
    targetMeta.pendingInvalidRecovery = null;
    targetMeta.restoreEpoch += 1;

    return {
      ok: true,
      staleGeneration: false,
      appliedToModel: true,
      canUndo: liveModel.canUndo(),
      canRedo: liveModel.canRedo(),
      compacted,
      partialMutation: false,
    };
  } catch {
    const rollbackTarget = currentLiveValid ? currentLiveLf : cleanPreRestoreLf;
    try {
      if (getModelValueLf(liveModel) !== rollbackTarget) {
        resetModelValueLf(liveModel, rollbackTarget);
      }
    } catch {
      // Best-effort rollback only.
    }
    const postRollbackLf = getModelValueLf(liveModel);
    const partialMutation = postRollbackLf !== currentLiveLf;
    return {
      ok: false,
      staleGeneration: false,
      appliedToModel: false,
      partialMutation,
      recoveredTextLf: partialMutation ? postRollbackLf : null,
      canUndo: liveModel.canUndo(),
      canRedo: liveModel.canRedo(),
      compacted: false,
    };
  } finally {
    endProgrammaticRestore(documentId);
  }
}

export function disposeReadOnlyModel(documentId: string): void {
  retainedDocumentMetadata.delete(documentId);
  clearRetainedViewStateMirror(documentId);
  const uri = opaqueReadOnlyModelUri(documentId);
  const model = monaco.editor.getModel(uri);
  if (model && !(typeof (model as { isDisposed?: () => boolean }).isDisposed === 'function' && (model as { isDisposed: () => boolean }).isDisposed())) {
    model.dispose();
  }
}

let nextEphemeralDiffModelId = 0;
const activeEphemeralDiffModels = new Set<monaco.editor.ITextModel>();

export function opaqueEphemeralDiffModelUri(
  role: EphemeralDiffModelRole,
  instanceId: number,
): monaco.Uri {
  return monaco.Uri.parse(`${EPHEMERAL_DIFF_MODEL_SCHEME}://${role}/${instanceId}`);
}

export function createEphemeralDiffModel(
  role: EphemeralDiffModelRole,
  text: string,
  languageId: string,
): monaco.editor.ITextModel {
  ensureMonacoConfigured();
  nextEphemeralDiffModelId += 1;
  const uri = opaqueEphemeralDiffModelUri(role, nextEphemeralDiffModelId);
  const model = monaco.editor.createModel(text, languageId, uri);
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  activeEphemeralDiffModels.add(model);
  return model;
}

export function disposeEphemeralDiffModel(
  model: monaco.editor.ITextModel | null | undefined,
): void {
  if (!model) return;
  activeEphemeralDiffModels.delete(model);
  const uriScheme = (model as { uri?: { scheme?: string } }).uri?.scheme;
  // Never dispose retained authoritative document models through the ephemeral helper.
  if (uriScheme === READONLY_MODEL_SCHEME) {
    return;
  }
  if (
    !(
      typeof (model as { isDisposed?: () => boolean }).isDisposed === 'function' &&
      (model as { isDisposed: () => boolean }).isDisposed()
    )
  ) {
    model.dispose();
  }
}

export function getEphemeralDiffModelCount(): number {
  for (const model of Array.from(activeEphemeralDiffModels)) {
    if (
      typeof (model as { isDisposed?: () => boolean }).isDisposed === 'function' &&
      (model as { isDisposed: () => boolean }).isDisposed()
    ) {
      activeEphemeralDiffModels.delete(model);
    }
  }
  return activeEphemeralDiffModels.size;
}

export function getRetainedModelCount(): number {
  return monaco.editor.getModels().length;
}

export function disposeAllDetachedModels(): void {
  retainedDocumentMetadata.clear();
  clearAllRetainedViewStates();
  for (const model of Array.from(activeEphemeralDiffModels)) {
    disposeEphemeralDiffModel(model);
  }
  activeEphemeralDiffModels.clear();
  for (const model of monaco.editor.getModels()) {
    if (
      !(
        typeof (model as { isDisposed?: () => boolean }).isDisposed === 'function' &&
        (model as { isDisposed: () => boolean }).isDisposed()
      )
    ) {
      model.dispose();
    }
  }
}

export { monaco };
