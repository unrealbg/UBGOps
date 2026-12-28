//! Wire DTOs for the detached editor window IPC contract.
//!
//! `serde_json` is intentionally not a dependency of `ubgops-model`, so dynamic JSON
//! payloads (Monaco view states, three-way merge projections, and conflict draft patches)
//! use [`DetachedJsonValue`] while exposing strongly typed `ts-rs` projections for
//! TypeScript codegen.

use crate::{FileOperationPlan, TextNewline};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;

/// Pure-`serde` representation of an arbitrary JSON value for detached editor IPC fields.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DetachedJsonValue {
    Null,
    Bool(bool),
    Unsigned(u64),
    Signed(i64),
    Float(f64),
    String(String),
    Array(Vec<DetachedJsonValue>),
    Object(BTreeMap<String, DetachedJsonValue>),
}

impl DetachedJsonValue {
    pub fn is_object(&self) -> bool {
        matches!(self, Self::Object(_))
    }
}

/// TypeScript projection of `MergeEncodingMetadata` for detached conflict recovery payloads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedMergeEncodingMetadata {
    pub newline: TextNewline,
    pub bom: bool,
}

/// TypeScript projection of `EncodingDifferenceSummary` for detached conflict recovery payloads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedEncodingDifferenceSummary {
    pub base: DetachedMergeEncodingMetadata,
    pub local: DetachedMergeEncodingMetadata,
    pub remote: DetachedMergeEncodingMetadata,
    pub base_has_trailing_newline: bool,
    pub local_has_trailing_newline: bool,
    pub remote_has_trailing_newline: bool,
    pub newline_differs: bool,
    pub bom_differs: bool,
    pub trailing_newline_differs: bool,
    pub differs: bool,
    pub target_newline: TextNewline,
    pub target_bom: bool,
    pub summary: String,
}

/// TypeScript projection of `MergeConflictRegion` for detached conflict recovery payloads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedMergeConflictRegion {
    pub id: String,
    pub index: u32,
    pub base_start_line: u32,
    pub base_end_line: u32,
    pub base_text: String,
    pub local_text: String,
    pub remote_text: String,
}

/// TypeScript projection of `ThreeWayMergeSegment` for detached conflict recovery payloads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DetachedThreeWayMergeSegment {
    Resolved {
        text: String,
        #[ts(type = "'base' | 'local' | 'remote' | 'bothIdentical'")]
        source: String,
    },
    Conflict {
        region: DetachedMergeConflictRegion,
    },
}

/// TypeScript projection of `MergeFallbackReason` for detached conflict recovery payloads.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DetachedMergeFallbackReason {
    LineBoundExceeded,
    ByteBoundExceeded,
    ComplexityBoundExceeded,
}

/// TypeScript projection of `ThreeWayMergeResult` for detached conflict recovery payloads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedThreeWayMergeResult {
    #[ts(type = "readonly DetachedThreeWayMergeSegment[]")]
    pub segments: Vec<DetachedThreeWayMergeSegment>,
    #[ts(type = "readonly DetachedMergeConflictRegion[]")]
    pub conflicts: Vec<DetachedMergeConflictRegion>,
    pub auto_resolved_count: u32,
    pub identical_concurrent_count: u32,
    pub has_auto_composed_changes: bool,
    pub fallback_to_manual: bool,
    pub fallback_reason: Option<DetachedMergeFallbackReason>,
    pub encoding_diff: DetachedEncodingDifferenceSummary,
}

