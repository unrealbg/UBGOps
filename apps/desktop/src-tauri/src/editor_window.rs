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
pub const MAX_CONFLICT_RESOLUTION_CHOICES: usize = 512;
pub const MAX_TITLE_DISPLAY_CHARS: usize = 96;

struct CountingWriter {
    count: usize,
    limit: usize,
}

impl std::io::Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let next = self
            .count
            .checked_add(buf.len())
            .filter(|&total| total <= self.limit)
            .ok_or_else(|| std::io::Error::other("serialized size bound exceeded"))?;
        self.count = next;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn ensure_serialized_size_within<T: Serialize>(
    value: &T,
    limit: usize,
    message: &'static str,
) -> Result<(), AppError> {
    let mut writer = CountingWriter { count: 0, limit };
    serde_json::to_writer(&mut writer, value)
        .map_err(|_| AppError::new(ErrorCode::Validation, message))
}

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
        reject_forbidden_json_keys(value, 0)?;
        ensure_serialized_size_within(
            value,
            MAX_VIEW_STATE_BYTES,
            "Editor view state exceeds the safety bound.",
        )?;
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
                    || lower.contains("private_key")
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_sha256: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_warning: Option<String>,
    pub stale_revision: bool,
    #[serde(default)]
    pub authority_expired: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_content_sha256: Option<String>,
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
                if recovery.resolution_draft.choices.len() > MAX_CONFLICT_RESOLUTION_CHOICES {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Detached editor conflict resolution draft exceeds choice limit.",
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
        if self.view_state_by_doc_id.len() > MAX_TABS_PER_ENVELOPE {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Detached editor view state map exceeds the eight-document quota.",
            ));
        }
        for (doc_id, view_state) in &self.view_state_by_doc_id {
            validate_non_empty_id(doc_id, "document")?;
            if !self.tabs.iter().any(|t| &t.id == doc_id) {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor view state must match open host documents.",
                ));
            }
            validate_view_state(&Some(view_state.clone()))?;
        }
        ensure_serialized_size_within(
            self,
            MAX_STATE_ENVELOPE_BYTES,
            "Detached editor state payload exceeds safety bound.",
        )?;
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
    DismissAuditWarning {
        document_id: String,
    },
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
            DetachedEditorIntent::ActivationAck { flush_id } => {
                if let Some(id) = flush_id {
                    validate_non_empty_id(id, "flush")?;
                }
            }
            DetachedEditorIntent::SyncDraftBuffer {
                document_id,
                host_session_id,
                sftp_session_id,
                view_state,
                flush_id,
                ..
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_non_empty_id(host_session_id, "host session")?;
                validate_non_empty_id(sftp_session_id, "SFTP session")?;
                if let Some(id) = flush_id {
                    validate_non_empty_id(id, "flush")?;
                }
                validate_view_state(view_state)?;
            }
            DetachedEditorIntent::FlushResponse {
                flush_id,
                documents,
                active_tab_id,
                ..
            } => {
                validate_non_empty_id(flush_id, "flush")?;
                if let Some(id) = active_tab_id {
                    validate_non_empty_id(id, "document")?;
                }
                if documents.len() > MAX_TABS_PER_ENVELOPE {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Flush payload exceeds document limit.",
                    ));
                }
                for doc in documents {
                    validate_non_empty_id(&doc.document_id, "document")?;
                    validate_non_empty_id(&doc.host_session_id, "host session")?;
                    validate_non_empty_id(&doc.sftp_session_id, "SFTP session")?;
                    validate_view_state(&doc.view_state)?;
                }
            }
            DetachedEditorIntent::RequestReattach {
                reason,
                flush_id,
                documents,
                active_tab_id,
                ..
            } => {
                validate_non_empty_id(reason, "reattach reason")?;
                validate_non_empty_id(flush_id, "flush")?;
                if let Some(id) = active_tab_id {
                    validate_non_empty_id(id, "document")?;
                }
                if documents.len() > MAX_TABS_PER_ENVELOPE {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Flush payload exceeds document limit.",
                    ));
                }
                for doc in documents {
                    validate_non_empty_id(&doc.document_id, "document")?;
                    validate_non_empty_id(&doc.host_session_id, "host session")?;
                    validate_non_empty_id(&doc.sftp_session_id, "SFTP session")?;
                    validate_view_state(&doc.view_state)?;
                }
            }
            DetachedEditorIntent::SelectTab { document_id }
            | DetachedEditorIntent::CancelSaveApproval { document_id }
            | DetachedEditorIntent::DiscardChanges { document_id, .. }
            | DetachedEditorIntent::CloseTab { document_id, .. }
            | DetachedEditorIntent::CancelConflictRecovery { document_id }
            | DetachedEditorIntent::DismissAuditWarning { document_id } => {
                validate_non_empty_id(document_id, "document")?;
            }
            DetachedEditorIntent::ChangeLanguage {
                document_id,
                language_id,
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_non_empty_id(language_id, "language")?;
            }
            DetachedEditorIntent::PromoteToEditable {
                document_id,
                host_session_id,
                sftp_session_id,
            }
            | DetachedEditorIntent::ApproveSave {
                document_id,
                host_session_id,
                sftp_session_id,
                ..
            }
            | DetachedEditorIntent::ReloadDocument {
                document_id,
                host_session_id,
                sftp_session_id,
                ..
            }
            | DetachedEditorIntent::StartConflictRecovery {
                document_id,
                host_session_id,
                sftp_session_id,
                ..
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_non_empty_id(host_session_id, "host session")?;
                validate_non_empty_id(sftp_session_id, "SFTP session")?;
            }
            DetachedEditorIntent::PrepareSave {
                document_id,
                host_session_id,
                sftp_session_id,
                flush_id,
                ..
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_non_empty_id(host_session_id, "host session")?;
                validate_non_empty_id(sftp_session_id, "SFTP session")?;
                validate_non_empty_id(flush_id, "flush")?;
            }
            DetachedEditorIntent::UpdateConflictRecoveryDraft {
                document_id,
                recovery_id,
                patch,
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_non_empty_id(recovery_id, "recovery")?;
                if !patch.is_object() {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Conflict recovery draft patch must be an object.",
                    ));
                }
                reject_forbidden_json_keys(patch, 0)?;
            }
            DetachedEditorIntent::ApplyConflictRecovery {
                document_id,
                recovery_id,
                expected_host_session_id,
                expected_sftp_session_id,
                expected_remote_document_id,
                ..
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_non_empty_id(recovery_id, "recovery")?;
                if let Some(id) = expected_host_session_id {
                    validate_non_empty_id(id, "host session")?;
                }
                if let Some(id) = expected_sftp_session_id {
                    validate_non_empty_id(id, "SFTP session")?;
                }
                if let Some(id) = expected_remote_document_id {
                    validate_non_empty_id(id, "remote document")?;
                }
            }
            DetachedEditorIntent::RestoreHistoryVersion {
                document_id,
                version_id,
                expected_host_session_id,
                expected_sftp_session_id,
                ..
            } => {
                validate_non_empty_id(document_id, "document")?;
                validate_non_empty_id(version_id, "version")?;
                if let Some(id) = expected_host_session_id {
                    validate_non_empty_id(id, "host session")?;
                }
                if let Some(id) = expected_sftp_session_id {
                    validate_non_empty_id(id, "SFTP session")?;
                }
            }
            DetachedEditorIntent::OpenQuickFile { path } => {
                if path.is_empty() || path.len() > 4_096 || path.contains('\0') {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Invalid quick-open remote file path.",
                    ));
                }
            }
            DetachedEditorIntent::CancelPendingOpen { request_id } => {
                validate_non_empty_id(request_id, "pending open request")?;
            }
            DetachedEditorIntent::CloseAllHostTabs { .. }
            | DetachedEditorIntent::DismissError
            | DetachedEditorIntent::RevealFilesInMain
            | DetachedEditorIntent::ReportConfirmDialogOpen { .. } => {}
        }
        ensure_serialized_size_within(
            self,
            MAX_INTENT_PAYLOAD_BYTES,
            "Detached editor intent payload exceeds safety bound.",
        )?;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IntentRequestBody {
    envelope: DetachedEditorIntentEnvelope,
}

