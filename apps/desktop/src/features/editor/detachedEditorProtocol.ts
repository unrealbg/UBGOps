import type {
  ConflictRecoveryDraftPatch,
  ConflictRecoveryState,
  PendingReadOnlyOpen,
  ReadOnlyDocumentTab,
  SessionHistoryBudgetStats,
  SessionHistoryVersion,
} from './ReadOnlyEditorRegistry';
import type { QuickOpenRemoteFile } from './ReadOnlyEditorPanel';

export const EDITOR_WINDOW_STATE_EVENT = 'ubgops://editor-window-state';
export const EDITOR_WINDOW_INTENT_EVENT = 'ubgops://editor-window-intent';
export const EDITOR_WINDOW_LIFECYCLE_EVENT = 'ubgops://editor-window-lifecycle';
export const EDITOR_WINDOW_CLOSE_REQUESTED_EVENT = 'ubgops://editor-window-close-requested';

export type DetachedPresentationPhase = 'detaching' | 'detached' | 'reattaching';

export interface DetachedEditorUiPreferences {
  readonly viewMode: 'editor' | 'diff' | 'history' | 'recovery' | null;
  readonly fontSize: number | null;
  readonly wordWrap: 'off' | 'on' | null;
}

export interface DetachedEditorStateEnvelope {
  readonly windowEpoch: number;
  readonly stateSeq: number;
  readonly ackedIntentSeq: number;
  readonly appliedFlushId: string | null;
  readonly flushRequestId: string | null;
  readonly presentationPhase: DetachedPresentationPhase;
  readonly hostId: string;
  readonly hostDisplayName: string;
  readonly hostConnected: boolean;
  readonly canPromoteToEditable: boolean;
  readonly canOpenFiles: boolean;
  readonly currentDirectoryPath: string | null;
  readonly availableFiles: readonly QuickOpenRemoteFile[];
  readonly activeTransferCount: number;
  readonly closeAdmissionFrozen: boolean;
  readonly editingFrozen: boolean;
  readonly undoResetNotice: string | null;
  readonly syncError: string | null;
  readonly totalOpenCount: number;
  readonly activeTabId: string | null;
  readonly error: string | null;
  readonly tabs: readonly ReadOnlyDocumentTab[];
  readonly pendingOpens: readonly PendingReadOnlyOpen[];
  readonly historyByDocId: Readonly<Record<string, readonly SessionHistoryVersion[]>>;
  readonly historyBudget: SessionHistoryBudgetStats;
  readonly viewStateByDocId: Readonly<Record<string, unknown>>;
  readonly uiState?: DetachedEditorUiPreferences | null;
}

export interface DetachedDocumentFlushEntry {
  readonly documentId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly draftTextLf: string;
  readonly baseBufferGeneration: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly viewState: unknown | null;
}

