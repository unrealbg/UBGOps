use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use ubgops_model::{AppError, ErrorCode, FileOperationPlan, TextNewline};

const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const MAIN_WINDOW_LABEL: &str = "main";
pub const EDITOR_WINDOW_LABEL: &str = "editor";

pub const EDITOR_WINDOW_STATE_EVENT: &str = "ubgops://editor-window-state";
pub const EDITOR_WINDOW_INTENT_EVENT: &str = "ubgops://editor-window-intent";
pub const EDITOR_WINDOW_LIFECYCLE_EVENT: &str = "ubgops://editor-window-lifecycle";
pub const EDITOR_WINDOW_CLOSE_REQUESTED_EVENT: &str = "ubgops://editor-window-close-requested";

pub const EDITOR_INITIAL_WIDTH: f64 = 1024.0;
pub const EDITOR_INITIAL_HEIGHT: f64 = 720.0;
pub const EDITOR_MIN_WIDTH: f64 = 640.0;
pub const EDITOR_MIN_HEIGHT: f64 = 480.0;

pub const MAX_STATE_ENVELOPE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_INTENT_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_TABS_PER_ENVELOPE: usize = 8;
pub const MAX_PENDING_OPENS_PER_ENVELOPE: usize = 32;
pub const MAX_AVAILABLE_FILES_PER_ENVELOPE: usize = 2000;
pub const MAX_HISTORY_VERSIONS_PER_DOC: usize = 5;
pub const MAX_VIEW_STATE_BYTES: usize = 128 * 1024;
pub const MAX_TITLE_DISPLAY_CHARS: usize = 96;

pub fn sanitize_editor_window_title(host_display_name: &str) -> String {
    let cleaned: String = host_display_name
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !(code < 32
                || code == 127
                || code == 0x061c
                || code == 0x200e
                || code == 0x200f
                || (0x202a..=0x202e).contains(&code)
                || (0x2066..=0x2069).contains(&code))
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return "UBGOps Editor".to_string();
    }
    let truncated: String = trimmed.chars().take(MAX_TITLE_DISPLAY_CHARS).collect();
    format!("UBGOps Editor — {truncated}")
}

fn validate_non_empty_id(value: &str, label: &str) -> Result<(), AppError> {
    if value.is_empty() || value.len() > 256 {
        return Err(AppError::new(
            ErrorCode::Validation,
            format!("Invalid {label} identifier."),
        ));
    }
    Ok(())
}

fn validate_view_state(view_state: &Option<serde_json::Value>) -> Result<(), AppError> {
    if let Some(value) = view_state {
        if !value.is_object() {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Editor view state must be an object.",
            ));
        }
        let encoded = serde_json::to_vec(value)
            .map_err(|_| AppError::new(ErrorCode::Validation, "Invalid editor view state."))?;
        if encoded.len() > MAX_VIEW_STATE_BYTES {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Editor view state exceeds the safety bound.",
            ));
        }
    }
    Ok(())
}