pub fn parse_bounded_intent_request(
    body: &tauri::ipc::InvokeBody,
) -> Result<DetachedEditorIntentEnvelope, AppError> {
    match body {
        tauri::ipc::InvokeBody::Raw(bytes) => {
            if bytes.len() > MAX_INTENT_PAYLOAD_BYTES {
                return Err(AppError::new(
                    ErrorCode::Validation,
                    "Detached editor intent payload exceeds safety bound.",
                ));
            }
            let parsed: IntentRequestBody = serde_json::from_slice(bytes).map_err(|_| {
                AppError::new(
                    ErrorCode::Validation,
                    "Invalid detached editor intent payload.",
                )
            })?;
            Ok(parsed.envelope)
        }
        tauri::ipc::InvokeBody::Json(value) => {
            ensure_serialized_size_within(
                value,
                MAX_INTENT_PAYLOAD_BYTES,
                "Detached editor intent payload exceeds safety bound.",
            )?;
            let parsed: IntentRequestBody =
                serde_json::from_value(value.clone()).map_err(|_| {
                    AppError::new(
                        ErrorCode::Validation,
                        "Invalid detached editor intent payload.",
                    )
                })?;
            Ok(parsed.envelope)
        }
    }
}

fn validate_intent_against_snapshot(
    intent: &DetachedEditorIntent,
    snapshot: &DetachedEditorStateEnvelope,
) -> Result<(), AppError> {
    let require_tab = |doc_id: &str| -> Result<&DetachedDocumentTabProjection, AppError> {
        snapshot
            .tabs
            .iter()
            .find(|tab| tab.id == doc_id)
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::Policy,
                    "Detached editor intent references a document outside the active snapshot.",
                )
            })
    };
    let require_tab_session =
        |doc_id: &str, host_session_id: &str, sftp_session_id: &str| -> Result<(), AppError> {
            let tab = require_tab(doc_id)?;
            if tab.host_session_id != host_session_id || tab.sftp_session_id != sftp_session_id {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor intent session tuple does not match the active document.",
                ));
            }
            Ok(())
        };

    match intent {
        DetachedEditorIntent::OpenQuickFile { path } => {
            if !snapshot.can_open_files
                || !snapshot
                    .available_files
                    .iter()
                    .any(|file| file.path == *path)
            {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor may only open files listed in the active quick-open snapshot.",
                ));
            }
        }
        DetachedEditorIntent::SyncDraftBuffer {
            document_id,
            host_session_id,
            sftp_session_id,
            ..
        }
        | DetachedEditorIntent::PromoteToEditable {
            document_id,
            host_session_id,
            sftp_session_id,
        }
        | DetachedEditorIntent::PrepareSave {
            document_id,
            host_session_id,
            sftp_session_id,
            ..
        }
        | DetachedEditorIntent::ApproveSave {
            document_id,
            host_session_id,
            sftp_session_id,
            ..
        }
        | DetachedEditorIntent::ReloadDocument {
            document_id,
            host_session_id,
            sftp_session_id,
            ..
        }
        | DetachedEditorIntent::StartConflictRecovery {
            document_id,
            host_session_id,
            sftp_session_id,
            ..
        } => {
            require_tab_session(document_id, host_session_id, sftp_session_id)?;
        }
        DetachedEditorIntent::FlushResponse { documents, .. }
        | DetachedEditorIntent::RequestReattach { documents, .. } => {
            for doc in documents {
                require_tab_session(&doc.document_id, &doc.host_session_id, &doc.sftp_session_id)?;
            }
        }
        DetachedEditorIntent::SelectTab { document_id }
        | DetachedEditorIntent::ChangeLanguage { document_id, .. }
        | DetachedEditorIntent::CancelSaveApproval { document_id }
        | DetachedEditorIntent::DiscardChanges { document_id, .. }
        | DetachedEditorIntent::CloseTab { document_id, .. }
        | DetachedEditorIntent::UpdateConflictRecoveryDraft { document_id, .. }
        | DetachedEditorIntent::CancelConflictRecovery { document_id }
        | DetachedEditorIntent::DismissAuditWarning { document_id } => {
            require_tab(document_id)?;
        }
        DetachedEditorIntent::ApplyConflictRecovery {
            document_id,
            expected_host_session_id,
            expected_sftp_session_id,
            ..
        }
        | DetachedEditorIntent::RestoreHistoryVersion {
            document_id,
            expected_host_session_id,
            expected_sftp_session_id,
            ..
        } => {
            let tab = require_tab(document_id)?;
            if expected_host_session_id
                .as_deref()
                .is_some_and(|expected| expected != tab.host_session_id)
                || expected_sftp_session_id
                    .as_deref()
                    .is_some_and(|expected| expected != tab.sftp_session_id)
            {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor intent session tuple does not match the active document.",
                ));
            }
        }
        DetachedEditorIntent::CancelPendingOpen { request_id } => {
            if !snapshot
                .pending_opens
                .iter()
                .any(|pending| pending.request_id == *request_id)
            {
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "Detached editor intent references an unknown pending open request.",
                ));
            }
        }
        DetachedEditorIntent::ActivationAck { .. }
        | DetachedEditorIntent::CloseAllHostTabs { .. }
        | DetachedEditorIntent::DismissError
        | DetachedEditorIntent::RevealFilesInMain
        | DetachedEditorIntent::ReportConfirmDialogOpen { .. } => {}
    }
    Ok(())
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
pub enum WindowReusePolicy {
    #[cfg_attr(all(not(test), target_os = "linux"), allow(dead_code))]
    DestroyOnClose,
    #[cfg_attr(not(any(test, target_os = "linux")), allow(dead_code))]
    HideAndReuse,
}