/// TypeScript projection of `ConflictRecoveryDraftPatch` for detached conflict draft updates.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedConflictRecoveryDraftPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(
        optional,
        type = "Readonly<Record<string, 'unresolved' | 'local' | 'remote' | 'bothLocalFirst' | 'bothRemoteFirst'>>"
    )]
    pub choices: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selected_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub manual_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub manual_mode_explicit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub manual_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(
        optional = nullable,
        type = "'local-vs-remote' | 'base-vs-local' | 'base-vs-remote' | 'remote-vs-proposed' | null"
    )]
    pub inspection_pair: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DetachedPresentationPhase {
    Detaching,
    Detached,
    Reattaching,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedQuickOpenFileProjection {
    pub name: String,
    pub display_name: String,
    pub path: String,
    pub size_bytes: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedPendingOpenProjection {
    pub request_id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedSessionOwnerTuple {
    pub host_id: String,
    pub host_session_id: String,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedAuthorityHandleProjection {
    pub document_id: String,
    pub session: DetachedSessionOwnerTuple,
    pub path: String,
    #[ts(type = "number")]
    pub authority_generation: u64,
    pub usable: bool,
    #[ts(type = "'active' | 'staleCleanupRequired' | 'executionAmbiguous'")]
    pub ownership_state: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedSavePlanProjection {
    pub session: DetachedSessionOwnerTuple,
    pub plan: FileOperationPlan,
    pub snapshot_text: String,
    #[ts(type = "number")]
    pub buffer_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub baseline_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub newline: Option<TextNewline>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bom: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedLastSettledSaveProjection {
    #[ts(type = "number")]
    pub save_op_id: u64,
    #[ts(type = "'confirmed' | 'failed' | 'conflict' | 'cancelled' | 'outcomeUnknown'")]
    pub outcome: String,
    pub approved_snapshot_text: String,
    #[ts(type = "number")]
    pub approved_buffer_generation: u64,
    pub authority_document_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedConflictRemoteSnapshotProjection {
    pub authority: DetachedAuthorityHandleProjection,
    pub text: String,
    #[ts(type = "number")]
    pub original_bytes: u64,
    pub newline: TextNewline,
    pub bom: bool,
    #[ts(type = "number")]
    pub max_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub content_sha256: Option<String>,
    pub acquired_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedConflictResolutionDraftProjection {
    #[ts(
        type = "Readonly<Record<string, 'unresolved' | 'local' | 'remote' | 'bothLocalFirst' | 'bothRemoteFirst'>>"
    )]
    pub choices: BTreeMap<String, String>,
    pub selected_index: u32,
    pub manual_mode: bool,
    pub manual_mode_explicit: bool,
    pub manual_text: Option<String>,
    #[ts(
        type = "'local-vs-remote' | 'base-vs-local' | 'base-vs-remote' | 'remote-vs-proposed' | null"
    )]
    pub inspection_pair: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedConflictRecoveryProjection {
    pub recovery_id: String,
    pub document_id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
    #[ts(type = "number")]
    pub local_buffer_generation: u64,
    #[ts(type = "number | null")]
    pub model_generation: Option<u64>,
    pub original_baseline_text: String,
    pub original_authority_document_id: Option<String>,
    pub original_newline: TextNewline,
    pub original_bom: bool,
    pub local_draft_text: String,
    #[ts(type = "'acquiringRemote' | 'cancelling' | 'resolving' | 'acquisitionFailed'")]
    pub phase: String,
    pub remote_revision: Option<DetachedConflictRemoteSnapshotProjection>,
    #[ts(type = "DetachedThreeWayMergeResult | null")]
    pub merge_result: Option<DetachedJsonValue>,
    pub resolution_draft: DetachedConflictResolutionDraftProjection,
    #[ts(
        type = "'remoteDeleted' | 'remoteReplaced' | 'unsupportedEncoding' | 'payloadTooLarge' | 'permissionDenied' | 'sftpInterrupted' | 'authorityCleanupFailed' | 'mutationFenceBlocked' | 'authorityChanged' | 'capacityExhausted' | 'other' | null"
    )]
    pub failure_kind: Option<String>,
    pub failure_message: Option<String>,
    pub started_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedDocumentTabProjection {
    pub id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
    pub display_name: String,
    pub text: String,
    #[ts(type = "number")]
    pub original_bytes: u64,
    pub newline: TextNewline,
    pub bom: bool,
    #[ts(type = "number")]
    pub max_bytes: u64,
    pub modified_at: Option<String>,
    pub permissions: Option<String>,
    pub language_id: String,
    pub language_label: String,
    pub disconnected: bool,
    pub editable: bool,
    #[ts(
        type = "'readOnly' | 'openingForEdit' | 'editableClean' | 'editableModified' | 'savePreparation' | 'cancellingSave' | 'saving' | 'saveConfirmed' | 'reloading' | 'conflictDetected' | 'saveFailed' | 'outcomeUnknown' | 'disconnected'"
    )]
    pub edit_state: String,
    #[ts(type = "'none' | 'confirmed' | 'failed' | 'conflict' | 'outcomeUnknown'")]
    pub last_save_outcome: String,
    #[ts(type = "number | null")]
    pub active_save_op_id: Option<u64>,
    pub refresh_pending: bool,
    pub reload_pending: bool,
    pub edit_document_id: Option<String>,
    pub retained_authority: Option<DetachedAuthorityHandleProjection>,
    pub baseline_text: String,
    pub draft_text: String,
    pub dirty: bool,
    #[ts(type = "number")]
    pub buffer_generation: u64,
    #[ts(type = "number")]
    pub model_revision: u64,
    pub save_plan: Option<DetachedSavePlanProjection>,
    pub active_transfer_job_id: Option<String>,
    pub edit_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub audit_warning: Option<String>,
    pub stale_revision: bool,
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub authority_expired: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub baseline_content_sha256: Option<String>,
    pub can_undo: bool,
    pub can_redo: bool,
    pub last_saved_at: Option<String>,
    pub last_settled_save: Option<DetachedLastSettledSaveProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub conflict_recovery: Option<DetachedConflictRecoveryProjection>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedHistoryVersionProjection {
    pub version_id: String,
    #[ts(type = "number")]
    pub sequence: u64,
    pub document_id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
    #[ts(type = "'confirmedRemote' | 'localDraft' | 'uncertainOutcome'")]
    pub provenance: String,
    #[ts(
        type = "'initialOpen' | 'promoteToEditable' | 'reloadConfirmed' | 'saveConfirmed' | 'preSaveDraft' | 'preRestoreCheckpoint' | 'preDiscardCheckpoint' | 'preReloadCheckpoint' | 'outcomeUnknown' | 'conflictRemoteAcquired' | 'preConflictApplyCheckpoint' | 'preWindowTransferCheckpoint'"
    )]
    pub capture_reason: String,
    pub label: String,
    pub captured_at: String,
    pub text: String,
    #[ts(type = "number")]
    pub payload_bytes: u64,
    #[ts(type = "number")]
    pub encoded_bytes: u64,
    pub newline: TextNewline,
    pub bom: bool,
    pub has_trailing_newline: bool,
    pub revision_document_id: Option<String>,
    #[ts(type = "number | null")]
    pub save_op_id: Option<u64>,
    #[ts(type = "number")]
    pub buffer_generation: u64,
    #[ts(type = "number")]
    pub model_revision: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedHistoryBudgetProjection {
    pub total_versions: u32,
    #[ts(type = "number")]
    pub total_payload_bytes: u64,
    #[ts(type = "number")]
    pub max_aggregate_bytes: u64,
    pub max_versions_per_document: u32,
    pub document_count: u32,
    #[ts(type = "number")]
    pub eviction_count: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedEditorUiPreferences {
    #[ts(type = "'editor' | 'diff' | 'history' | 'recovery' | null")]
    pub view_mode: Option<String>,
    pub font_size: Option<u16>,
    #[ts(type = "'off' | 'on' | null")]
    pub word_wrap: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedEditorStateEnvelope {
    #[ts(type = "number")]
    pub window_epoch: u64,
    #[ts(type = "number")]
    pub state_seq: u64,
    #[ts(type = "number")]
    pub acked_intent_seq: u64,
    pub applied_flush_id: Option<String>,
    pub flush_request_id: Option<String>,
    pub presentation_phase: DetachedPresentationPhase,
    pub host_id: String,
    pub host_display_name: String,
    pub host_connected: bool,
    pub can_promote_to_editable: bool,
    pub can_open_files: bool,
    pub current_directory_path: Option<String>,
    #[ts(type = "readonly DetachedQuickOpenFileProjection[]")]
    pub available_files: Vec<DetachedQuickOpenFileProjection>,
    pub active_transfer_count: u32,
    pub close_admission_frozen: bool,
    pub editing_frozen: bool,
    pub undo_reset_notice: Option<String>,
    pub sync_error: Option<String>,
    pub total_open_count: u32,
    pub active_tab_id: Option<String>,
    pub error: Option<String>,
    #[ts(type = "readonly DetachedDocumentTabProjection[]")]
    pub tabs: Vec<DetachedDocumentTabProjection>,
    #[ts(type = "readonly DetachedPendingOpenProjection[]")]
    pub pending_opens: Vec<DetachedPendingOpenProjection>,
    #[ts(type = "Readonly<Record<string, readonly DetachedHistoryVersionProjection[]>>")]
    pub history_by_doc_id: BTreeMap<String, Vec<DetachedHistoryVersionProjection>>,
    pub history_budget: DetachedHistoryBudgetProjection,
    #[ts(type = "Readonly<Record<string, unknown>>")]
    pub view_state_by_doc_id: BTreeMap<String, DetachedJsonValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub ui_state: Option<DetachedEditorUiPreferences>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedDocumentFlushEntry {
    pub document_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub draft_text_lf: String,
    #[ts(type = "number")]
    pub base_buffer_generation: u64,
    pub can_undo: bool,
    pub can_redo: bool,
    #[ts(type = "unknown | null")]
    pub view_state: Option<DetachedJsonValue>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum DetachedEditorIntent {
    ActivationAck {
        flush_id: Option<String>,
    },
    SyncDraftBuffer {
        document_id: String,
        host_session_id: String,
        sftp_session_id: String,
        draft_text_lf: String,
        #[ts(type = "number")]
        base_buffer_generation: u64,
        can_undo: bool,
        can_redo: bool,
        #[ts(type = "unknown | null")]
        view_state: Option<DetachedJsonValue>,
        flush_id: Option<String>,
    },
    FlushResponse {
        flush_id: String,
        #[ts(type = "readonly DetachedDocumentFlushEntry[]")]
        documents: Vec<DetachedDocumentFlushEntry>,
        active_tab_id: Option<String>,
        #[ts(type = "'editor' | 'diff' | 'history' | 'recovery' | null")]
        view_mode: Option<String>,
        font_size: Option<u16>,
        #[ts(type = "'off' | 'on' | null")]
        word_wrap: Option<String>,
    },
    SelectTab {
        document_id: String,
    },
    ChangeLanguage {
        document_id: String,
        language_id: String,
    },
    PromoteToEditable {
        document_id: String,
        host_session_id: String,
        sftp_session_id: String,
    },
    PrepareSave {
        document_id: String,
        host_session_id: String,
        sftp_session_id: String,
        #[ts(type = "number")]
        expected_buffer_generation: u64,
        flush_id: String,
        draft_text_lf: String,
        can_undo: bool,
        can_redo: bool,
    },
    CancelSaveApproval {
        document_id: String,
    },
    ApproveSave {
        document_id: String,
        host_session_id: String,
        sftp_session_id: String,
        #[ts(type = "number")]
        expected_buffer_generation: u64,
    },
    ReloadDocument {
        document_id: String,
        host_session_id: String,
        sftp_session_id: String,
        allow_dirty_discard: bool,
    },
    DiscardChanges {
        document_id: String,
        #[ts(type = "number")]
        expected_buffer_generation: u64,
    },
    CloseTab {
        document_id: String,
        force_discard: bool,
        #[ts(type = "number | null")]
        expected_buffer_generation: Option<u64>,
    },
    CloseAllHostTabs {
        force_discard: bool,
    },
    StartConflictRecovery {
        document_id: String,
        host_session_id: String,
        sftp_session_id: String,
        #[ts(type = "number")]
        expected_buffer_generation: u64,
    },
    UpdateConflictRecoveryDraft {
        document_id: String,
        recovery_id: String,
        #[ts(type = "DetachedConflictRecoveryDraftPatch")]
        patch: DetachedJsonValue,
    },
    ApplyConflictRecovery {
        document_id: String,
        recovery_id: String,
        resolved_text: String,
        unresolved_count: u32,
        #[ts(type = "number")]
        expected_buffer_generation: u64,
        expected_host_session_id: Option<String>,
        expected_sftp_session_id: Option<String>,
        expected_remote_document_id: Option<String>,
    },
    CancelConflictRecovery {
        document_id: String,
    },
    RestoreHistoryVersion {
        document_id: String,
        version_id: String,
        #[ts(type = "number")]
        expected_buffer_generation: u64,
        expected_host_session_id: Option<String>,
        expected_sftp_session_id: Option<String>,
    },
    OpenQuickFile {
        path: String,
    },
    CancelPendingOpen {
        request_id: String,
    },
    DismissError,
    DismissAuditWarning {
        document_id: String,
    },
    RevealFilesInMain,
    ReportConfirmDialogOpen {
        open: bool,
    },
    RequestReattach {
        #[ts(type = "'dock' | 'osClose' | 'hostSwitch'")]
        reason: String,
        flush_id: String,
        #[ts(type = "readonly DetachedDocumentFlushEntry[]")]
        documents: Vec<DetachedDocumentFlushEntry>,
        active_tab_id: Option<String>,
        #[ts(type = "'editor' | 'diff' | 'history' | 'recovery' | null")]
        view_mode: Option<String>,
        font_size: Option<u16>,
        #[ts(type = "'off' | 'on' | null")]
        word_wrap: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedEditorIntentEnvelope {
    #[ts(type = "number")]
    pub window_epoch: u64,
    #[ts(type = "number")]
    pub seq: u64,
    pub intent: DetachedEditorIntent,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenDetachedEditorWindowRequest {
    pub host_id: String,
    pub host_display_name: String,
    pub initial_state: DetachedEditorStateEnvelope,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OpenDetachedEditorWindowResult {
    #[ts(type = "number")]
    pub window_epoch: u64,
    pub title: String,
    pub created: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DetachedEditorReadyAck {
    #[ts(type = "number")]
    pub window_epoch: u64,
    pub initial_state: DetachedEditorStateEnvelope,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum EditorWindowLifecycleKind {
    Ready,
    CloseRequested,
    Closed,
    DestroyedUnexpectedly,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EditorWindowLifecycleEvent {
    #[ts(type = "number")]
    pub window_epoch: u64,
    pub kind: EditorWindowLifecycleKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EditorWindowCloseRequestedPayload {
    #[ts(type = "number")]
    pub window_epoch: u64,
}