fn reject_forbidden_json_keys(value: &serde_json::Value, depth: usize) -> Result<(), AppError> {
    if depth > 16 {
        return Err(AppError::new(
            ErrorCode::Validation,
            "Structured editor payload exceeds nesting bound.",
        ));
    }
    match value {
        serde_json::Value::Object(map) => {
            for (key, nested) in map {
                let lower = key.to_ascii_lowercase();
                if lower.contains("password")
                    || lower.contains("passphrase")
                    || lower.contains("privatekey")
                    || lower == "credential"
                    || lower == "secret"
                {
                    return Err(AppError::new(
                        ErrorCode::Policy,
                        "Detached editor payload contains a prohibited credential field.",
                    ));
                }
                reject_forbidden_json_keys(nested, depth + 1)?;
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                reject_forbidden_json_keys(item, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DetachedPresentationPhase {
    Detaching,
    Detached,
    Reattaching,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedQuickOpenFileProjection {
    pub name: String,
    pub display_name: String,
    pub path: String,
    pub size_bytes: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedPendingOpenProjection {
    pub request_id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedSessionOwnerTuple {
    pub host_id: String,
    pub host_session_id: String,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedAuthorityHandleProjection {
    pub document_id: String,
    pub session: DetachedSessionOwnerTuple,
    pub path: String,
    pub authority_generation: u64,
    pub usable: bool,
    pub ownership_state: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedSavePlanProjection {
    pub session: DetachedSessionOwnerTuple,
    pub plan: FileOperationPlan,
    pub snapshot_text: String,
    pub buffer_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newline: Option<TextNewline>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bom: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedLastSettledSaveProjection {
    pub save_op_id: u64,
    pub outcome: String,
    pub approved_snapshot_text: String,
    pub approved_buffer_generation: u64,
    pub authority_document_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedConflictRemoteSnapshotProjection {
    pub authority: DetachedAuthorityHandleProjection,
    pub text: String,
    pub original_bytes: u64,
    pub newline: TextNewline,
    pub bom: bool,
    pub max_bytes: u64,
    pub acquired_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedConflictResolutionDraftProjection {
    pub choices: BTreeMap<String, String>,
    pub selected_index: u32,
    pub manual_mode: bool,
    pub manual_mode_explicit: bool,
    pub manual_text: Option<String>,
    pub inspection_pair: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedConflictRecoveryProjection {
    pub recovery_id: String,
    pub document_id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
    pub local_buffer_generation: u64,
    pub model_generation: Option<u64>,
    pub original_baseline_text: String,
    pub original_authority_document_id: Option<String>,
    pub original_newline: TextNewline,
    pub original_bom: bool,
    pub local_draft_text: String,
    pub phase: String,
    pub remote_revision: Option<DetachedConflictRemoteSnapshotProjection>,
    pub merge_result: Option<serde_json::Value>,
    pub resolution_draft: DetachedConflictResolutionDraftProjection,
    pub failure_kind: Option<String>,
    pub failure_message: Option<String>,
    pub started_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedDocumentTabProjection {
    pub id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
    pub display_name: String,
    pub text: String,
    pub original_bytes: u64,
    pub newline: TextNewline,
    pub bom: bool,
    pub max_bytes: u64,
    pub modified_at: Option<String>,
    pub permissions: Option<String>,
    pub language_id: String,
    pub language_label: String,
    pub disconnected: bool,
    pub editable: bool,
    pub edit_state: String,
    pub last_save_outcome: String,
    pub active_save_op_id: Option<u64>,
    pub refresh_pending: bool,
    pub reload_pending: bool,
    pub edit_document_id: Option<String>,
    pub retained_authority: Option<DetachedAuthorityHandleProjection>,
    pub baseline_text: String,
    pub draft_text: String,
    pub dirty: bool,
    pub buffer_generation: u64,
    pub model_revision: u64,
    pub save_plan: Option<DetachedSavePlanProjection>,
    pub active_transfer_job_id: Option<String>,
    pub edit_error: Option<String>,
    pub stale_revision: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub last_saved_at: Option<String>,
    pub last_settled_save: Option<DetachedLastSettledSaveProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_recovery: Option<DetachedConflictRecoveryProjection>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedHistoryVersionProjection {
    pub version_id: String,
    pub sequence: u64,
    pub document_id: String,
    pub host_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub path: String,
    pub provenance: String,
    pub capture_reason: String,
    pub label: String,
    pub captured_at: String,
    pub text: String,
    pub payload_bytes: u64,
    pub encoded_bytes: u64,
    pub newline: TextNewline,
    pub bom: bool,
    pub has_trailing_newline: bool,
    pub revision_document_id: Option<String>,
    pub save_op_id: Option<u64>,
    pub buffer_generation: u64,
    pub model_revision: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedHistoryBudgetProjection {
    pub total_versions: u32,
    pub total_payload_bytes: u64,
    pub max_aggregate_bytes: u64,
    pub max_versions_per_document: u32,
    pub document_count: u32,
    pub eviction_count: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedEditorUiPreferences {
    pub view_mode: Option<String>,
    pub font_size: Option<u16>,
    pub word_wrap: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedEditorStateEnvelope {
    pub window_epoch: u64,
    pub state_seq: u64,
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
    pub available_files: Vec<DetachedQuickOpenFileProjection>,
    pub active_transfer_count: u32,
    pub close_admission_frozen: bool,
    pub editing_frozen: bool,
    pub undo_reset_notice: Option<String>,
    pub sync_error: Option<String>,
    pub total_open_count: u32,
    pub active_tab_id: Option<String>,
    pub error: Option<String>,
    pub tabs: Vec<DetachedDocumentTabProjection>,
    pub pending_opens: Vec<DetachedPendingOpenProjection>,
    pub history_by_doc_id: BTreeMap<String, Vec<DetachedHistoryVersionProjection>>,
    pub history_budget: DetachedHistoryBudgetProjection,
    pub view_state_by_doc_id: BTreeMap<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_state: Option<DetachedEditorUiPreferences>,
}

impl DetachedEditorStateEnvelope {
    fn validate(&self) -> Result<(), AppError> {
        validate_non_empty_id(&self.host_id, "host")?;
        if self.window_epoch == 0 || self.window_epoch > MAX_JS_SAFE_INTEGER {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor window epoch is out of bounds.",
            ));
        }
        if self.state_seq > MAX_JS_SAFE_INTEGER || self.acked_intent_seq > MAX_JS_SAFE_INTEGER {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor sequence number is out of bounds.",
            ));
        }
        if self.tabs.len() > MAX_TABS_PER_ENVELOPE {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor tab count exceeds the eight-document quota.",
            ));
        }
        if self.pending_opens.len() > MAX_PENDING_OPENS_PER_ENVELOPE {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor pending open count exceeds limit.",
            ));
        }
        if self.available_files.len() > MAX_AVAILABLE_FILES_PER_ENVELOPE {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor file picker listing exceeds limit.",
            ));
        }
        for tab in &self.tabs {
            if tab.host_id != self.host_id {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor envelope attempted to mix documents from another host.",
                ));
            }
            if let Some(recovery) = &tab.conflict_recovery {
                if recovery.host_id != self.host_id || recovery.document_id != tab.id {
                    return Err(AppError::new(
                        ErrorCode::Policy,
                        "Detached editor conflict recovery scope mismatch.",
                    ));
                }
                if let Some(merge_result) = &recovery.merge_result {
                    reject_forbidden_json_keys(merge_result, 0)?;
                }
            }
        }
        for pending in &self.pending_opens {
            if pending.host_id != self.host_id {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor pending open belongs to a different host.",
                ));
            }
        }
        for (doc_id, versions) in &self.history_by_doc_id {
            if !self.tabs.iter().any(|t| &t.id == doc_id) {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor history projection must match open host documents.",
                ));
            }
            if versions.len() > MAX_HISTORY_VERSIONS_PER_DOC {
                return Err(AppError::new(
                    ErrorCode::Validation,
                    "Detached editor history projection exceeds per-document limit.",
                ));
            }
            for version in versions {
                if version.host_id != self.host_id || &version.document_id != doc_id {
                    return Err(AppError::new(
                        ErrorCode::Policy,
                        "Detached editor history entry scope mismatch.",
                    ));
                }
            }
        }
        for (doc_id, view_state) in &self.view_state_by_doc_id {
            validate_non_empty_id(doc_id, "document")?;
            validate_view_state(&Some(view_state.clone()))?;
            reject_forbidden_json_keys(view_state, 0)?;
        }
        let encoded = serde_json::to_vec(self).map_err(|_| {
            AppError::new(
                ErrorCode::Validation,
                "Cannot serialize detached editor state.",
            )
        })?;
        if encoded.len() > MAX_STATE_ENVELOPE_BYTES {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor state payload exceeds safety bound.",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedDocumentFlushEntry {
    pub document_id: String,
    pub host_session_id: String,
    pub sftp_session_id: String,
    pub draft_text_lf: String,
    pub base_buffer_generation: u64,
    pub can_undo: bool,
    pub can_redo: bool,
    pub view_state: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
        base_buffer_generation: u64,
        can_undo: bool,
        can_redo: bool,
        view_state: Option<serde_json::Value>,
        flush_id: Option<String>,
    },
    FlushResponse {
        flush_id: String,
        documents: Vec<DetachedDocumentFlushEntry>,
        active_tab_id: Option<String>,
        view_mode: Option<String>,
        font_size: Option<u16>,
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
        expected_buffer_generation: u64,
    },
    CloseTab {
        document_id: String,
        force_discard: bool,
        expected_buffer_generation: Option<u64>,
    },
    CloseAllHostTabs {
        force_discard: bool,
    },
    StartConflictRecovery {
        document_id: String,
        host_session_id: String,
        sftp_session_id: String,
        expected_buffer_generation: u64,
    },
    UpdateConflictRecoveryDraft {
        document_id: String,
        recovery_id: String,
        patch: serde_json::Value,
    },
    ApplyConflictRecovery {
        document_id: String,
        recovery_id: String,
        resolved_text: String,
        unresolved_count: u32,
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
    RevealFilesInMain,
    ReportConfirmDialogOpen {
        open: bool,
    },
    RequestReattach {
        reason: String,
        flush_id: String,
        documents: Vec<DetachedDocumentFlushEntry>,
        active_tab_id: Option<String>,
        view_mode: Option<String>,
        font_size: Option<u16>,
        word_wrap: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachedEditorIntentEnvelope {
    pub window_epoch: u64,
    pub seq: u64,
    pub intent: DetachedEditorIntent,
}

impl DetachedEditorIntentEnvelope {
    fn validate(&self) -> Result<(), AppError> {
        if self.window_epoch == 0 || self.window_epoch > MAX_JS_SAFE_INTEGER {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor intent epoch is out of bounds.",
            ));
        }
        if self.seq == 0 || self.seq > MAX_JS_SAFE_INTEGER {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor intent sequence is out of bounds.",
            ));
        }
        match &self.intent {
            DetachedEditorIntent::SyncDraftBuffer {
                document_id,
                view_state,
                ..
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_view_state(view_state)?;
            }
            DetachedEditorIntent::FlushResponse { documents, .. }
            | DetachedEditorIntent::RequestReattach { documents, .. } => {
                if documents.len() > MAX_TABS_PER_ENVELOPE {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Flush payload exceeds document limit.",
                    ));
                }
                for doc in documents {
                    validate_non_empty_id(&doc.document_id, "document")?;
                    validate_view_state(&doc.view_state)?;
                }
            }
            DetachedEditorIntent::UpdateConflictRecoveryDraft { patch, .. } => {
                if !patch.is_object() {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Conflict recovery draft patch must be an object.",
                    ));
                }
                reject_forbidden_json_keys(patch, 0)?;
            }
            _ => {}
        }
        let encoded = serde_json::to_vec(self).map_err(|_| {
            AppError::new(
                ErrorCode::Validation,
                "Cannot serialize detached editor intent.",
            )
        })?;
        if encoded.len() > MAX_INTENT_PAYLOAD_BYTES {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor intent payload exceeds safety bound.",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenDetachedEditorWindowRequest {
    pub host_id: String,
    pub host_display_name: String,
    pub initial_state: DetachedEditorStateEnvelope,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDetachedEditorWindowResult {
    pub window_epoch: u64,
    pub title: String,
    pub created: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedEditorReadyAck {
    pub window_epoch: u64,
    pub initial_state: DetachedEditorStateEnvelope,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EditorWindowLifecycleKind {
    Ready,
    CloseRequested,
    Closed,
    DestroyedUnexpectedly,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorWindowLifecycleEvent {
    pub window_epoch: u64,
    pub kind: EditorWindowLifecycleKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorWindowCloseRequestedPayload {
    pub window_epoch: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorCloseGateDecision {
    AllowNonEditor,
    AllowAuthorizedClose,
    AllowUninitializedClose { window_epoch: u64 },
    PreventDuplicate { window_epoch: u64 },
    PreventAndNotify { window_epoch: u64 },
}

#[derive(Default)]
struct EditorWindowState {
    active_epoch: u64,
    window_open: bool,
    renderer_ready: bool,
    bound_host_id: Option<String>,
    last_state_seq: u64,
    last_intent_seq: u64,
    close_requested_epoch: Option<u64>,
    close_authorized_epoch: Option<u64>,
    latest_snapshot: Option<DetachedEditorStateEnvelope>,
}

#[derive(Clone, Default)]
pub struct EditorWindowCoordinator {
    state: Arc<Mutex<EditorWindowState>>,
}

impl EditorWindowCoordinator {
    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, EditorWindowState>, AppError> {
        self.state.lock().map_err(|_| {
            AppError::new(
                ErrorCode::Conflict,
                "Detached editor window coordinator lock failed.",
            )
        })
    }

    pub fn prepare_open(
        &self,
        caller_label: &str,
        request: OpenDetachedEditorWindowRequest,
        has_existing_window: bool,
    ) -> Result<(u64, String, bool), AppError> {
        if caller_label != MAIN_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the main desktop window may open a detached editor window.",
            ));
        }
        validate_non_empty_id(&request.host_id, "host")?;
        if request.initial_state.host_id != request.host_id {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor initial state host mismatch.",
            ));
        }
        let mut guard = self.lock_state()?;
        if has_existing_window
            && guard.window_open
            && guard.renderer_ready
            && guard.active_epoch > 0
            && guard.bound_host_id.as_deref() == Some(request.host_id.as_str())
            && request.initial_state.window_epoch == guard.active_epoch
        {
            let title = sanitize_editor_window_title(&request.host_display_name);
            return Ok((guard.active_epoch, title, false));
        }
        let next_epoch = guard
            .active_epoch
            .checked_add(1)
            .filter(|&v| v <= MAX_JS_SAFE_INTEGER)
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::Conflict,
                    "Detached editor window epoch counter exhausted.",
                )
            })?;
        let mut envelope = request.initial_state;
        envelope.window_epoch = next_epoch;
        envelope.state_seq = 1;
        envelope.validate()?;

        let title = sanitize_editor_window_title(&request.host_display_name);
        let recreate = !has_existing_window;
        guard.active_epoch = next_epoch;
        guard.window_open = true;
        guard.renderer_ready = has_existing_window && guard.renderer_ready;
        guard.bound_host_id = Some(request.host_id);
        guard.last_state_seq = 1;
        guard.last_intent_seq = 0;
        guard.close_requested_epoch = None;
        guard.close_authorized_epoch = None;
        guard.latest_snapshot = Some(envelope);

        Ok((next_epoch, title, recreate))
    }

    pub fn rollback_failed_open(&self, failed_epoch: u64) {
        if let Ok(mut guard) = self.lock_state()
            && guard.active_epoch == failed_epoch
        {
            guard.window_open = false;
            guard.renderer_ready = false;
            guard.bound_host_id = None;
            guard.close_requested_epoch = None;
            guard.close_authorized_epoch = Some(failed_epoch);
            guard.latest_snapshot = None;
        }
    }

    pub fn mark_ready(&self, caller_label: &str) -> Result<DetachedEditorReadyAck, AppError> {
        if caller_label != EDITOR_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the detached editor window may signal editor readiness.",
            ));
        }
        let mut guard = self.lock_state()?;
        if !guard.window_open || guard.active_epoch == 0 {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "Detached editor window is no longer active.",
            ));
        }
        let Some(snapshot) = guard.latest_snapshot.clone() else {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "Detached editor initial state is unavailable.",
            ));
        };
        guard.renderer_ready = true;
        Ok(DetachedEditorReadyAck {
            window_epoch: guard.active_epoch,
            initial_state: snapshot,
        })
    }

    pub fn validate_and_record_state_sync(
        &self,
        caller_label: &str,
        envelope: DetachedEditorStateEnvelope,
        clear_close_request: bool,
    ) -> Result<DetachedEditorStateEnvelope, AppError> {
        if caller_label != MAIN_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the main desktop window may synchronize detached editor state.",
            ));
        }
        envelope.validate()?;
        let mut guard = self.lock_state()?;
        if !guard.window_open
            || guard.active_epoch == 0
            || envelope.window_epoch != guard.active_epoch
        {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "Detached editor window epoch is stale or closed.",
            ));
        }
        if guard.bound_host_id.as_deref() != Some(envelope.host_id.as_str()) {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Detached editor state sync attempted to alter bound host outside handoff.",
            ));
        }
        if envelope.state_seq <= guard.last_state_seq {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "Stale detached editor state sequence ignored.",
            ));
        }
        guard.last_state_seq = envelope.state_seq;
        if clear_close_request
            || (envelope.presentation_phase == DetachedPresentationPhase::Detached
                && !envelope.editing_frozen)
        {
            guard.close_requested_epoch = None;
        }
        guard.latest_snapshot = Some(envelope.clone());
        Ok(envelope)
    }

    pub fn validate_and_record_intent(
        &self,
        caller_label: &str,
        envelope: DetachedEditorIntentEnvelope,
    ) -> Result<DetachedEditorIntentEnvelope, AppError> {
        if caller_label != EDITOR_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the detached editor window may dispatch editor intents.",
            ));
        }
        envelope.validate()?;
        let mut guard = self.lock_state()?;
        if !guard.window_open
            || guard.active_epoch == 0
            || envelope.window_epoch != guard.active_epoch
        {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "Detached editor intent rejected because the window epoch is stale.",
            ));
        }
        if envelope.seq <= guard.last_intent_seq {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "Detached editor intent sequence is stale or duplicated.",
            ));
        }
        guard.last_intent_seq = envelope.seq;
        Ok(envelope)
    }

    pub fn authorize_close(
        &self,
        caller_label: &str,
        expected_window_epoch: u64,
    ) -> Result<bool, AppError> {
        if caller_label != MAIN_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the main desktop window may close the detached editor window.",
            ));
        }
        let mut guard = self.lock_state()?;
        if !guard.window_open || guard.active_epoch != expected_window_epoch {
            return Ok(false);
        }
        guard.close_authorized_epoch = Some(expected_window_epoch);
        Ok(true)
    }

    pub fn authorize_and_close_for_main_exit(&self, app: &AppHandle) {
        if let Ok(mut guard) = self.lock_state()
            && guard.window_open
            && guard.active_epoch > 0
        {
            guard.close_authorized_epoch = Some(guard.active_epoch);
        }
        if let Some(editor_win) = app.get_webview_window(EDITOR_WINDOW_LABEL) {
            let _ = editor_win.close();
        }
    }

    pub fn on_editor_close_requested(&self, window_label: &str) -> EditorCloseGateDecision {
        if window_label != EDITOR_WINDOW_LABEL {
            return EditorCloseGateDecision::AllowNonEditor;
        }
        let Ok(mut guard) = self.lock_state() else {
            return EditorCloseGateDecision::AllowAuthorizedClose;
        };
        let epoch = guard.active_epoch;
        if !guard.window_open || epoch == 0 || guard.close_authorized_epoch == Some(epoch) {
            return EditorCloseGateDecision::AllowAuthorizedClose;
        }
        if !guard.renderer_ready {
            guard.close_authorized_epoch = Some(epoch);
            return EditorCloseGateDecision::AllowUninitializedClose {
                window_epoch: epoch,
            };
        }
        if guard.close_requested_epoch == Some(epoch) {
            return EditorCloseGateDecision::PreventDuplicate {
                window_epoch: epoch,
            };
        }
        guard.close_requested_epoch = Some(epoch);
        EditorCloseGateDecision::PreventAndNotify {
            window_epoch: epoch,
        }
    }

    pub fn clear_close_request(&self, window_epoch: u64) {
        if let Ok(mut guard) = self.lock_state()
            && guard.active_epoch == window_epoch
            && guard.close_requested_epoch == Some(window_epoch)
        {
            guard.close_requested_epoch = None;
        }
    }

    pub fn on_editor_destroyed(&self, window_label: &str) -> Option<(u64, bool)> {
        if window_label != EDITOR_WINDOW_LABEL {
            return None;
        }
        let Ok(mut guard) = self.lock_state() else {
            return None;
        };
        let epoch = guard.active_epoch;
        if epoch == 0 && !guard.window_open {
            return None;
        }
        let expected = guard.close_authorized_epoch == Some(epoch);
        guard.window_open = false;
        guard.renderer_ready = false;
        guard.bound_host_id = None;
        guard.close_requested_epoch = None;
        guard.latest_snapshot = None;
        Some((epoch, expected))
    }
}