impl WindowReusePolicy {
    pub fn platform_default() -> Self {
        #[cfg(target_os = "linux")]
        {
            Self::HideAndReuse
        }
        #[cfg(not(target_os = "linux"))]
        {
            Self::DestroyOnClose
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum OpenWindowAction {
    RefocusActive,
    ReuseHidden {
        envelope: Box<DetachedEditorStateEnvelope>,
    },
    CreateNew,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseWindowAction {
    NoOp,
    HideReusable { window_epoch: u64 },
    DestroyWindow { window_epoch: u64 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorCloseGateDecision {
    AllowNonEditor,
    AllowAuthorizedClose,
    AllowUninitializedClose { window_epoch: u64 },
    PreventDuplicate { window_epoch: u64 },
    PreventAndNotify { window_epoch: u64 },
}

struct EditorWindowState {
    reuse_policy: WindowReusePolicy,
    physical_window_present: bool,
    window_visible: bool,
    renderer_booted: bool,
    logical_active: bool,
    active_epoch: u64,
    physical_window_create_count: u64,
    bound_host_id: Option<String>,
    last_state_seq: u64,
    last_intent_seq: u64,
    close_requested_epoch: Option<u64>,
    close_authorized_epoch: Option<u64>,
    destroy_authorized: bool,
    suppressed_destroys: u64,
    latest_snapshot: Option<DetachedEditorStateEnvelope>,
}

impl Default for EditorWindowState {
    fn default() -> Self {
        Self::with_reuse_policy(WindowReusePolicy::platform_default())
    }
}

impl EditorWindowState {
    fn with_reuse_policy(reuse_policy: WindowReusePolicy) -> Self {
        Self {
            reuse_policy,
            physical_window_present: false,
            window_visible: false,
            renderer_booted: false,
            logical_active: false,
            active_epoch: 0,
            physical_window_create_count: 0,
            bound_host_id: None,
            last_state_seq: 0,
            last_intent_seq: 0,
            close_requested_epoch: None,
            close_authorized_epoch: None,
            destroy_authorized: false,
            suppressed_destroys: 0,
            latest_snapshot: None,
        }
    }
}

#[derive(Clone, Default)]
pub struct EditorWindowCoordinator {
    state: Arc<Mutex<EditorWindowState>>,
    window_op_lock: Arc<Mutex<()>>,
}

impl EditorWindowCoordinator {
    #[cfg(test)]
    pub fn with_reuse_policy(reuse_policy: WindowReusePolicy) -> Self {
        Self {
            state: Arc::new(Mutex::new(EditorWindowState::with_reuse_policy(
                reuse_policy,
            ))),
            window_op_lock: Arc::new(Mutex::new(())),
        }
    }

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
    ) -> Result<(u64, String, OpenWindowAction), AppError> {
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
            && !guard.destroy_authorized
            && guard.logical_active
            && guard.renderer_booted
            && guard.active_epoch > 0
            && guard.bound_host_id.as_deref() == Some(request.host_id.as_str())
            && request.initial_state.window_epoch == guard.active_epoch
        {
            guard.window_visible = true;
            guard.physical_window_present = true;
            let title = sanitize_editor_window_title(&request.host_display_name);
            return Ok((guard.active_epoch, title, OpenWindowAction::RefocusActive));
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
        let reuse_existing =
            has_existing_window && !guard.destroy_authorized && guard.renderer_booted;
        guard.active_epoch = next_epoch;
        guard.logical_active = true;
        guard.bound_host_id = Some(request.host_id);
        guard.last_state_seq = 1;
        guard.last_intent_seq = 0;
        guard.close_requested_epoch = None;
        guard.close_authorized_epoch = None;
        guard.destroy_authorized = false;
        guard.latest_snapshot = Some(envelope.clone());

        if reuse_existing {
            guard.physical_window_present = true;
            guard.window_visible = true;
            Ok((
                next_epoch,
                title,
                OpenWindowAction::ReuseHidden {
                    envelope: Box::new(envelope),
                },
            ))
        } else {
            if has_existing_window {
                guard.suppressed_destroys = guard.suppressed_destroys.saturating_add(1);
            }
            guard.physical_window_present = false;
            guard.window_visible = false;
            guard.renderer_booted = false;
            Ok((next_epoch, title, OpenWindowAction::CreateNew))
        }
    }

    pub fn mark_window_created(&self, created_epoch: u64) -> u64 {
        if let Ok(mut guard) = self.lock_state() {
            guard.physical_window_create_count =
                guard.physical_window_create_count.saturating_add(1);
            if guard.active_epoch == created_epoch && guard.logical_active {
                guard.physical_window_present = true;
                guard.window_visible = true;
            }
            return guard.physical_window_create_count;
        }
        0
    }

    pub fn rollback_failed_open(&self, failed_epoch: u64, physical_still_exists: bool) {
        if let Ok(mut guard) = self.lock_state()
            && guard.active_epoch == failed_epoch
        {
            guard.logical_active = false;
            guard.window_visible = false;
            guard.bound_host_id = None;
            guard.close_requested_epoch = None;
            guard.close_authorized_epoch = Some(failed_epoch);
            guard.latest_snapshot = None;
            if !physical_still_exists {
                guard.physical_window_present = false;
                guard.renderer_booted = false;
                guard.destroy_authorized = true;
            }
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
        if !guard.logical_active || guard.active_epoch == 0 {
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
        guard.renderer_booted = true;
        guard.physical_window_present = true;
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
        if !guard.logical_active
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
        if !guard.logical_active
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
        let Some(snapshot) = guard.latest_snapshot.as_ref() else {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Detached editor intent rejected without an active snapshot.",
            ));
        };
        validate_intent_against_snapshot(&envelope.intent, snapshot)?;
        guard.last_intent_seq = envelope.seq;
        Ok(envelope)
    }

    pub fn authorize_close_or_retire(
        &self,
        caller_label: &str,
        expected_window_epoch: u64,
    ) -> Result<CloseWindowAction, AppError> {
        if caller_label != MAIN_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the main desktop window may close the detached editor window.",
            ));
        }
        let mut guard = self.lock_state()?;
        if !guard.logical_active || guard.active_epoch != expected_window_epoch {
            return Ok(CloseWindowAction::NoOp);
        }
        guard.logical_active = false;
        guard.window_visible = false;
        guard.bound_host_id = None;
        guard.close_requested_epoch = None;
        guard.close_authorized_epoch = Some(expected_window_epoch);
        guard.latest_snapshot = None;

        match guard.reuse_policy {
            WindowReusePolicy::HideAndReuse
                if guard.physical_window_present && guard.renderer_booted =>
            {
                guard.destroy_authorized = false;
                Ok(CloseWindowAction::HideReusable {
                    window_epoch: expected_window_epoch,
                })
            }
            WindowReusePolicy::HideAndReuse | WindowReusePolicy::DestroyOnClose => {
                guard.destroy_authorized = true;
                Ok(CloseWindowAction::DestroyWindow {
                    window_epoch: expected_window_epoch,
                })
            }
        }
    }

    pub fn on_hide_failed(&self, window_epoch: u64) {
        if let Ok(mut guard) = self.lock_state()
            && guard.active_epoch == window_epoch
        {
            guard.window_visible = false;
            guard.destroy_authorized = true;
        }
    }

    pub fn authorize_and_close_for_main_exit(&self, app: &AppHandle) {
        if let Ok(mut guard) = self.lock_state() {
            guard.logical_active = false;
            guard.window_visible = false;
            guard.bound_host_id = None;
            guard.close_requested_epoch = None;
            guard.latest_snapshot = None;
            guard.destroy_authorized = true;
            if guard.active_epoch > 0 {
                guard.close_authorized_epoch = Some(guard.active_epoch);
            }
        }
        if let Some(editor_win) = app.get_webview_window(EDITOR_WINDOW_LABEL)
            && editor_win.close().is_err()
        {
            let _ = editor_win.destroy();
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
        if guard.destroy_authorized {
            return EditorCloseGateDecision::AllowAuthorizedClose;
        }
        if !guard.logical_active {
            // An already-retired hidden window receiving a native WM close can destroy safely
            // without triggering Reattach or emitting an unexpected-destroy notice.
            guard.destroy_authorized = true;
            return EditorCloseGateDecision::AllowAuthorizedClose;
        }
        if epoch == 0 || guard.close_authorized_epoch == Some(epoch) {
            return EditorCloseGateDecision::AllowAuthorizedClose;
        }
        if !guard.renderer_booted {
            guard.destroy_authorized = true;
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
        if guard.suppressed_destroys > 0 {
            guard.suppressed_destroys -= 1;
            return None;
        }
        let epoch = guard.active_epoch;
        let was_logical_active = guard.logical_active;
        let expected = guard.destroy_authorized || guard.close_authorized_epoch == Some(epoch);

        guard.logical_active = false;
        guard.physical_window_present = false;
        guard.window_visible = false;
        guard.renderer_booted = false;
        guard.destroy_authorized = false;
        guard.bound_host_id = None;
        guard.close_requested_epoch = None;
        guard.latest_snapshot = None;

        if !was_logical_active || epoch == 0 {
            return None;
        }
        Some((epoch, expected))
    }
}

pub fn create_or_rebind_editor_window(
    app: &AppHandle,
    coordinator: &EditorWindowCoordinator,
    caller_label: &str,
    request: OpenDetachedEditorWindowRequest,
) -> Result<OpenDetachedEditorWindowResult, AppError> {
    let _op_guard = coordinator.window_op_lock.lock().map_err(|_| {
        AppError::new(
            ErrorCode::Conflict,
            "Detached editor window operation lock failed.",
        )
    })?;
    let existing_window = app.get_webview_window(EDITOR_WINDOW_LABEL);
    let (epoch, title, action) =
        coordinator.prepare_open(caller_label, request, existing_window.is_some())?;

    match action {
        OpenWindowAction::RefocusActive => {
            if let Some(win) = existing_window {
                let _ = win.set_title(&title);
                let _ = win.set_skip_taskbar(false);
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
            Ok(OpenDetachedEditorWindowResult {
                window_epoch: epoch,
                title,
                created: false,
            })
        }
        OpenWindowAction::ReuseHidden { envelope } => {
            let Some(win) = existing_window else {
                coordinator.rollback_failed_open(epoch, false);
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "Reusable detached editor window is no longer available.",
                ));
            };
            let _ = win.set_title(&title);
            let _ = win.set_skip_taskbar(false);
            let _ = win.unminimize();
            if let Err(error) = win.show() {
                tracing::error!(
                    ?error,
                    epoch,
                    "Failed to show reusable detached editor window"
                );
                coordinator.rollback_failed_open(epoch, true);
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "Failed to show reusable detached editor window.",
                ));
            }
            let _ = win.set_focus();
            if let Err(error) =
                app.emit_to(EDITOR_WINDOW_LABEL, EDITOR_WINDOW_STATE_EVENT, *envelope)
            {
                tracing::error!(
                    ?error,
                    epoch,
                    "Failed to synchronize reusable detached editor window"
                );
                let _ = win.hide();
                let _ = win.set_skip_taskbar(true);
                coordinator.rollback_failed_open(epoch, true);
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "Failed to synchronize reusable detached editor window.",
                ));
            }
            tracing::info!(
                epoch,
                reused = true,
                "Reused singleton detached editor window"
            );
            Ok(OpenDetachedEditorWindowResult {
                window_epoch: epoch,
                title,
                created: false,
            })
        }
        OpenWindowAction::CreateNew => {
            if let Some(leftover) = existing_window
                && leftover.destroy().is_err()
                && let Ok(mut guard) = coordinator.lock_state()
            {
                guard.suppressed_destroys = guard.suppressed_destroys.saturating_sub(1);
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
            .focused(true)
            .disable_drag_drop_handler()
            .on_navigation(|url| crate::is_allowed_window_navigation(EDITOR_WINDOW_LABEL, url))
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);

            match builder.build() {
                Ok(win) => {
                    let create_count = coordinator.mark_window_created(epoch);
                    let _ = win.set_focus();
                    tracing::info!(
                        epoch,
                        physical_window_create_count = create_count,
                        reused = false,
                        "Created detached editor window"
                    );
                    Ok(OpenDetachedEditorWindowResult {
                        window_epoch: epoch,
                        title,
                        created: true,
                    })
                }
                Err(error) => {
                    tracing::error!(
                        ?error,
                        epoch,
                        "Failed to build detached Monaco editor window"
                    );
                    coordinator.rollback_failed_open(epoch, false);
                    Err(AppError::new(
                        ErrorCode::Conflict,
                        "Could not open secondary Monaco editor window.",
                    ))
                }
            }
        }
    }
}