export type DetachedEditorIntent =
  | {
      readonly kind: 'activationAck';
      readonly flushId: string | null;
    }
  | {
      readonly kind: 'syncDraftBuffer';
      readonly documentId: string;
      readonly hostSessionId: string;
      readonly sftpSessionId: string;
      readonly draftTextLf: string;
      readonly baseBufferGeneration: number;
      readonly canUndo: boolean;
      readonly canRedo: boolean;
      readonly viewState: unknown | null;
      readonly flushId: string | null;
    }
  | {
      readonly kind: 'flushResponse';
      readonly flushId: string;
      readonly documents: readonly DetachedDocumentFlushEntry[];
      readonly activeTabId: string | null;
      readonly viewMode: 'editor' | 'diff' | 'history' | 'recovery' | null;
      readonly fontSize: number | null;
      readonly wordWrap: 'off' | 'on' | null;
    }
  | {
      readonly kind: 'selectTab';
      readonly documentId: string;
    }
  | {
      readonly kind: 'changeLanguage';
      readonly documentId: string;
      readonly languageId: string;
    }
  | {
      readonly kind: 'promoteToEditable';
      readonly documentId: string;
      readonly hostSessionId: string;
      readonly sftpSessionId: string;
    }
  | {
      readonly kind: 'prepareSave';
      readonly documentId: string;
      readonly hostSessionId: string;
      readonly sftpSessionId: string;
      readonly expectedBufferGeneration: number;
      readonly flushId: string;
      readonly draftTextLf: string;
      readonly canUndo: boolean;
      readonly canRedo: boolean;
    }
  | {
      readonly kind: 'cancelSaveApproval';
      readonly documentId: string;
    }
  | {
      readonly kind: 'approveSave';
      readonly documentId: string;
      readonly hostSessionId: string;
      readonly sftpSessionId: string;
      readonly expectedBufferGeneration: number;
    }
  | {
      readonly kind: 'reloadDocument';
      readonly documentId: string;
      readonly hostSessionId: string;
      readonly sftpSessionId: string;
      readonly allowDirtyDiscard: boolean;
    }
  | {
      readonly kind: 'discardChanges';
      readonly documentId: string;
      readonly expectedBufferGeneration: number;
    }
  | {
      readonly kind: 'closeTab';
      readonly documentId: string;
      readonly forceDiscard: boolean;
      readonly expectedBufferGeneration: number | null;
    }
  | {
      readonly kind: 'closeAllHostTabs';
      readonly forceDiscard: boolean;
    }
  | {
      readonly kind: 'startConflictRecovery';
      readonly documentId: string;
      readonly hostSessionId: string;
      readonly sftpSessionId: string;
      readonly expectedBufferGeneration: number;
    }
  | {
      readonly kind: 'updateConflictRecoveryDraft';
      readonly documentId: string;
      readonly recoveryId: string;
      readonly patch: ConflictRecoveryDraftPatch;
    }
  | {
      readonly kind: 'applyConflictRecovery';
      readonly documentId: string;
      readonly recoveryId: string;
      readonly resolvedText: string;
      readonly unresolvedCount: number;
      readonly expectedBufferGeneration: number;
      readonly expectedHostSessionId: string | null;
      readonly expectedSftpSessionId: string | null;
      readonly expectedRemoteDocumentId: string | null;
    }
  | {
      readonly kind: 'cancelConflictRecovery';
      readonly documentId: string;
    }
  | {
      readonly kind: 'restoreHistoryVersion';
      readonly documentId: string;
      readonly versionId: string;
      readonly expectedBufferGeneration: number;
      readonly expectedHostSessionId: string | null;
      readonly expectedSftpSessionId: string | null;
    }
  | {
      readonly kind: 'openQuickFile';
      readonly path: string;
    }
  | {
      readonly kind: 'cancelPendingOpen';
      readonly requestId: string;
    }
  | {
      readonly kind: 'dismissError';
    }
  | {
      readonly kind: 'dismissAuditWarning';
      readonly documentId: string;
    }
  | {
      readonly kind: 'revealFilesInMain';
    }
  | {
      readonly kind: 'reportConfirmDialogOpen';
      readonly open: boolean;
    }
  | {
      readonly kind: 'requestReattach';
      readonly reason: 'dock' | 'osClose' | 'hostSwitch';
      readonly flushId: string;
      readonly documents: readonly DetachedDocumentFlushEntry[];
      readonly activeTabId: string | null;
      readonly viewMode: 'editor' | 'diff' | 'history' | 'recovery' | null;
      readonly fontSize: number | null;
      readonly wordWrap: 'off' | 'on' | null;
    };

export interface DetachedEditorIntentEnvelope {
  readonly windowEpoch: number;
  readonly seq: number;
  readonly intent: DetachedEditorIntent;
}

export interface OpenDetachedEditorWindowRequest {
  readonly hostId: string;
  readonly hostDisplayName: string;
  readonly initialState: DetachedEditorStateEnvelope;
}

export interface OpenDetachedEditorWindowResult {
  readonly windowEpoch: number;
  readonly title: string;
  readonly created: boolean;
}

export interface DetachedEditorReadyAck {
  readonly windowEpoch: number;
  readonly initialState: DetachedEditorStateEnvelope;
}

export type EditorWindowLifecycleKind =
  | 'ready'
  | 'closeRequested'
  | 'closed'
  | 'destroyedUnexpectedly';

export interface EditorWindowLifecycleEvent {
  readonly windowEpoch: number;
  readonly kind: EditorWindowLifecycleKind;
}

export interface EditorWindowCloseRequestedPayload {
  readonly windowEpoch: number;
}

export type ConflictRecoveryProjection = ConflictRecoveryState;