pub fn create_or_rebind_editor_window(
    app: &AppHandle,
    coordinator: &EditorWindowCoordinator,
    caller_label: &str,
    request: OpenDetachedEditorWindowRequest,
) -> Result<OpenDetachedEditorWindowResult, AppError> {
    let existing_window = app.get_webview_window(EDITOR_WINDOW_LABEL);
    let requested_epoch = request.initial_state.window_epoch;
    let (epoch, title, recreate) =
        coordinator.prepare_open(caller_label, request, existing_window.is_some())?;

    if !recreate && let Some(win) = existing_window {
        let _ = win.set_title(&title);
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let should_emit = requested_epoch != epoch;
        if should_emit {
            let snapshot = coordinator
                .lock_state()
                .ok()
                .and_then(|guard| guard.latest_snapshot.clone());
            if let Some(envelope) = snapshot
                && let Err(error) =
                    app.emit_to(EDITOR_WINDOW_LABEL, EDITOR_WINDOW_STATE_EVENT, envelope)
            {
                tracing::error!(?error, "Failed to rebind existing detached editor window");
                coordinator.rollback_failed_open(epoch);
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "Failed to synchronize existing detached editor window.",
                ));
            }
        }
        return Ok(OpenDetachedEditorWindowResult {
            window_epoch: epoch,
            title,
            created: false,
        });
    }

    let builder = WebviewWindowBuilder::new(
        app,
        EDITOR_WINDOW_LABEL,
        WebviewUrl::App("editor.html".into()),
    )
    .title(&title)
    .inner_size(EDITOR_INITIAL_WIDTH, EDITOR_INITIAL_HEIGHT)
    .min_inner_size(EDITOR_MIN_WIDTH, EDITOR_MIN_HEIGHT)
    .resizable(true)
    .minimizable(true)
    .maximizable(true)
    .decorations(true)
    .focused(true);

    match builder.build() {
        Ok(win) => {
            let _ = win.set_focus();
            Ok(OpenDetachedEditorWindowResult {
                window_epoch: epoch,
                title,
                created: true,
            })
        }
        Err(error) => {
            tracing::error!(?error, "Failed to build detached Monaco editor window");
            coordinator.rollback_failed_open(epoch);
            Err(AppError::new(
                ErrorCode::Conflict,
                "Could not open secondary Monaco editor window.",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_envelope(host_id: &str, epoch: u64, seq: u64) -> DetachedEditorStateEnvelope {
        DetachedEditorStateEnvelope {
            window_epoch: epoch,
            state_seq: seq,
            acked_intent_seq: 0,
            applied_flush_id: None,
            flush_request_id: None,
            presentation_phase: DetachedPresentationPhase::Detaching,
            host_id: host_id.into(),
            host_display_name: "prod-web-01".into(),
            host_connected: true,
            can_promote_to_editable: true,
            can_open_files: true,
            current_directory_path: Some("/etc".into()),
            available_files: vec![],
            active_transfer_count: 0,
            close_admission_frozen: false,
            editing_frozen: true,
            undo_reset_notice: None,
            sync_error: None,
            total_open_count: 1,
            active_tab_id: Some("doc-1".into()),
            error: None,
            tabs: vec![DetachedDocumentTabProjection {
                id: "doc-1".into(),
                host_id: host_id.into(),
                host_session_id: "hs-1".into(),
                sftp_session_id: "sftp-1".into(),
                path: "/etc/app.conf".into(),
                display_name: "app.conf".into(),
                text: "a=1\n".into(),
                original_bytes: 4,
                newline: TextNewline::Lf,
                bom: false,
                max_bytes: 1_048_576,
                modified_at: None,
                permissions: Some("0644".into()),
                language_id: "ini".into(),
                language_label: "INI".into(),
                disconnected: false,
                editable: true,
                edit_state: "editableModified".into(),
                last_save_outcome: "none".into(),
                active_save_op_id: None,
                refresh_pending: false,
                reload_pending: false,
                edit_document_id: Some("ed-1".into()),
                retained_authority: None,
                baseline_text: "a=1\n".into(),
                draft_text: "a=2\n".into(),
                dirty: true,
                buffer_generation: 2,
                model_revision: 1,
                save_plan: None,
                active_transfer_job_id: None,
                edit_error: None,
                stale_revision: false,
                can_undo: false,
                can_redo: false,
                last_saved_at: None,
                last_settled_save: None,
                conflict_recovery: None,
            }],
            pending_opens: vec![],
            history_by_doc_id: BTreeMap::from([(
                "doc-1".into(),
                vec![DetachedHistoryVersionProjection {
                    version_id: "ver-1".into(),
                    sequence: 1,
                    document_id: "doc-1".into(),
                    host_id: host_id.into(),
                    host_session_id: "hs-1".into(),
                    sftp_session_id: "sftp-1".into(),
                    path: "/etc/app.conf".into(),
                    provenance: "localDraft".into(),
                    capture_reason: "preWindowTransferCheckpoint".into(),
                    label: "Pre-window transfer local draft".into(),
                    captured_at: "2026-12-16T09:00:00Z".into(),
                    text: "a=2\n".into(),
                    payload_bytes: 4,
                    encoded_bytes: 4,
                    newline: TextNewline::Lf,
                    bom: false,
                    has_trailing_newline: true,
                    revision_document_id: Some("ed-1".into()),
                    save_op_id: None,
                    buffer_generation: 2,
                    model_revision: 1,
                }],
            )]),
            history_budget: DetachedHistoryBudgetProjection {
                total_versions: 1,
                total_payload_bytes: 4,
                max_aggregate_bytes: 20 * 1024 * 1024,
                max_versions_per_document: 5,
                document_count: 1,
                eviction_count: 0,
            },
            view_state_by_doc_id: BTreeMap::new(),
            ui_state: None,
        }
    }

    #[test]
    fn roundtrips_exact_history_version_and_budget_json_shapes() {
        let json = serde_json::json!({
            "versionId": "ver-42",
            "sequence": 7,
            "documentId": "doc-1",
            "hostId": "host-a",
            "hostSessionId": "hs-1",
            "sftpSessionId": "sftp-1",
            "path": "/etc/app.conf",
            "provenance": "localDraft",
            "captureReason": "preWindowTransferCheckpoint",
            "label": "Pre-window transfer local draft",
            "capturedAt": "2026-12-16T09:00:00Z",
            "text": "hello\n",
            "payloadBytes": 6,
            "encodedBytes": 6,
            "newline": "lf",
            "bom": false,
            "hasTrailingNewline": true,
            "revisionDocumentId": null,
            "saveOpId": null,
            "bufferGeneration": 3,
            "modelRevision": 1
        });
        let version: DetachedHistoryVersionProjection = serde_json::from_value(json).unwrap();
        assert_eq!(version.capture_reason, "preWindowTransferCheckpoint");

        let budget_json = serde_json::json!({
            "totalVersions": 1,
            "totalPayloadBytes": 6,
            "maxAggregateBytes": 20971520,
            "maxVersionsPerDocument": 5,
            "documentCount": 1,
            "evictionCount": 0
        });
        let budget: DetachedHistoryBudgetProjection = serde_json::from_value(budget_json).unwrap();
        assert_eq!(budget.max_versions_per_document, 5);
    }

    #[test]
    fn title_sanitization_strips_control_and_bidi_chars() {
        let dirty = "host\u{0007}\u{202E}evil\u{001B}[31m-node";
        assert_eq!(
            sanitize_editor_window_title(dirty),
            "UBGOps Editor — hostevil[31m-node"
        );
        assert_eq!(
            sanitize_editor_window_title("   \u{200F}\n"),
            "UBGOps Editor"
        );
    }

    #[test]
    fn enforces_caller_window_identity_strictly() {
        let coord = EditorWindowCoordinator::default();
        let req = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 1, 1),
        };
        let err = coord
            .prepare_open(EDITOR_WINDOW_LABEL, req.clone(), false)
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Policy);

        let (epoch, _, recreate) = coord.prepare_open(MAIN_WINDOW_LABEL, req, false).unwrap();
        assert_eq!(epoch, 1);
        assert!(recreate);

        let ready_err = coord.mark_ready(MAIN_WINDOW_LABEL).unwrap_err();
        assert_eq!(ready_err.code, ErrorCode::Policy);
        let ready = coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();
        assert_eq!(ready.window_epoch, 1);
        // StrictMode / duplicate ready remains idempotent and safe
        let ready2 = coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();
        assert_eq!(ready2.window_epoch, 1);

        let intent = DetachedEditorIntentEnvelope {
            window_epoch: 1,
            seq: 1,
            intent: DetachedEditorIntent::SelectTab {
                document_id: "doc-1".into(),
            },
        };
        assert_eq!(
            coord
                .validate_and_record_intent(MAIN_WINDOW_LABEL, intent.clone())
                .unwrap_err()
                .code,
            ErrorCode::Policy
        );
        assert!(
            coord
                .validate_and_record_intent(EDITOR_WINDOW_LABEL, intent.clone())
                .is_ok()
        );
        // Replay/duplicate seq rejected
        assert_eq!(
            coord
                .validate_and_record_intent(EDITOR_WINDOW_LABEL, intent)
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
    }

    #[test]
    fn rejects_stale_epoch_mixed_host_and_credential_keys() {
        let coord = EditorWindowCoordinator::default();
        let mut mixed = sample_envelope("host-a", 1, 1);
        mixed.tabs[0].host_id = "host-b".into();
        let err = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: mixed,
                },
                false,
            )
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Policy);

        let valid_req = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 1, 1),
        };
        let (epoch, _, _) = coord
            .prepare_open(MAIN_WINDOW_LABEL, valid_req, false)
            .unwrap();
        assert_eq!(epoch, 1);

        // Stale epoch sync rejected
        let stale_sync = coord
            .validate_and_record_state_sync(
                MAIN_WINDOW_LABEL,
                sample_envelope("host-a", 99, 2),
                false,
            )
            .unwrap_err();
        assert_eq!(stale_sync.code, ErrorCode::Conflict);

        // Credential key inside view_state JSON rejected fail-closed
        let mut poison = sample_envelope("host-a", 1, 2);
        poison
            .view_state_by_doc_id
            .insert("doc-1".into(), serde_json::json!({ "password": "secret" }));
        let secret_err = coord
            .validate_and_record_state_sync(MAIN_WINDOW_LABEL, poison, false)
            .unwrap_err();
        assert_eq!(secret_err.code, ErrorCode::Policy);
    }

    #[test]
    fn rejects_oversized_payload_and_unknown_fields() {
        let oversized_intent = DetachedEditorIntentEnvelope {
            window_epoch: 1,
            seq: 1,
            intent: DetachedEditorIntent::SyncDraftBuffer {
                document_id: "doc-1".into(),
                host_session_id: "hs-1".into(),
                sftp_session_id: "sftp-1".into(),
                draft_text_lf: "x".repeat(MAX_INTENT_PAYLOAD_BYTES + 100),
                base_buffer_generation: 1,
                can_undo: false,
                can_redo: false,
                view_state: None,
                flush_id: None,
            },
        };
        assert_eq!(
            oversized_intent.validate().unwrap_err().code,
            ErrorCode::Validation
        );

        let unknown_json = r#"{"windowEpoch":1,"seq":1,"intent":{"kind":"selectTab","documentId":"d1","extra":"bad"}}"#;
        assert!(serde_json::from_str::<DetachedEditorIntentEnvelope>(unknown_json).is_err());
    }

    #[test]
    fn close_gate_and_unexpected_destroy_transitions() {
        let coord = EditorWindowCoordinator::default();
        let req = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 1, 1),
        };
        let (epoch, _, _) = coord.prepare_open(MAIN_WINDOW_LABEL, req, false).unwrap();

        // Non-editor ignored
        assert_eq!(
            coord.on_editor_close_requested(MAIN_WINDOW_LABEL),
            EditorCloseGateDecision::AllowNonEditor
        );

        // Before ready, close is allowed gracefully
        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::AllowUninitializedClose {
                window_epoch: epoch
            }
        );

        // Reopen & signal ready
        let req2 = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 2, 1),
        };
        let (epoch2, _, _) = coord.prepare_open(MAIN_WINDOW_LABEL, req2, false).unwrap();
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();

        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::PreventAndNotify {
                window_epoch: epoch2
            }
        );
        // Duplicate OS close prevented silently
        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::PreventDuplicate {
                window_epoch: epoch2
            }
        );
        // Unexpected destroy detected when close wasn't authorized
        assert_eq!(
            coord.on_editor_destroyed(EDITOR_WINDOW_LABEL),
            Some((epoch2, false))
        );

        // Reopen & authorize close before close
        let req3 = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 3, 1),
        };
        let (epoch3, _, _) = coord.prepare_open(MAIN_WINDOW_LABEL, req3, false).unwrap();
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();
        assert!(coord.authorize_close(MAIN_WINDOW_LABEL, epoch3).unwrap());
        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::AllowAuthorizedClose
        );
        assert_eq!(
            coord.on_editor_destroyed(EDITOR_WINDOW_LABEL),
            Some((epoch3, true))
        );
    }

    #[test]
    fn state_sync_resuming_unfrozen_detached_clears_close_request_for_retry() {
        let coord = EditorWindowCoordinator::default();
        let req = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 1, 1),
        };
        let (epoch, _, _) = coord.prepare_open(MAIN_WINDOW_LABEL, req, false).unwrap();
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();

        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::PreventAndNotify {
                window_epoch: epoch
            }
        );
        // While still frozen / awaiting retry, duplicate OS close stays silenced.
        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::PreventDuplicate {
                window_epoch: epoch
            }
        );

        // Returning to unfrozen Detached (or explicit clear_close_request) must re-arm close notification.
        let mut resumed = sample_envelope("host-a", epoch, 2);
        resumed.presentation_phase = DetachedPresentationPhase::Detached;
        resumed.editing_frozen = false;
        coord
            .validate_and_record_state_sync(MAIN_WINDOW_LABEL, resumed, false)
            .unwrap();

        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::PreventAndNotify {
                window_epoch: epoch
            }
        );
    }

    #[test]
    fn roundtrips_camel_case_typescript_intent_json() {
        let payloads = [
            r#"{"windowEpoch":2,"seq":1,"intent":{"kind":"activationAck","flushId":null}}"#,
            r#"{"windowEpoch":2,"seq":2,"intent":{"kind":"syncDraftBuffer","documentId":"doc-1","hostSessionId":"hs-1","sftpSessionId":"sftp-1","draftTextLf":"hello\n","baseBufferGeneration":1,"canUndo":true,"canRedo":false,"viewState":{"cursor":{"lineNumber":1,"column":1}},"flushId":"f-1"}}"#,
            r#"{"windowEpoch":2,"seq":3,"intent":{"kind":"flushResponse","flushId":"f-2","documents":[{"documentId":"doc-1","hostSessionId":"hs-1","sftpSessionId":"sftp-1","draftTextLf":"x","baseBufferGeneration":2,"canUndo":false,"canRedo":false,"viewState":null}],"activeTabId":"doc-1","viewMode":"edit","fontSize":14,"wordWrap":"off"}}"#,
            r#"{"windowEpoch":2,"seq":4,"intent":{"kind":"selectTab","documentId":"doc-1"}}"#,
            r#"{"windowEpoch":2,"seq":5,"intent":{"kind":"prepareSave","documentId":"doc-1","hostSessionId":"hs-1","sftpSessionId":"sftp-1","expectedBufferGeneration":2,"flushId":"f-3","draftTextLf":"y","canUndo":true,"canRedo":false}}"#,
            r#"{"windowEpoch":2,"seq":6,"intent":{"kind":"approveSave","documentId":"doc-1","hostSessionId":"hs-1","sftpSessionId":"sftp-1","expectedBufferGeneration":2}}"#,
            r#"{"windowEpoch":2,"seq":7,"intent":{"kind":"closeTab","documentId":"doc-1","forceDiscard":false,"expectedBufferGeneration":2}}"#,
            r#"{"windowEpoch":2,"seq":8,"intent":{"kind":"applyConflictRecovery","documentId":"doc-1","recoveryId":"rec-1","resolvedText":"ok","unresolvedCount":0,"expectedBufferGeneration":2,"expectedHostSessionId":"hs-1","expectedSftpSessionId":"sftp-1","expectedRemoteDocumentId":"rem-1"}}"#,
            r#"{"windowEpoch":2,"seq":9,"intent":{"kind":"requestReattach","reason":"user-reattach","flushId":"f-4","documents":[],"activeTabId":null,"viewMode":"edit","fontSize":13,"wordWrap":"on"}}"#,
        ];

        for json in payloads {
            let parsed: DetachedEditorIntentEnvelope =
                serde_json::from_str(json).unwrap_or_else(|e| panic!("failed {json}: {e}"));
            let roundtrip = serde_json::to_string(&parsed).unwrap();
            let reparsed: DetachedEditorIntentEnvelope = serde_json::from_str(&roundtrip).unwrap();
            assert_eq!(parsed, reparsed);
        }

        // Snake-case field name from TypeScript bug / mismatch must be rejected under deny_unknown_fields.
        let snake_json =
            r#"{"windowEpoch":2,"seq":1,"intent":{"kind":"selectTab","document_id":"d1"}}"#;
        assert!(serde_json::from_str::<DetachedEditorIntentEnvelope>(snake_json).is_err());
    }
}
