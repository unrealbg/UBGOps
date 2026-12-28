export const EDITOR_WINDOW_STATE_EVENT = 'ubgops://editor-window-state';
export const EDITOR_WINDOW_INTENT_EVENT = 'ubgops://editor-window-intent';
export const EDITOR_WINDOW_LIFECYCLE_EVENT = 'ubgops://editor-window-lifecycle';
export const EDITOR_WINDOW_CLOSE_REQUESTED_EVENT = 'ubgops://editor-window-close-requested';

export type {
  DetachedAuthorityHandleProjection,
  DetachedConflictRecoveryDraftPatch,
  DetachedConflictRecoveryProjection,
  DetachedConflictRecoveryProjection as ConflictRecoveryProjection,
  DetachedConflictRemoteSnapshotProjection,
  DetachedConflictResolutionDraftProjection,
  DetachedDocumentFlushEntry,
  DetachedDocumentTabProjection,
  DetachedEditorIntent,
  DetachedEditorIntentEnvelope,
  DetachedEditorReadyAck,
  DetachedEditorStateEnvelope,
  DetachedEditorUiPreferences,
  DetachedHistoryBudgetProjection,
  DetachedHistoryVersionProjection,
  DetachedLastSettledSaveProjection,
  DetachedPendingOpenProjection,
  DetachedPresentationPhase,
  DetachedQuickOpenFileProjection,
  DetachedSavePlanProjection,
  DetachedSessionOwnerTuple,
  EditorWindowCloseRequestedPayload,
  EditorWindowLifecycleEvent,
  EditorWindowLifecycleKind,
  OpenDetachedEditorWindowRequest,
  OpenDetachedEditorWindowResult,
} from '@ubgops/protocol';