pub fn close_or_hide_editor_window(
    app: &AppHandle,
    coordinator: &EditorWindowCoordinator,
    caller_label: &str,
    expected_window_epoch: u64,
    focus_main: Option<bool>,
) -> Result<bool, AppError> {
    let _op_guard = coordinator.window_op_lock.lock().map_err(|_| {
        AppError::new(
            ErrorCode::Conflict,
            "Detached editor window operation lock failed.",
        )
    })?;
    let action = coordinator.authorize_close_or_retire(caller_label, expected_window_epoch)?;
    match action {
        CloseWindowAction::NoOp => return Ok(false),
        CloseWindowAction::HideReusable { window_epoch } => {
            let lifecycle_event = EditorWindowLifecycleEvent {
                window_epoch,
                kind: EditorWindowLifecycleKind::Closed,
            };
            let _ = app.emit_to(
                EDITOR_WINDOW_LABEL,
                EDITOR_WINDOW_LIFECYCLE_EVENT,
                lifecycle_event.clone(),
            );
            let _ = app.emit_to(
                MAIN_WINDOW_LABEL,
                EDITOR_WINDOW_LIFECYCLE_EVENT,
                lifecycle_event,
            );
            if let Some(editor_win) = app.get_webview_window(EDITOR_WINDOW_LABEL) {
                let _ = editor_win.set_skip_taskbar(true);
                if let Err(error) = editor_win.hide() {
                    tracing::error!(
                        ?error,
                        window_epoch,
                        "Failed to hide reusable detached editor window; falling back to close"
                    );
                    coordinator.on_hide_failed(window_epoch);
                    let _ = editor_win.close();
                }
            }
            tracing::info!(
                window_epoch,
                hidden = true,
                "Retired logical detached session and hid reusable editor window"
            );
        }
        CloseWindowAction::DestroyWindow { window_epoch } => {
            let _ = app.emit_to(
                EDITOR_WINDOW_LABEL,
                EDITOR_WINDOW_LIFECYCLE_EVENT,
                EditorWindowLifecycleEvent {
                    window_epoch,
                    kind: EditorWindowLifecycleKind::Closed,
                },
            );
            if let Some(editor_win) = app.get_webview_window(EDITOR_WINDOW_LABEL) {
                let _ = editor_win.close();
            }
        }
    }
    if focus_main.unwrap_or(true)
        && let Some(main_win) = app.get_webview_window(MAIN_WINDOW_LABEL)
    {
        let _ = main_win.set_focus();
    }
    Ok(true)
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
                audit_warning: None,
                stale_revision: false,
                authority_expired: false,
                baseline_content_sha256: None,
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

        let (epoch, _, action) = coord.prepare_open(MAIN_WINDOW_LABEL, req, false).unwrap();
        assert_eq!(epoch, 1);
        assert_eq!(action, OpenWindowAction::CreateNew);
        coord.mark_window_created(epoch);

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
        coord.mark_window_created(epoch);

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
        let coord = EditorWindowCoordinator::with_reuse_policy(WindowReusePolicy::DestroyOnClose);
        let req = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 1, 1),
        };
        let (epoch, _, _) = coord.prepare_open(MAIN_WINDOW_LABEL, req, false).unwrap();
        coord.mark_window_created(epoch);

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
        assert_eq!(
            coord.on_editor_destroyed(EDITOR_WINDOW_LABEL),
            Some((epoch, true))
        );

        // Reopen & signal ready
        let req2 = OpenDetachedEditorWindowRequest {
            host_id: "host-a".into(),
            host_display_name: "Host A".into(),
            initial_state: sample_envelope("host-a", 2, 1),
        };
        let (epoch2, _, _) = coord.prepare_open(MAIN_WINDOW_LABEL, req2, false).unwrap();
        coord.mark_window_created(epoch2);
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
        coord.mark_window_created(epoch3);
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();
        assert_eq!(
            coord
                .authorize_close_or_retire(MAIN_WINDOW_LABEL, epoch3)
                .unwrap(),
            CloseWindowAction::DestroyWindow {
                window_epoch: epoch3
            }
        );
        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::AllowAuthorizedClose
        );
        assert_eq!(coord.on_editor_destroyed(EDITOR_WINDOW_LABEL), None);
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
        coord.mark_window_created(epoch);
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

    #[test]
    fn linux_hide_and_reuse_separates_physical_window_from_logical_epochs() {
        let coord = EditorWindowCoordinator::with_reuse_policy(WindowReusePolicy::HideAndReuse);

        // Cycle 1: Detach Host A creates physical window once
        let (e1, _, a1) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: sample_envelope("host-a", 1, 1),
                },
                false,
            )
            .unwrap();
        assert_eq!(e1, 1);
        assert_eq!(a1, OpenWindowAction::CreateNew);
        assert_eq!(coord.mark_window_created(e1), 1);
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();

        // Reattach hides physical window and retires epoch 1 immediately
        assert_eq!(
            coord
                .authorize_close_or_retire(MAIN_WINDOW_LABEL, e1)
                .unwrap(),
            CloseWindowAction::HideReusable { window_epoch: e1 }
        );

        // Hidden window cannot re-acquire readiness, send intents, or accept syncs
        assert_eq!(
            coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap_err().code,
            ErrorCode::Conflict
        );
        let stale_intent = DetachedEditorIntentEnvelope {
            window_epoch: e1,
            seq: 1,
            intent: DetachedEditorIntent::SelectTab {
                document_id: "doc-1".into(),
            },
        };
        assert_eq!(
            coord
                .validate_and_record_intent(EDITOR_WINDOW_LABEL, stale_intent.clone())
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        assert_eq!(
            coord
                .validate_and_record_state_sync(
                    MAIN_WINDOW_LABEL,
                    sample_envelope("host-a", e1, 2),
                    false,
                )
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );

        // Cycle 2: Detach Host B reuses existing window without increment of physical create count
        let (e2, _, a2) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-b".into(),
                    host_display_name: "Host B".into(),
                    initial_state: sample_envelope("host-b", 1, 1),
                },
                true,
            )
            .unwrap();
        assert_eq!(e2, 2);
        assert!(matches!(a2, OpenWindowAction::ReuseHidden { .. }));

        // Late epoch-1 intent & epoch-1 Host A sync rejected while epoch 2 is active
        assert_eq!(
            coord
                .validate_and_record_intent(EDITOR_WINDOW_LABEL, stale_intent)
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        assert_eq!(
            coord
                .validate_and_record_state_sync(
                    MAIN_WINDOW_LABEL,
                    sample_envelope("host-a", e1, 2),
                    false,
                )
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );

        // Epoch 2 intents succeed from sequence 1
        assert!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: e2,
                        seq: 1,
                        intent: DetachedEditorIntent::ActivationAck { flush_id: None },
                    },
                )
                .is_ok()
        );
        assert_eq!(coord.lock_state().unwrap().physical_window_create_count, 1);
    }

    #[test]
    fn linux_hide_and_reuse_handles_failed_show_failed_hide_and_unbooted_close() {
        let coord = EditorWindowCoordinator::with_reuse_policy(WindowReusePolicy::HideAndReuse);

        // Closing before renderer_booted destroys rather than hiding an unbooted window
        let (e1, _, _) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: sample_envelope("host-a", 1, 1),
                },
                false,
            )
            .unwrap();
        coord.mark_window_created(e1);
        assert_eq!(
            coord
                .authorize_close_or_retire(MAIN_WINDOW_LABEL, e1)
                .unwrap(),
            CloseWindowAction::DestroyWindow { window_epoch: e1 }
        );
        assert_eq!(coord.on_editor_destroyed(EDITOR_WINDOW_LABEL), None);

        // Recreate cleanly and boot
        let (e2, _, a2) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: sample_envelope("host-a", 1, 1),
                },
                false,
            )
            .unwrap();
        assert_eq!(a2, OpenWindowAction::CreateNew);
        coord.mark_window_created(e2);
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();
        assert_eq!(
            coord
                .authorize_close_or_retire(MAIN_WINDOW_LABEL, e2)
                .unwrap(),
            CloseWindowAction::HideReusable { window_epoch: e2 }
        );

        // Failed show rollback keeps physical_window_present & renderer_booted when physical remains
        let (e3, _, a3) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-b".into(),
                    host_display_name: "Host B".into(),
                    initial_state: sample_envelope("host-b", 1, 1),
                },
                true,
            )
            .unwrap();
        assert!(matches!(a3, OpenWindowAction::ReuseHidden { .. }));
        coord.rollback_failed_open(e3, true);
        {
            let guard = coord.lock_state().unwrap();
            assert!(!guard.logical_active);
            assert!(guard.physical_window_present);
            assert!(guard.renderer_booted);
        }

        // Next Detach still reuses the intact physical window
        let (e4, _, a4) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-b".into(),
                    host_display_name: "Host B".into(),
                    initial_state: sample_envelope("host-b", 1, 1),
                },
                true,
            )
            .unwrap();
        assert_eq!(e4, 4);
        assert!(matches!(a4, OpenWindowAction::ReuseHidden { .. }));

        // If hide() fails, on_hide_failed authorizes fallback close cleanly
        assert_eq!(
            coord
                .authorize_close_or_retire(MAIN_WINDOW_LABEL, e4)
                .unwrap(),
            CloseWindowAction::HideReusable { window_epoch: e4 }
        );
        coord.on_hide_failed(e4);
        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::AllowAuthorizedClose
        );
        assert_eq!(coord.on_editor_destroyed(EDITOR_WINDOW_LABEL), None);
    }

    #[test]
    fn linux_hide_and_reuse_main_exit_and_unexpected_destroy() {
        let coord = EditorWindowCoordinator::with_reuse_policy(WindowReusePolicy::HideAndReuse);

        let (e1, _, _) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: sample_envelope("host-a", 1, 1),
                },
                false,
            )
            .unwrap();
        coord.mark_window_created(e1);
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();

        // Hide on Reattach -> physical window remains hidden and logically inactive
        assert_eq!(
            coord
                .authorize_close_or_retire(MAIN_WINDOW_LABEL, e1)
                .unwrap(),
            CloseWindowAction::HideReusable { window_epoch: e1 }
        );

        // Destroying an already-hidden inactive window (e.g. main shutdown or WM teardown)
        // must NOT emit DestroyedUnexpectedly.
        assert_eq!(
            coord.on_editor_close_requested(EDITOR_WINDOW_LABEL),
            EditorCloseGateDecision::AllowAuthorizedClose
        );
        assert_eq!(coord.on_editor_destroyed(EDITOR_WINDOW_LABEL), None);

        // Active detached crash without authorization DOES report DestroyedUnexpectedly (expected = false)
        let (e2, _, _) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: sample_envelope("host-a", 1, 1),
                },
                false,
            )
            .unwrap();
        coord.mark_window_created(e2);
        coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();
        assert_eq!(
            coord.on_editor_destroyed(EDITOR_WINDOW_LABEL),
            Some((e2, false))
        );
    }

    #[test]
    fn detached_tab_projection_round_trips_authority_expired_and_sha256_fields() {
        let mut env = sample_envelope("host-a", 1, 1);
        env.tabs[0].authority_expired = true;
        env.tabs[0].stale_revision = true;
        env.tabs[0].edit_document_id = None;
        env.tabs[0].baseline_content_sha256 = Some("a".repeat(64));
        env.validate().unwrap();
        let json = serde_json::to_string(&env).unwrap();
        let decoded: DetachedEditorStateEnvelope = serde_json::from_str(&json).unwrap();
        assert!(decoded.tabs[0].authority_expired);
        assert_eq!(
            decoded.tabs[0].baseline_content_sha256.as_deref(),
            Some("a".repeat(64).as_str())
        );
    }

    #[test]
    fn detached_tab_audit_warning_and_dismiss_intent_round_trip() {
        let mut env = sample_envelope("host-a", 1, 1);
        let none_json = serde_json::to_string(&env).unwrap();
        assert!(!none_json.contains("auditWarning"));

        let warning = "The save was accepted, but the local audit record could not be persisted.";
        env.tabs[0].audit_warning = Some(warning.into());
        env.validate().unwrap();
        let json = serde_json::to_string(&env).unwrap();
        let decoded: DetachedEditorStateEnvelope = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded.tabs[0].audit_warning.as_deref(), Some(warning));

        let dismiss_env = DetachedEditorIntentEnvelope {
            window_epoch: 1,
            seq: 1,
            intent: DetachedEditorIntent::DismissAuditWarning {
                document_id: "doc-1".into(),
            },
        };
        let intent_json = serde_json::to_string(&dismiss_env).unwrap();
        assert!(intent_json.contains(r#""kind":"dismissAuditWarning""#));
        assert!(intent_json.contains(r#""documentId":"doc-1""#));
        let decoded_intent: DetachedEditorIntentEnvelope =
            serde_json::from_str(&intent_json).unwrap();
        assert_eq!(decoded_intent, dismiss_env);

        let coord = EditorWindowCoordinator::default();
        coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: env,
                },
                false,
            )
            .unwrap();
        assert!(
            coord
                .validate_and_record_intent(EDITOR_WINDOW_LABEL, dismiss_env)
                .is_ok()
        );
        assert_eq!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: 1,
                        seq: 2,
                        intent: DetachedEditorIntent::DismissAuditWarning {
                            document_id: "doc-evil".into(),
                        },
                    },
                )
                .unwrap_err()
                .code,
            ErrorCode::Policy
        );
    }

    #[test]
    fn enforces_snapshot_scoped_intent_authorization_and_payload_hardening() {
        let coord = EditorWindowCoordinator::default();
        let mut initial = sample_envelope("host-a", 1, 1);
        initial.available_files = vec![DetachedQuickOpenFileProjection {
            name: "app.conf".into(),
            display_name: "app.conf".into(),
            path: "/etc/app.conf".into(),
            size_bytes: Some("4".into()),
        }];
        let (epoch, _, _) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: initial,
                },
                false,
            )
            .unwrap();
        assert_eq!(epoch, 1);

        // Off-list OpenQuickFile rejected
        assert_eq!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: 1,
                        seq: 1,
                        intent: DetachedEditorIntent::OpenQuickFile {
                            path: "/etc/shadow".into(),
                        },
                    },
                )
                .unwrap_err()
                .code,
            ErrorCode::Policy
        );
        // Listed OpenQuickFile accepted
        assert!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: 1,
                        seq: 2,
                        intent: DetachedEditorIntent::OpenQuickFile {
                            path: "/etc/app.conf".into(),
                        },
                    },
                )
                .is_ok()
        );
        // Unknown document_id on PromoteToEditable rejected
        assert_eq!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: 1,
                        seq: 3,
                        intent: DetachedEditorIntent::PromoteToEditable {
                            document_id: "doc-evil".into(),
                            host_session_id: "hs-1".into(),
                            sftp_session_id: "sftp-1".into(),
                        },
                    },
                )
                .unwrap_err()
                .code,
            ErrorCode::Policy
        );
        // Mismatched sftp_session_id on ApproveSave rejected
        assert_eq!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: 1,
                        seq: 4,
                        intent: DetachedEditorIntent::ApproveSave {
                            document_id: "doc-1".into(),
                            host_session_id: "hs-1".into(),
                            sftp_session_id: "sftp-wrong".into(),
                            expected_buffer_generation: 2,
                        },
                    },
                )
                .unwrap_err()
                .code,
            ErrorCode::Policy
        );
        // SyncDraftBuffer with private_key in view_state rejected
        assert_eq!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: 1,
                        seq: 5,
                        intent: DetachedEditorIntent::SyncDraftBuffer {
                            document_id: "doc-1".into(),
                            host_session_id: "hs-1".into(),
                            sftp_session_id: "sftp-1".into(),
                            draft_text_lf: "x".into(),
                            base_buffer_generation: 2,
                            can_undo: false,
                            can_redo: false,
                            view_state: Some(serde_json::json!({ "private_key": "nope" })),
                            flush_id: None,
                        },
                    },
                )
                .unwrap_err()
                .code,
            ErrorCode::Policy
        );
        // SyncDraftBuffer with >16-deep view_state rejected
        let mut deep = serde_json::json!({});
        for _ in 0..20 {
            deep = serde_json::json!({ "a": deep });
        }
        assert_eq!(
            coord
                .validate_and_record_intent(
                    EDITOR_WINDOW_LABEL,
                    DetachedEditorIntentEnvelope {
                        window_epoch: 1,
                        seq: 6,
                        intent: DetachedEditorIntent::SyncDraftBuffer {
                            document_id: "doc-1".into(),
                            host_session_id: "hs-1".into(),
                            sftp_session_id: "sftp-1".into(),
                            draft_text_lf: "x".into(),
                            base_buffer_generation: 2,
                            can_undo: false,
                            can_redo: false,
                            view_state: Some(deep),
                            flush_id: None,
                        },
                    },
                )
                .unwrap_err()
                .code,
            ErrorCode::Validation
        );

        // Raw intent body > 4 MiB rejected before JSON parsing
        assert_eq!(
            parse_bounded_intent_request(&tauri::ipc::InvokeBody::Raw(vec![
                b'a';
                MAX_INTENT_PAYLOAD_BYTES
                    + 1
            ]))
            .unwrap_err()
            .code,
            ErrorCode::Validation
        );

        // State envelope view_state_by_doc_id with unknown doc ID rejected
        let mut unknown_vs = sample_envelope("host-a", 1, 2);
        unknown_vs
            .view_state_by_doc_id
            .insert("doc-other".into(), serde_json::json!({}));
        assert_eq!(unknown_vs.validate().unwrap_err().code, ErrorCode::Policy);

        // State envelope view_state_by_doc_id > MAX_TABS_PER_ENVELOPE rejected
        let mut too_many_vs = sample_envelope("host-a", 1, 2);
        for i in 0..=MAX_TABS_PER_ENVELOPE {
            too_many_vs
                .view_state_by_doc_id
                .insert(format!("doc-{i}"), serde_json::json!({}));
        }
        assert_eq!(
            too_many_vs.validate().unwrap_err().code,
            ErrorCode::Validation
        );
    }

    #[test]
    fn leftover_window_destroy_does_not_clobber_new_epoch() {
        let coord = EditorWindowCoordinator::with_reuse_policy(WindowReusePolicy::DestroyOnClose);
        let (epoch, _, action) = coord
            .prepare_open(
                MAIN_WINDOW_LABEL,
                OpenDetachedEditorWindowRequest {
                    host_id: "host-a".into(),
                    host_display_name: "Host A".into(),
                    initial_state: sample_envelope("host-a", 1, 1),
                },
                true,
            )
            .unwrap();
        assert_eq!(epoch, 1);
        assert_eq!(action, OpenWindowAction::CreateNew);

        // Suppressed destroy from leftover window must NOT wipe epoch 1 or emit DestroyedUnexpectedly
        assert_eq!(coord.on_editor_destroyed(EDITOR_WINDOW_LABEL), None);
        let ready = coord.mark_ready(EDITOR_WINDOW_LABEL).unwrap();
        assert_eq!(ready.window_epoch, 1);
    }
}
