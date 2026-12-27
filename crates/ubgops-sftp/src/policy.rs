use crate::{
    EditorRevision, EntryIdentity, SftpClient, display_name, encode_text, join_remote,
    parent_remote, validate_child_name, validate_remote_path, validate_windows_file_name,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fmt::Write as _,
    fs::File,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;
use ubgops_model::{
    AppError, ConflictPolicy, EditorDocumentId, ErrorCode, FileOperationKind, FileOperationPlan,
    FilePlanId, FilePlanItem, HostId, HostSessionId, OperationRisk, PlannedDestinationAction,
    RemoteEntryKind, SftpSessionId, TextNewline, TreePlanSummary,
};

const PLAN_LIFETIME: Duration = Duration::from_secs(5 * 60);
const PLAN_CAP: usize = 100;
const DOCUMENT_LIFETIME: Duration = Duration::from_secs(60 * 60);

pub const MAX_TREE_DEPTH: usize = 16;
pub const MAX_TREE_ENTRIES: usize = 2_000;
pub const MAX_TREE_FILES: usize = 1_000;
pub const MAX_TREE_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const MAX_TREE_SCAN_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TREE_PLAN_PREVIEW_ITEMS: usize = 50;

#[derive(Clone, Copy, Debug)]
struct TreeBounds {
    max_depth: usize,
    max_entries: usize,
    max_files: usize,
    max_total_bytes: u64,
}

impl Default for TreeBounds {
    fn default() -> Self {
        Self {
            max_depth: MAX_TREE_DEPTH,
            max_entries: MAX_TREE_ENTRIES,
            max_files: MAX_TREE_FILES,
            max_total_bytes: MAX_TREE_TOTAL_BYTES,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ExpiredDocumentTombstone {
    id: EditorDocumentId,
    host: HostId,
    host_session: HostSessionId,
    sftp: SftpSessionId,
}

#[derive(Clone)]
struct EditorDocumentAuthority {
    host: HostId,
    host_session: HostSessionId,
    sftp: SftpSessionId,
    path: String,
    revision: EditorRevision,
    content_digest: [u8; 32],
    newline: TextNewline,
    bom: bool,
    expires: Instant,
    use_state: EditorDocumentUse,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EditorDocumentUse {
    Ready,
    Planning(FilePlanId),
    Pending(FilePlanId),
}

#[derive(Clone, Debug)]
pub struct LocalItem {
    pub path: PathBuf,
    pub display_name: String,
    pub size: u64,
    pub modified: Option<std::time::SystemTime>,
    pub identity: LocalIdentity,
    pub handle: Arc<File>,
}

#[derive(Clone, Debug)]
pub struct LocalDirectory {
    pub path: PathBuf,
    pub display_name: String,
    pub identity: LocalIdentity,
    pub handle: Arc<File>,
}

#[derive(Clone, Debug)]
pub struct RemoteSource {
    pub path: String,
    pub name: String,
    pub size: Option<u64>,
    pub identity: EntryIdentity,
}

#[derive(Clone, Debug)]
pub struct PlannedUpload {
    pub source: LocalItem,
    pub destination: String,
    pub action: DestinationAction<EntryIdentity>,
}

#[derive(Clone, Debug)]
pub struct PlannedDownload {
    pub source: RemoteSource,
    pub destination: LocalDirectory,
    pub file_name: String,
    pub action: DestinationAction<LocalIdentity>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalIdentity {
    pub size: u64,
    pub modified: Option<std::time::SystemTime>,
    pub object_id: LocalObjectId,
}

/// Immutable filesystem object identity. Mutable size and timestamps remain
/// separate preconditions in [`LocalIdentity`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct LocalObjectId {
    pub storage_id: u64,
    pub file_id: u128,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DestinationAction<T> {
    Skip,
    CreateNew,
    ReplaceExisting(T),
}

#[derive(Clone, Debug)]
pub enum MutationSpec {
    CreateDirectory {
        path: String,
    },
    CreateFile {
        path: String,
    },
    Rename {
        source: String,
        destination: String,
        expected_source: EntryIdentity,
    },
    Delete {
        path: String,
        kind: RemoteEntryKind,
        expected: EntryIdentity,
    },
    SetPermissions {
        path: String,
        expected: EntryIdentity,
        expected_mode: u32,
        target_mode: u32,
    },
}

#[derive(Clone, Debug)]
pub enum LocalUploadRoot {
    File(LocalItem),
    Directory {
        name: String,
        directory: LocalDirectory,
    },
}

#[derive(Clone, Debug)]
pub enum LocalUploadTreeSource {
    SingleFile(LocalItem),
    UnderDirectory {
        root_dir: LocalDirectory,
        relative_segments: Vec<String>,
        expected_identity: LocalIdentity,
        expected_size: u64,
    },
}

#[derive(Clone, Debug)]
pub struct PlannedTreeUploadFile {
    pub source: LocalUploadTreeSource,
    pub relative_display: String,
    pub remote_path: String,
    pub action: DestinationAction<EntryIdentity>,
    pub size: u64,
}

#[derive(Clone, Debug)]
pub struct PlannedUploadTree {
    pub root_display: String,
    pub remote_root: String,
    pub directories: Vec<String>,
    pub files: Vec<PlannedTreeUploadFile>,
    pub total_bytes: u64,
    pub transfer_bytes: u64,
    pub transfer_files: u32,
}

#[derive(Clone, Debug)]
pub struct PlannedTreeDownloadFile {
    pub remote: RemoteSource,
    pub relative_dir_segments: Vec<String>,
    pub file_name: String,
    pub relative_display: String,
    pub action: DestinationAction<LocalIdentity>,
    pub size: u64,
}

#[derive(Clone, Debug)]
pub struct PlannedDownloadTree {
    pub root_display: String,
    pub remote_root: String,
    pub local_root: LocalDirectory,
    pub directories: Vec<Vec<String>>,
    pub files: Vec<PlannedTreeDownloadFile>,
    pub total_bytes: u64,
    pub transfer_bytes: u64,
    pub transfer_files: u32,
}

#[derive(Clone)]
pub enum PlanPayload {
    EditorSave {
        client: std::sync::Arc<dyn SftpClient>,
        path: String,
        expected: EditorRevision,
        original_digest: [u8; 32],
        bytes: Vec<u8>,
    },
    Upload {
        client: std::sync::Arc<dyn SftpClient>,
        policy: ConflictPolicy,
        items: Vec<PlannedUpload>,
    },
    UploadTree {
        client: std::sync::Arc<dyn SftpClient>,
        policy: ConflictPolicy,
        tree: PlannedUploadTree,
    },
    Download {
        client: std::sync::Arc<dyn SftpClient>,
        policy: ConflictPolicy,
        items: Vec<PlannedDownload>,
    },
    DownloadTree {
        client: std::sync::Arc<dyn SftpClient>,
        policy: ConflictPolicy,
        tree: PlannedDownloadTree,
    },
    Mutation {
        client: std::sync::Arc<dyn SftpClient>,
        spec: MutationSpec,
    },
}

pub struct InternalPlan {
    pub view: FileOperationPlan,
    pub payload: PlanPayload,
}

struct StoredPlan {
    plan: Option<InternalPlan>,
    expires: Instant,
    editor_document: Option<EditorDocumentId>,
}

struct PlanInsert {
    id: FilePlanId,
    info: ubgops_model::SftpSessionInfo,
    kind: FileOperationKind,
    risk: OperationRisk,
    conflict_policy: Option<ConflictPolicy>,
    items: Vec<FilePlanItem>,
    tree_summary: Option<TreePlanSummary>,
    payload: PlanPayload,
    editor_document: Option<EditorDocumentId>,
}

pub struct FilePlanStore {
    plans: Arc<Mutex<HashMap<FilePlanId, StoredPlan>>>,
    documents: Arc<Mutex<HashMap<EditorDocumentId, EditorDocumentAuthority>>>,
    expired_documents: Arc<Mutex<VecDeque<ExpiredDocumentTombstone>>>,
    lifetime: Duration,
    document_lifetime: Duration,
}

/// A dropped or failed planning future releases only its own reservation.
/// Retirement, expiry and session revocation remove the record and cannot be undone here.
struct EditorPlanningGuard {
    documents: Weak<Mutex<HashMap<EditorDocumentId, EditorDocumentAuthority>>>,
    expired_documents: Weak<Mutex<VecDeque<ExpiredDocumentTombstone>>>,
    document_id: EditorDocumentId,
    reservation: FilePlanId,
    active: bool,
}

impl Drop for EditorPlanningGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let Some(documents) = self.documents.upgrade() else {
            return;
        };
        let Ok(mut documents) = documents.lock() else {
            return;
        };
        release_editor_reservation(
            &mut documents,
            Some(&self.expired_documents),
            self.document_id,
            EditorDocumentUse::Planning(self.reservation),
        );
    }
}

fn push_expired_tombstone(
    queue: &mut VecDeque<ExpiredDocumentTombstone>,
    tombstone: ExpiredDocumentTombstone,
) {
    if queue.contains(&tombstone) {
        return;
    }
    while queue.len() >= PLAN_CAP {
        queue.pop_front();
    }
    queue.push_back(tombstone);
}

fn record_tombstone_weak(
    weak_queue: &Weak<Mutex<VecDeque<ExpiredDocumentTombstone>>>,
    tombstone: ExpiredDocumentTombstone,
) {
    let Some(queue) = weak_queue.upgrade() else {
        return;
    };
    if let Ok(mut queue) = queue.lock() {
        push_expired_tombstone(&mut queue, tombstone);
    }
}

fn release_editor_reservation(
    documents: &mut HashMap<EditorDocumentId, EditorDocumentAuthority>,
    expired_documents: Option<&Weak<Mutex<VecDeque<ExpiredDocumentTombstone>>>>,
    document_id: EditorDocumentId,
    expected: EditorDocumentUse,
) -> bool {
    let Some(document) = documents.get_mut(&document_id) else {
        return false;
    };
    if document.use_state != expected {
        return false;
    }
    if document.expires <= Instant::now() {
        if let Some(removed) = documents.remove(&document_id)
            && let Some(weak_queue) = expired_documents
        {
            record_tombstone_weak(
                weak_queue,
                ExpiredDocumentTombstone {
                    id: document_id,
                    host: removed.host,
                    host_session: removed.host_session,
                    sftp: removed.sftp,
                },
            );
        }
        false
    } else {
        document.use_state = EditorDocumentUse::Ready;
        true
    }
}

impl Default for FilePlanStore {
    fn default() -> Self {
        Self {
            plans: Arc::default(),
            documents: Arc::default(),
            expired_documents: Arc::default(),
            lifetime: PLAN_LIFETIME,
            document_lifetime: DOCUMENT_LIFETIME,
        }
    }
}

impl FilePlanStore {
    #[cfg(test)]
    fn with_document_lifetime(document_lifetime: Duration) -> Self {
        Self {
            document_lifetime,
            ..Self::default()
        }
    }

    fn record_expired_tombstone(&self, tombstone: ExpiredDocumentTombstone) {
        if let Ok(mut queue) = self.expired_documents.lock() {
            push_expired_tombstone(&mut queue, tombstone);
        }
    }

    fn has_expired_tombstone(
        &self,
        id: EditorDocumentId,
        host: HostId,
        host_session: HostSessionId,
        sftp: SftpSessionId,
    ) -> bool {
        self.expired_documents.lock().is_ok_and(|queue| {
            queue.iter().any(|t| {
                t.id == id && t.host == host && t.host_session == host_session && t.sftp == sftp
            })
        })
    }

    /// Revokes every unconsumed plan and editor-document authority during process shutdown.
    pub fn revoke_all(&self) -> Result<(), AppError> {
        self.documents
            .lock()
            .map_err(|_| policy_error("File authority is unavailable."))?
            .clear();
        self.plans
            .lock()
            .map_err(|_| policy_error("File authority is unavailable."))?
            .clear();
        self.expired_documents
            .lock()
            .map_err(|_| policy_error("File authority is unavailable."))?
            .clear();
        Ok(())
    }

    pub fn revoke_session(&self, host: HostId, host_session: HostSessionId) {
        let mut documents = self.documents.lock().ok();
        if let Some(documents) = documents.as_mut() {
            documents.retain(|_, value| value.host != host || value.host_session != host_session);
        }
        drop(documents);
        if let Ok(mut plans) = self.plans.lock() {
            plans.retain(|_, stored| {
                stored.plan.as_ref().is_some_and(|plan| {
                    plan.view.host_id != host || plan.view.host_session_id != host_session
                })
            });
        }
        if let Ok(mut expired) = self.expired_documents.lock() {
            expired.retain(|t| t.host != host || t.host_session != host_session);
        }
    }

    pub fn has_active_editor_document(
        &self,
        host: HostId,
        host_session: HostSessionId,
        sftp: SftpSessionId,
        path: &str,
    ) -> Result<bool, AppError> {
        let mut documents = self
            .documents
            .lock()
            .map_err(|_| policy_error("The editor authority store is unavailable."))?;
        let now = Instant::now();
        let expired: Vec<(EditorDocumentId, ExpiredDocumentTombstone)> = documents
            .iter()
            .filter_map(|(id, value)| {
                (value.expires <= now).then_some((
                    *id,
                    ExpiredDocumentTombstone {
                        id: *id,
                        host: value.host,
                        host_session: value.host_session,
                        sftp: value.sftp,
                    },
                ))
            })
            .collect();
        for (id, _) in &expired {
            documents.remove(id);
        }
        if !expired.is_empty() {
            let mut plans = self
                .plans
                .lock()
                .map_err(|_| policy_error("The file plan store is unavailable."))?;
            plans.retain(|_, stored| {
                !stored.editor_document.is_some_and(|doc_id| {
                    expired.iter().any(|(expired_id, _)| *expired_id == doc_id)
                })
            });
            drop(plans);
            if let Ok(mut queue) = self.expired_documents.lock() {
                for (_, tombstone) in &expired {
                    push_expired_tombstone(&mut queue, *tombstone);
                }
            }
        }
        Ok(documents.values().any(|value| {
            (
                value.host,
                value.host_session,
                value.sftp,
                value.path.as_str(),
            ) == (host, host_session, sftp, path)
        }))
    }

    pub fn register_editor_document(
        &self,
        client: &dyn SftpClient,
        path: String,
        revision: EditorRevision,
        original_bytes: &[u8],
        newline: TextNewline,
        bom: bool,
    ) -> Result<EditorDocumentId, AppError> {
        let info = client.info();
        validate_remote_path(&path)?;
        let mut documents = self
            .documents
            .lock()
            .map_err(|_| policy_error("The editor authority store is unavailable."))?;
        let now = Instant::now();
        let expired: Vec<(EditorDocumentId, ExpiredDocumentTombstone)> = documents
            .iter()
            .filter_map(|(id, value)| {
                (value.expires <= now).then_some((
                    *id,
                    ExpiredDocumentTombstone {
                        id: *id,
                        host: value.host,
                        host_session: value.host_session,
                        sftp: value.sftp,
                    },
                ))
            })
            .collect();
        for (id, _) in &expired {
            documents.remove(id);
        }
        if !expired.is_empty() {
            let mut plans = self
                .plans
                .lock()
                .map_err(|_| policy_error("The file plan store is unavailable."))?;
            plans.retain(|_, stored| {
                !stored.editor_document.is_some_and(|doc_id| {
                    expired.iter().any(|(expired_id, _)| *expired_id == doc_id)
                })
            });
            drop(plans);
            if let Ok(mut queue) = self.expired_documents.lock() {
                for (_, tombstone) in &expired {
                    push_expired_tombstone(&mut queue, *tombstone);
                }
            }
        }
        if documents.values().any(|value| {
            (
                value.host,
                value.host_session,
                value.sftp,
                value.path.as_str(),
            ) == (info.host_id, info.host_session_id, info.id, path.as_str())
        }) {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "An active editor authority already exists for this file in this SFTP session. Discard or close it before opening again.",
            ));
        }
        if documents.len() >= PLAN_CAP {
            return Err(policy_error("Too many editor documents are open."));
        }
        let id = EditorDocumentId::new();
        documents.insert(
            id,
            EditorDocumentAuthority {
                host: info.host_id,
                host_session: info.host_session_id,
                sftp: info.id,
                path,
                revision,
                content_digest: Sha256::digest(original_bytes).into(),
                newline,
                bom,
                expires: Instant::now() + self.document_lifetime,
                use_state: EditorDocumentUse::Ready,
            },
        );
        let expires = documents.get(&id).expect("inserted document").expires;
        drop(documents);
        schedule_document_expiry(
            Arc::downgrade(&self.documents),
            Arc::downgrade(&self.plans),
            Arc::downgrade(&self.expired_documents),
            id,
            expires,
        );
        Ok(id)
    }

    /// Retires only a matching, still-pending editor document. A consumed or
    /// session-revoked token is already retired and may be discarded again.
    pub fn discard_editor_document(
        &self,
        id: EditorDocumentId,
        host: HostId,
        host_session: HostSessionId,
        sftp: SftpSessionId,
    ) -> Result<(), AppError> {
        let mut documents = self
            .documents
            .lock()
            .map_err(|_| policy_error("The editor authority store is unavailable."))?;
        let Some(document) = documents.get(&id) else {
            drop(documents);
            if let Ok(mut expired) = self.expired_documents.lock() {
                expired.retain(|t| {
                    t.id != id || (t.host, t.host_session, t.sftp) != (host, host_session, sftp)
                });
            }
            return Ok(());
        };
        if (document.host, document.host_session, document.sftp) != (host, host_session, sftp) {
            return Err(policy_error(
                "The editor document belongs to another SFTP session.",
            ));
        }
        let pending = match document.use_state {
            EditorDocumentUse::Pending(plan_id) => Some(plan_id),
            _ => None,
        };
        documents.remove(&id);
        drop(documents);
        if let Some(plan_id) = pending {
            let mut plans = self
                .plans
                .lock()
                .map_err(|_| policy_error("The file plan store is unavailable."))?;
            if plans
                .get(&plan_id)
                .is_some_and(|stored| stored.editor_document == Some(id))
            {
                plans.remove(&plan_id);
            }
        }
        if let Ok(mut expired) = self.expired_documents.lock() {
            expired.retain(|t| {
                t.id != id || (t.host, t.host_session, t.sftp) != (host, host_session, sftp)
            });
        }
        Ok(())
    }

    pub async fn plan_editor_save(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        document_id: EditorDocumentId,
        text: String,
    ) -> Result<FileOperationPlan, AppError> {
        let info = client.info();
        let reservation = FilePlanId::new();
        let document = {
            let mut documents = self
                .documents
                .lock()
                .map_err(|_| policy_error("The editor authority store is unavailable."))?;
            let Some(existing) = documents.get_mut(&document_id) else {
                drop(documents);
                if self.has_expired_tombstone(
                    document_id,
                    info.host_id,
                    info.host_session_id,
                    info.id,
                ) {
                    return Err(expired_editor_document_error());
                }
                return Err(policy_error("The editor document is stale; reload it."));
            };
            if (existing.host, existing.host_session, existing.sftp)
                != (info.host_id, info.host_session_id, info.id)
            {
                return Err(policy_error(
                    "The editor document belongs to an old or expired session.",
                ));
            }
            if existing.expires <= Instant::now() {
                let tombstone = ExpiredDocumentTombstone {
                    id: document_id,
                    host: existing.host,
                    host_session: existing.host_session,
                    sftp: existing.sftp,
                };
                let pending = match documents.remove(&document_id).map(|v| v.use_state) {
                    Some(EditorDocumentUse::Pending(plan_id)) => Some(plan_id),
                    _ => None,
                };
                drop(documents);
                if let Some(plan_id) = pending
                    && let Ok(mut plans) = self.plans.lock()
                    && plans
                        .get(&plan_id)
                        .is_some_and(|stored| stored.editor_document == Some(document_id))
                {
                    plans.remove(&plan_id);
                }
                self.record_expired_tombstone(tombstone);
                return Err(expired_editor_document_error());
            }
            if existing.use_state != EditorDocumentUse::Ready {
                return Err(policy_error(
                    "A save is already being prepared or reviewed for this document.",
                ));
            }
            existing.use_state = EditorDocumentUse::Planning(reservation);
            existing.clone()
        };
        let mut guard = EditorPlanningGuard {
            documents: Arc::downgrade(&self.documents),
            expired_documents: Arc::downgrade(&self.expired_documents),
            document_id,
            reservation,
            active: true,
        };
        if !supports(&info, "posix-rename@openssh.com", "1") {
            return Err(AppError::new(
                ErrorCode::SftpUnavailable,
                "Safe editor replacement requires posix-rename@openssh.com v1.",
            ));
        }
        let bytes = encode_text(&text, document.newline, document.bom)?;
        if client.editor_revision(&document.path).await? != document.revision {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote file changed since it was opened.",
            ));
        }
        let current_bytes = client.read_editor_bytes(&document.path).await?;
        if <[u8; 32]>::from(Sha256::digest(&current_bytes)) != document.content_digest {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote file contents changed since it was opened.",
            ));
        }
        let mut documents = self
            .documents
            .lock()
            .map_err(|_| policy_error("The editor authority store is unavailable."))?;
        let Some(current) = documents.get(&document_id) else {
            drop(documents);
            guard.active = false;
            if self.has_expired_tombstone(document_id, info.host_id, info.host_session_id, info.id)
            {
                return Err(expired_editor_document_error());
            }
            return Err(policy_error(
                "The editor document was retired during planning.",
            ));
        };
        if (current.host, current.host_session, current.sftp)
            != (info.host_id, info.host_session_id, info.id)
        {
            return Err(policy_error(
                "The editor document belongs to an old or expired session.",
            ));
        }
        if current.expires <= Instant::now() {
            let tombstone = ExpiredDocumentTombstone {
                id: document_id,
                host: current.host,
                host_session: current.host_session,
                sftp: current.sftp,
            };
            let pending = match documents.remove(&document_id).map(|v| v.use_state) {
                Some(EditorDocumentUse::Pending(plan_id)) => Some(plan_id),
                _ => None,
            };
            drop(documents);
            guard.active = false;
            if let Some(plan_id) = pending
                && let Ok(mut plans) = self.plans.lock()
                && plans
                    .get(&plan_id)
                    .is_some_and(|stored| stored.editor_document == Some(document_id))
            {
                plans.remove(&plan_id);
            }
            self.record_expired_tombstone(tombstone);
            return Err(expired_editor_document_error());
        }
        if current.use_state != EditorDocumentUse::Planning(reservation) {
            return Err(policy_error(
                "The editor document was retired or expired during planning.",
            ));
        }
        let view = self.insert_with_id(PlanInsert {
            id: reservation,
            info,
            kind: FileOperationKind::EditText,
            risk: OperationRisk::High,
            conflict_policy: None,
            items: vec![FilePlanItem {
                source_display: "Edited text".into(),
                destination_display: display_name(&document.path),
                size_bytes: Some(bytes.len().to_string()),
                action: None,
                has_conflict: None,
            }],
            tree_summary: None,
            payload: PlanPayload::EditorSave {
                client,
                path: document.path,
                expected: document.revision,
                original_digest: document.content_digest,
                bytes,
            },
            editor_document: Some(document_id),
        })?;
        documents
            .get_mut(&document_id)
            .expect("verified reservation")
            .use_state = EditorDocumentUse::Pending(reservation);
        guard.active = false;
        Ok(view)
    }

    /// Discards only the named pending plan. If execution consumed it first,
    /// the active job owns its resources and this operation is idempotent.
    pub fn discard(
        &self,
        id: FilePlanId,
        host: HostId,
        host_session: HostSessionId,
        sftp: SftpSessionId,
    ) -> Result<bool, AppError> {
        let mut documents = self
            .documents
            .lock()
            .map_err(|_| policy_error("The editor authority store is unavailable."))?;
        let mut plans = self
            .plans
            .lock()
            .map_err(|_| policy_error("The file plan store is unavailable."))?;
        let Some(stored) = plans.get(&id) else {
            return Ok(false);
        };
        let editor_document = stored.editor_document;
        if stored.expires <= Instant::now() {
            plans.remove(&id);
            if let Some(document_id) = editor_document {
                release_editor_reservation(
                    &mut documents,
                    Some(&Arc::downgrade(&self.expired_documents)),
                    document_id,
                    EditorDocumentUse::Pending(id),
                );
            }
            return Ok(false);
        }
        let Some(plan) = stored.plan.as_ref() else {
            plans.remove(&id);
            return Ok(false);
        };
        if (
            plan.view.host_id,
            plan.view.host_session_id,
            plan.view.sftp_session_id,
        ) != (host, host_session, sftp)
        {
            return Err(policy_error(
                "The file-operation plan does not belong to this host session.",
            ));
        }
        plans.remove(&id);
        if let Some(document_id) = editor_document {
            return Ok(release_editor_reservation(
                &mut documents,
                Some(&Arc::downgrade(&self.expired_documents)),
                document_id,
                EditorDocumentUse::Pending(id),
            ));
        }
        Ok(true)
    }

    pub async fn plan_upload_tree(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        roots: Vec<LocalUploadRoot>,
        remote_directory: String,
        policy: ConflictPolicy,
        cancel: CancellationToken,
    ) -> Result<FileOperationPlan, AppError> {
        self.plan_upload_tree_with_bounds(
            client,
            roots,
            remote_directory,
            policy,
            cancel,
            TreeBounds::default(),
            MAX_TREE_SCAN_TIMEOUT,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn plan_upload_tree_with_bounds(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        roots: Vec<LocalUploadRoot>,
        remote_directory: String,
        policy: ConflictPolicy,
        cancel: CancellationToken,
        bounds: TreeBounds,
        timeout: Duration,
    ) -> Result<FileOperationPlan, AppError> {
        validate_remote_path(&remote_directory)?;
        if roots.is_empty() {
            return Err(policy_error("Select at least one file or folder."));
        }
        let remote_root_stat = client.stat(&remote_directory).await?;
        if remote_root_stat.kind != RemoteEntryKind::Directory {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote destination is not a directory.",
            ));
        }

        let scan_cancel = cancel.child_token();
        let remote_dir_for_scan = remote_directory.clone();
        let result = tokio::time::timeout(timeout, async {
            let cancel_for_blocking = scan_cancel.clone();
            let scanned = tokio::task::spawn_blocking(move || {
                walk_local_upload_roots(roots, &remote_dir_for_scan, bounds, &cancel_for_blocking)
            })
            .await
            .map_err(|_| policy_error("The local folder scan task failed."))??;

            let info = client.info();
            let mut existing_remote_dirs: HashSet<String> = HashSet::new();
            existing_remote_dirs.insert(normalize_remote_dir(&remote_directory));
            for dir_path in &scanned.directories {
                if scan_cancel.is_cancelled() {
                    return Err(AppError::new(
                        ErrorCode::Cancelled,
                        "The folder scan was cancelled.",
                    ));
                }
                let parent = normalize_remote_dir(&parent_remote(dir_path)?);
                if existing_remote_dirs.contains(&parent)
                    && let Some(existing) = client.identity(dir_path).await?
                {
                    if existing.kind != RemoteEntryKind::Directory {
                        return Err(AppError::new(
                            ErrorCode::Conflict,
                            "A remote file or symlink already exists where a directory is planned.",
                        ));
                    }
                    existing_remote_dirs.insert(normalize_remote_dir(dir_path));
                }
            }

            let mut planned_remote_paths: HashSet<String> = HashSet::new();
            let mut files = Vec::with_capacity(scanned.files.len());
            let mut conflict_count: u32 = 0;
            let mut skipped_count: u32 = 0;
            let mut transfer_bytes: u64 = 0;
            let mut transfer_files: u32 = 0;
            let mut preview_conflicts: Vec<FilePlanItem> = Vec::new();

            for entry in scanned.files {
                if scan_cancel.is_cancelled() {
                    return Err(AppError::new(
                        ErrorCode::Cancelled,
                        "The folder scan was cancelled.",
                    ));
                }
                let parent = parent_remote(&entry.remote_path)?;
                let parent_norm = normalize_remote_dir(&parent);
                let existing = if existing_remote_dirs.contains(&parent_norm) {
                    client.identity(&entry.remote_path).await?
                } else {
                    None
                };
                if let Some(ref ex) = existing
                    && ex.kind != RemoteEntryKind::File
                {
                    return Err(AppError::new(
                        ErrorCode::Conflict,
                        "A remote directory or special entry already exists at a planned file destination.",
                    ));
                }
                let (final_remote, action, planned_action, has_conflict) = match (existing, policy)
                {
                    (None, _) if supports(&info, "hardlink@openssh.com", "1") => (
                        entry.remote_path.clone(),
                        DestinationAction::CreateNew,
                        PlannedDestinationAction::CreateNew,
                        false,
                    ),
                    (None, _) => {
                        return Err(policy_error(
                            "Safe new-file finalization requires hardlink@openssh.com v1.",
                        ));
                    }
                    (Some(_), ConflictPolicy::Skip) => (
                        entry.remote_path.clone(),
                        DestinationAction::Skip,
                        PlannedDestinationAction::Skip,
                        true,
                    ),
                    (Some(_), ConflictPolicy::KeepBoth)
                        if supports(&info, "hardlink@openssh.com", "1") =>
                    {
                        let base_name = entry
                            .remote_path
                            .rsplit_once('/')
                            .map_or(entry.remote_path.as_str(), |(_, n)| n);
                        let candidate = keep_both_remote_avoiding(
                            client.as_ref(),
                            &parent,
                            base_name,
                            &planned_remote_paths,
                        )
                        .await?;
                        (
                            candidate,
                            DestinationAction::CreateNew,
                            PlannedDestinationAction::KeepBoth,
                            true,
                        )
                    }
                    (Some(_), ConflictPolicy::KeepBoth) => {
                        return Err(policy_error(
                            "Keep both requires hardlink@openssh.com v1 on the server.",
                        ));
                    }
                    (Some(expected), ConflictPolicy::Replace)
                        if supports(&info, "posix-rename@openssh.com", "1") =>
                    {
                        (
                            entry.remote_path.clone(),
                            DestinationAction::ReplaceExisting(expected),
                            PlannedDestinationAction::ReplaceExisting,
                            true,
                        )
                    }
                    (Some(_), ConflictPolicy::Replace) => {
                        return Err(policy_error(
                            "Replace requires posix-rename@openssh.com v1 on the server.",
                        ));
                    }
                };
                planned_remote_paths.insert(final_remote.clone());
                if has_conflict {
                    conflict_count = conflict_count.saturating_add(1);
                    if matches!(action, DestinationAction::Skip) {
                        skipped_count = skipped_count.saturating_add(1);
                    }
                    if preview_conflicts.len() < MAX_TREE_PLAN_PREVIEW_ITEMS {
                        preview_conflicts.push(FilePlanItem {
                            source_display: entry.relative_display.clone(),
                            destination_display: display_name(&final_remote),
                            size_bytes: Some(entry.size.to_string()),
                            action: Some(planned_action),
                            has_conflict: Some(true),
                        });
                    }
                }
                if !matches!(action, DestinationAction::Skip) {
                    transfer_bytes = transfer_bytes
                        .checked_add(entry.size)
                        .ok_or_else(|| policy_error("The folder transfer byte total overflowed."))?;
                    transfer_files = transfer_files.saturating_add(1);
                }
                files.push(PlannedTreeUploadFile {
                    source: entry.source,
                    relative_display: entry.relative_display,
                    remote_path: final_remote,
                    action,
                    size: entry.size,
                });
            }

            let items = if conflict_count > 0 {
                preview_conflicts
            } else {
                vec![FilePlanItem {
                    source_display: scanned.root_display.clone(),
                    destination_display: display_name(&scanned.remote_root),
                    size_bytes: Some(scanned.total_bytes.to_string()),
                    action: Some(PlannedDestinationAction::CreateNew),
                    has_conflict: Some(false),
                }]
            };
            let total_directories = u32::try_from(scanned.directories.len()).unwrap_or(u32::MAX);
            let total_files = u32::try_from(files.len()).unwrap_or(u32::MAX);
            let summary = TreePlanSummary {
                root_display: scanned.root_display.clone(),
                destination_display: display_name(&scanned.remote_root),
                total_directories,
                total_files,
                total_bytes: scanned.total_bytes.to_string(),
                conflict_count,
                skipped_count,
            };
            let tree = PlannedUploadTree {
                root_display: scanned.root_display,
                remote_root: scanned.remote_root,
                directories: scanned.directories,
                files,
                total_bytes: scanned.total_bytes,
                transfer_bytes,
                transfer_files,
            };
            self.insert_with_summary(
                info,
                FileOperationKind::UploadTree,
                OperationRisk::Moderate,
                Some(policy),
                items,
                Some(summary),
                PlanPayload::UploadTree {
                    client,
                    policy,
                    tree,
                },
            )
        })
        .await;
        match result {
            Ok(inner) => inner,
            Err(_) => {
                scan_cancel.cancel();
                Err(policy_error(
                    "Scanning the selected folder timed out after 30 seconds.",
                ))
            }
        }
    }

    pub async fn plan_download_tree(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        remote_paths: Vec<String>,
        local_directory: LocalDirectory,
        policy: ConflictPolicy,
        cancel: CancellationToken,
    ) -> Result<FileOperationPlan, AppError> {
        self.plan_download_tree_with_bounds(
            client,
            remote_paths,
            local_directory,
            policy,
            cancel,
            TreeBounds::default(),
            MAX_TREE_SCAN_TIMEOUT,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn plan_download_tree_with_bounds(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        remote_paths: Vec<String>,
        local_directory: LocalDirectory,
        policy: ConflictPolicy,
        cancel: CancellationToken,
        bounds: TreeBounds,
        timeout: Duration,
    ) -> Result<FileOperationPlan, AppError> {
        if remote_paths.is_empty() {
            return Err(policy_error("Select at least one remote file or folder."));
        }
        validate_local_directory_handle(&local_directory)?;
        let scan_cancel = cancel.child_token();

        let result = tokio::time::timeout(timeout, async {
            let mut top_level_lower: HashSet<String> = HashSet::new();
            let mut directories: Vec<Vec<String>> = Vec::new();
            let mut raw_files: Vec<(RemoteSource, Vec<String>, String, String, u64)> = Vec::new();
            let mut entry_count: usize = 0;
            let mut file_count: usize = 0;
            let mut total_bytes: u64 = 0;
            let mut top_names: Vec<String> = Vec::new();
            let mut single_remote_root: Option<String> = None;

            for remote_path in &remote_paths {
                if scan_cancel.is_cancelled() {
                    return Err(AppError::new(
                        ErrorCode::Cancelled,
                        "The remote folder scan was cancelled.",
                    ));
                }
                validate_remote_path(remote_path)?;
                let stat = client.stat(remote_path).await?;
                validate_child_name(&stat.name)?;
                validate_windows_file_name(&stat.name)?;
                if !top_level_lower.insert(stat.name.to_lowercase()) {
                    return Err(AppError::new(
                        ErrorCode::Conflict,
                        "Selected entries collide case-insensitively on Windows.",
                    ));
                }
                top_names.push(stat.name.clone());
                if remote_paths.len() == 1 {
                    single_remote_root = Some(remote_path.clone());
                }
                match stat.kind {
                    RemoteEntryKind::File => {
                        entry_count = entry_count.saturating_add(1);
                        if entry_count > bounds.max_entries {
                            return Err(policy_error(
                                "The folder exceeds the 2,000-entry safety limit.",
                            ));
                        }
                        file_count = file_count.saturating_add(1);
                        if file_count > bounds.max_files {
                            return Err(policy_error(
                                "The folder exceeds the 1,000-file safety limit.",
                            ));
                        }
                        let identity = client.identity(remote_path).await?.ok_or_else(|| {
                            AppError::new(ErrorCode::NotFound, "The remote file no longer exists.")
                        })?;
                        let size = identity.size.ok_or_else(|| {
                            policy_error(
                                "Remote file size is required for bounded folder downloads.",
                            )
                        })?;
                        total_bytes = total_bytes
                            .checked_add(size)
                            .ok_or_else(|| policy_error("The folder total size overflowed."))?;
                        if total_bytes > bounds.max_total_bytes {
                            return Err(policy_error(
                                "The folder exceeds the 2 GiB total transfer limit.",
                            ));
                        }
                        let rel_display = display_name(&stat.name);
                        raw_files.push((
                            RemoteSource {
                                path: remote_path.clone(),
                                name: stat.name.clone(),
                                size: identity.size,
                                identity,
                            },
                            Vec::new(),
                            stat.name,
                            rel_display,
                            size,
                        ));
                    }
                    RemoteEntryKind::Directory => {
                        entry_count = entry_count.saturating_add(1);
                        if entry_count > bounds.max_entries {
                            return Err(policy_error(
                                "The folder exceeds the 2,000-entry safety limit.",
                            ));
                        }
                        let root_segs = vec![stat.name.clone()];
                        directories.push(root_segs.clone());
                        let mut stack: Vec<(String, Vec<String>, usize)> =
                            vec![(remote_path.clone(), root_segs, 0)];
                        while let Some((cur_remote, cur_segs, depth)) = stack.pop() {
                            if scan_cancel.is_cancelled() {
                                return Err(AppError::new(
                                    ErrorCode::Cancelled,
                                    "The remote folder scan was cancelled.",
                                ));
                            }
                            let listing = client.list(&cur_remote, scan_cancel.clone()).await?;
                            if listing.partial {
                                return Err(policy_error(
                                    "A remote directory listing was partial and cannot be downloaded recursively.",
                                ));
                            }
                            let mut children = listing.entries;
                            children.sort_by(|a, b| a.name.cmp(&b.name));
                            let mut seen_lower: HashSet<String> = HashSet::new();
                            for child in children {
                                if matches!(
                                    child.kind,
                                    RemoteEntryKind::Symlink
                                        | RemoteEntryKind::Other
                                        | RemoteEntryKind::Unknown
                                ) {
                                    return Err(policy_error(
                                        "Symbolic links and special entries cannot be downloaded recursively.",
                                    ));
                                }
                                validate_child_name(&child.name)?;
                                validate_windows_file_name(&child.name)?;
                                validate_remote_path(&child.path)?;
                                if !seen_lower.insert(child.name.to_lowercase()) {
                                    return Err(AppError::new(
                                        ErrorCode::Conflict,
                                        "Remote directory contains names that collide case-insensitively on Windows.",
                                    ));
                                }
                                match child.kind {
                                    RemoteEntryKind::Directory => {
                                        if depth + 1 > bounds.max_depth {
                                            return Err(policy_error(
                                                "The folder exceeds the maximum depth of 16 subdirectories.",
                                            ));
                                        }
                                        entry_count = entry_count.saturating_add(1);
                                        if entry_count > bounds.max_entries {
                                            return Err(policy_error(
                                                "The folder exceeds the 2,000-entry safety limit.",
                                            ));
                                        }
                                        let mut next_segs = cur_segs.clone();
                                        next_segs.push(child.name);
                                        directories.push(next_segs.clone());
                                        stack.push((child.path, next_segs, depth + 1));
                                    }
                                    RemoteEntryKind::File => {
                                        entry_count = entry_count.saturating_add(1);
                                        if entry_count > bounds.max_entries {
                                            return Err(policy_error(
                                                "The folder exceeds the 2,000-entry safety limit.",
                                            ));
                                        }
                                        file_count = file_count.saturating_add(1);
                                        if file_count > bounds.max_files {
                                            return Err(policy_error(
                                                "The folder exceeds the 1,000-file safety limit.",
                                            ));
                                        }
                                        let identity =
                                            remote_entry_identity(client.as_ref(), &child).await?;
                                        let size = identity.size.ok_or_else(|| {
                                            policy_error(
                                                "Remote file size is required for bounded folder downloads.",
                                            )
                                        })?;
                                        total_bytes = total_bytes.checked_add(size).ok_or_else(
                                            || policy_error("The folder total size overflowed."),
                                        )?;
                                        if total_bytes > bounds.max_total_bytes {
                                            return Err(policy_error(
                                                "The folder exceeds the 2 GiB total transfer limit.",
                                            ));
                                        }
                                        let mut display_segs = cur_segs.clone();
                                        display_segs.push(child.name.clone());
                                        let rel_display = display_name(&display_segs.join("/"));
                                        raw_files.push((
                                            RemoteSource {
                                                path: child.path,
                                                name: child.name.clone(),
                                                size: identity.size,
                                                identity,
                                            },
                                            cur_segs.clone(),
                                            child.name,
                                            rel_display,
                                            size,
                                        ));
                                    }
                                    _ => {
                                        return Err(policy_error(
                                            "Symbolic links and special entries cannot be downloaded recursively.",
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    _ => {
                        return Err(policy_error(
                            "Symbolic links and special entries cannot be downloaded recursively.",
                        ));
                    }
                }
            }

            let local_root_for_check = local_directory.clone();
            let dirs_for_check = directories.clone();
            let (files, conflict_count, skipped_count, transfer_bytes, transfer_files, preview_conflicts) =
                tokio::task::spawn_blocking(move || {
                    check_local_download_conflicts(
                        &local_root_for_check,
                        &dirs_for_check,
                        raw_files,
                        policy,
                    )
                })
                .await
                .map_err(|_| policy_error("The local conflict check task failed."))??;

            let root_display = if top_names.len() == 1 {
                display_name(&top_names[0])
            } else {
                format!("{} items", top_names.len())
            };
            let remote_root = single_remote_root.unwrap_or_else(|| root_display.clone());
            let destination_display = display_name(&local_directory.display_name);
            let items = if conflict_count > 0 {
                preview_conflicts
            } else {
                vec![FilePlanItem {
                    source_display: root_display.clone(),
                    destination_display: destination_display.clone(),
                    size_bytes: Some(total_bytes.to_string()),
                    action: Some(PlannedDestinationAction::CreateNew),
                    has_conflict: Some(false),
                }]
            };
            let total_directories = u32::try_from(directories.len()).unwrap_or(u32::MAX);
            let total_files = u32::try_from(files.len()).unwrap_or(u32::MAX);
            let summary = TreePlanSummary {
                root_display: root_display.clone(),
                destination_display,
                total_directories,
                total_files,
                total_bytes: total_bytes.to_string(),
                conflict_count,
                skipped_count,
            };
            let tree = PlannedDownloadTree {
                root_display,
                remote_root,
                local_root: local_directory,
                directories,
                files,
                total_bytes,
                transfer_bytes,
                transfer_files,
            };
            self.insert_with_summary(
                client.info(),
                FileOperationKind::DownloadTree,
                OperationRisk::Moderate,
                Some(policy),
                items,
                Some(summary),
                PlanPayload::DownloadTree {
                    client,
                    policy,
                    tree,
                },
            )
        })
        .await;
        match result {
            Ok(inner) => inner,
            Err(_) => {
                scan_cancel.cancel();
                Err(policy_error(
                    "Scanning the selected remote folder timed out after 30 seconds.",
                ))
            }
        }
    }

    pub async fn plan_upload(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        sources: Vec<LocalItem>,
        remote_directory: &str,
        policy: ConflictPolicy,
    ) -> Result<FileOperationPlan, AppError> {
        validate_remote_path(remote_directory)?;
        if sources.is_empty() {
            return Err(policy_error("Select at least one regular file."));
        }
        let mut planned = Vec::with_capacity(sources.len());
        let mut items = Vec::with_capacity(sources.len());
        let mut seen_names: HashSet<String> = HashSet::new();
        let mut taken_remote: HashSet<String> = HashSet::new();
        for source in sources {
            validate_local_source(&source)?;
            validate_child_name(&source.display_name)?;
            if !seen_names.insert(source.display_name.clone()) {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "Selected files contain duplicate names in the same upload batch.",
                ));
            }
            let base = join_remote(remote_directory, &source.display_name)?;
            let existing = client.identity(&base).await?;
            let has_conflict = existing.is_some();
            let (destination, action, planned_action) = match (existing, policy) {
                (None, _) if taken_remote.contains(&base) => {
                    return Err(AppError::new(
                        ErrorCode::Conflict,
                        "Selected files collide with a planned upload destination.",
                    ));
                }
                (None, _) if supports(&client.info(), "hardlink@openssh.com", "1") => (
                    base,
                    DestinationAction::CreateNew,
                    PlannedDestinationAction::CreateNew,
                ),
                (None, _) => {
                    return Err(policy_error(
                        "Safe new-file finalization requires hardlink@openssh.com v1.",
                    ));
                }
                (Some(_), ConflictPolicy::Skip) => (
                    base,
                    DestinationAction::Skip,
                    PlannedDestinationAction::Skip,
                ),
                (Some(identity), ConflictPolicy::Replace)
                    if identity.kind == RemoteEntryKind::File
                        && supports(&client.info(), "posix-rename@openssh.com", "1") =>
                {
                    (
                        base,
                        DestinationAction::ReplaceExisting(identity),
                        PlannedDestinationAction::ReplaceExisting,
                    )
                }
                (Some(_), ConflictPolicy::Replace) => {
                    return Err(policy_error(
                        "Replace is limited to an existing regular file.",
                    ));
                }
                (Some(_), ConflictPolicy::KeepBoth) => {
                    if !supports(&client.info(), "hardlink@openssh.com", "1") {
                        return Err(policy_error(
                            "Safe Keep both finalization requires hardlink@openssh.com v1.",
                        ));
                    }
                    let candidate = keep_both_remote_avoiding(
                        client.as_ref(),
                        remote_directory,
                        &source.display_name,
                        &taken_remote,
                    )
                    .await?;
                    (
                        candidate,
                        DestinationAction::CreateNew,
                        PlannedDestinationAction::KeepBoth,
                    )
                }
            };
            taken_remote.insert(destination.clone());
            items.push(FilePlanItem {
                source_display: display_name(&source.display_name),
                destination_display: display_name(&destination),
                size_bytes: Some(source.size.to_string()),
                action: Some(planned_action),
                has_conflict: Some(has_conflict),
            });
            planned.push(PlannedUpload {
                source,
                destination,
                action,
            });
        }
        self.insert(
            client.info(),
            FileOperationKind::Upload,
            OperationRisk::Moderate,
            Some(policy),
            items,
            PlanPayload::Upload {
                client,
                policy,
                items: planned,
            },
        )
    }

    pub async fn plan_download(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        remote_paths: Vec<String>,
        local_directory: LocalDirectory,
        policy: ConflictPolicy,
    ) -> Result<FileOperationPlan, AppError> {
        if remote_paths.is_empty() {
            return Err(policy_error("Select at least one regular file."));
        }
        let mut planned = Vec::with_capacity(remote_paths.len());
        let mut items = Vec::with_capacity(remote_paths.len());
        let mut seen_names_lower: HashSet<String> = HashSet::new();
        let mut taken_lower: HashSet<String> = HashSet::new();
        for path in remote_paths {
            let entry = client.stat(&path).await?;
            if entry.kind != RemoteEntryKind::File {
                return Err(policy_error("Only regular files can be downloaded."));
            }
            validate_windows_file_name(&entry.name)?;
            let entry_name_lower = entry.name.to_lowercase();
            if !seen_names_lower.insert(entry_name_lower.clone()) {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "Selected files collide case-insensitively on Windows.",
                ));
            }
            validate_local_directory_handle(&local_directory)?;
            let mut destination = local_directory.path.join(&entry.name);
            let existing = local_identity(&destination)?;
            let has_conflict = existing.is_some();
            let (action, planned_action) = match (existing, policy) {
                (None, _) if taken_lower.contains(&entry_name_lower) => {
                    return Err(AppError::new(
                        ErrorCode::Conflict,
                        "Selected files collide with a planned local destination.",
                    ));
                }
                (None, _) => (
                    DestinationAction::CreateNew,
                    PlannedDestinationAction::CreateNew,
                ),
                (Some(_), ConflictPolicy::Skip) => {
                    (DestinationAction::Skip, PlannedDestinationAction::Skip)
                }
                (Some(value), ConflictPolicy::Replace) => (
                    DestinationAction::ReplaceExisting(value),
                    PlannedDestinationAction::ReplaceExisting,
                ),
                (Some(_), ConflictPolicy::KeepBoth) => {
                    destination =
                        keep_both_local_avoiding(&local_directory.path, &entry.name, &taken_lower)?;
                    (
                        DestinationAction::CreateNew,
                        PlannedDestinationAction::KeepBoth,
                    )
                }
            };
            let identity = client.identity(&path).await?.ok_or_else(|| {
                AppError::new(ErrorCode::NotFound, "The remote source no longer exists.")
            })?;
            let final_name = destination
                .file_name()
                .and_then(|value| value.to_str())
                .ok_or_else(|| policy_error("The local filename is unavailable."))?
                .to_owned();
            validate_windows_file_name(&final_name)?;
            taken_lower.insert(final_name.to_lowercase());
            items.push(FilePlanItem {
                source_display: entry.display_name,
                destination_display: display_name(&destination.to_string_lossy()),
                size_bytes: entry.size_bytes,
                action: Some(planned_action),
                has_conflict: Some(has_conflict),
            });
            planned.push(PlannedDownload {
                source: RemoteSource {
                    path,
                    name: entry.name,
                    size: identity.size,
                    identity,
                },
                destination: local_directory.clone(),
                file_name: final_name,
                action,
            });
        }
        self.insert(
            client.info(),
            FileOperationKind::Download,
            OperationRisk::Moderate,
            Some(policy),
            items,
            PlanPayload::Download {
                client,
                policy,
                items: planned,
            },
        )
    }

    pub fn plan_mutation(
        &self,
        client: std::sync::Arc<dyn SftpClient>,
        spec: MutationSpec,
    ) -> Result<FileOperationPlan, AppError> {
        let (kind, risk, item) = match &spec {
            MutationSpec::CreateDirectory { path } => {
                validate_remote_path(path)?;
                (
                    FileOperationKind::CreateDirectory,
                    OperationRisk::Low,
                    FilePlanItem {
                        source_display: "New directory".into(),
                        destination_display: display_name(path),
                        size_bytes: None,
                        action: None,
                        has_conflict: None,
                    },
                )
            }
            MutationSpec::CreateFile { path } => {
                validate_remote_path(path)?;
                (
                    FileOperationKind::CreateFile,
                    OperationRisk::Low,
                    FilePlanItem {
                        source_display: "New file".into(),
                        destination_display: display_name(path),
                        size_bytes: Some("0".into()),
                        action: Some(PlannedDestinationAction::CreateNew),
                        has_conflict: Some(false),
                    },
                )
            }
            MutationSpec::Rename {
                source,
                destination,
                ..
            } => {
                validate_remote_path(source)?;
                validate_remote_path(destination)?;
                (
                    FileOperationKind::Rename,
                    OperationRisk::Moderate,
                    FilePlanItem {
                        source_display: display_name(source),
                        destination_display: display_name(destination),
                        size_bytes: None,
                        action: None,
                        has_conflict: None,
                    },
                )
            }
            MutationSpec::Delete { path, .. } => {
                validate_remote_path(path)?;
                (
                    FileOperationKind::Delete,
                    OperationRisk::Destructive,
                    FilePlanItem {
                        source_display: display_name(path),
                        destination_display: "Permanent deletion".into(),
                        size_bytes: None,
                        action: None,
                        has_conflict: None,
                    },
                )
            }
            MutationSpec::SetPermissions {
                path,
                expected_mode,
                target_mode,
                ..
            } => {
                validate_remote_path(path)?;
                if *target_mode > 0o0777 {
                    return Err(AppError::new(
                        ErrorCode::Validation,
                        "Permissions must be a standard POSIX mode between 0000 and 0777.",
                    ));
                }
                if (*expected_mode & 0o7000) != 0 {
                    return Err(AppError::new(
                        ErrorCode::FilePolicy,
                        "Entries with setuid, setgid, or sticky bits cannot be edited here.",
                    ));
                }
                (
                    FileOperationKind::SetPermissions,
                    OperationRisk::Moderate,
                    FilePlanItem {
                        source_display: display_name(path),
                        destination_display: format!(
                            "{:04o} -> {:04o}",
                            expected_mode, target_mode
                        ),
                        size_bytes: None,
                        action: None,
                        has_conflict: None,
                    },
                )
            }
        };
        self.insert(
            client.info(),
            kind,
            risk,
            None,
            vec![item],
            PlanPayload::Mutation { client, spec },
        )
    }

    pub fn consume(
        &self,
        id: FilePlanId,
        host: HostId,
        host_session: HostSessionId,
        sftp: SftpSessionId,
    ) -> Result<InternalPlan, AppError> {
        let mut documents = self
            .documents
            .lock()
            .map_err(|_| policy_error("The editor authority store is unavailable."))?;
        let mut plans = self
            .plans
            .lock()
            .map_err(|_| policy_error("The file plan store is unavailable."))?;
        let expired = plans
            .get(&id)
            .is_some_and(|stored| Instant::now() > stored.expires);
        if expired {
            let editor_document = plans.get(&id).and_then(|stored| stored.editor_document);
            plans.remove(&id);
            if let Some(document_id) = editor_document {
                release_editor_reservation(
                    &mut documents,
                    Some(&Arc::downgrade(&self.expired_documents)),
                    document_id,
                    EditorDocumentUse::Pending(id),
                );
            }
            return Err(policy_error("The file-operation plan expired."));
        }
        let stored = plans.get_mut(&id).ok_or_else(|| {
            policy_error("The file-operation plan is missing or was already used.")
        })?;
        if stored.plan.as_ref().is_none_or(|plan| {
            plan.view.host_id != host
                || plan.view.host_session_id != host_session
                || plan.view.sftp_session_id != sftp
        }) {
            return Err(policy_error(
                "The file-operation plan does not belong to this host session.",
            ));
        }
        if let Some(document_id) = stored.editor_document {
            let authorized = documents.get(&document_id).is_some_and(|document| {
                document.expires > Instant::now()
                    && document.use_state == EditorDocumentUse::Pending(id)
                    && (document.host, document.host_session, document.sftp)
                        == (host, host_session, sftp)
            });
            if !authorized {
                plans.remove(&id);
                return Err(policy_error("The editor document was retired or expired."));
            }
            documents.remove(&document_id); // Execution permanently consumes this document authority.
        }
        let plan = stored
            .plan
            .take()
            .ok_or_else(|| policy_error("The file-operation plan was already used."))?;
        Ok(plan)
    }

    fn insert(
        &self,
        info: ubgops_model::SftpSessionInfo,
        kind: FileOperationKind,
        risk: OperationRisk,
        conflict_policy: Option<ConflictPolicy>,
        items: Vec<FilePlanItem>,
        payload: PlanPayload,
    ) -> Result<FileOperationPlan, AppError> {
        self.insert_with_summary(info, kind, risk, conflict_policy, items, None, payload)
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_with_summary(
        &self,
        info: ubgops_model::SftpSessionInfo,
        kind: FileOperationKind,
        risk: OperationRisk,
        conflict_policy: Option<ConflictPolicy>,
        items: Vec<FilePlanItem>,
        tree_summary: Option<TreePlanSummary>,
        payload: PlanPayload,
    ) -> Result<FileOperationPlan, AppError> {
        self.insert_with_id(PlanInsert {
            id: FilePlanId::new(),
            info,
            kind,
            risk,
            conflict_policy,
            items,
            tree_summary,
            payload,
            editor_document: None,
        })
    }

    fn insert_with_id(&self, request: PlanInsert) -> Result<FileOperationPlan, AppError> {
        let PlanInsert {
            id,
            info,
            kind,
            risk,
            conflict_policy,
            items,
            tree_summary,
            payload,
            editor_document,
        } = request;
        let expires = Instant::now() + self.lifetime;
        let view = FileOperationPlan {
            id,
            host_id: info.host_id,
            host_session_id: info.host_session_id,
            sftp_session_id: info.id,
            kind,
            risk,
            conflict_policy,
            items,
            tree_summary,
            expires_at: (chrono::Utc::now()
                + chrono::Duration::from_std(self.lifetime)
                    .map_err(|_| policy_error("The file plan lifetime is invalid."))?)
            .to_rfc3339(),
        };
        let mut plans = self
            .plans
            .lock()
            .map_err(|_| policy_error("The file plan store is unavailable."))?;
        plans.retain(|_, value| value.expires > Instant::now() && value.plan.is_some());
        if plans.len() >= PLAN_CAP {
            return Err(policy_error(
                "Too many file-operation plans are awaiting approval.",
            ));
        }
        plans.insert(
            id,
            StoredPlan {
                plan: Some(InternalPlan {
                    view: view.clone(),
                    payload,
                }),
                expires,
                editor_document,
            },
        );
        schedule_plan_expiry(
            Arc::downgrade(&self.plans),
            Arc::downgrade(&self.documents),
            Arc::downgrade(&self.expired_documents),
            id,
            expires,
            editor_document,
        );
        Ok(view)
    }
}

fn schedule_plan_expiry(
    plans: Weak<Mutex<HashMap<FilePlanId, StoredPlan>>>,
    documents: Weak<Mutex<HashMap<EditorDocumentId, EditorDocumentAuthority>>>,
    expired_documents: Weak<Mutex<VecDeque<ExpiredDocumentTombstone>>>,
    id: FilePlanId,
    expires: Instant,
    editor_document: Option<EditorDocumentId>,
) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    runtime.spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(expires)).await;
        let Some(documents) = documents.upgrade() else {
            return;
        };
        let Ok(mut documents) = documents.lock() else {
            return;
        };
        let Some(plans) = plans.upgrade() else {
            return;
        };
        if let Ok(mut plans) = plans.lock()
            && plans
                .get(&id)
                .is_some_and(|stored| stored.expires == expires)
        {
            plans.remove(&id);
        }
        if let Some(document_id) = editor_document {
            release_editor_reservation(
                &mut documents,
                Some(&expired_documents),
                document_id,
                EditorDocumentUse::Pending(id),
            );
        }
    });
}

fn schedule_document_expiry(
    documents: Weak<Mutex<HashMap<EditorDocumentId, EditorDocumentAuthority>>>,
    plans: Weak<Mutex<HashMap<FilePlanId, StoredPlan>>>,
    expired_documents: Weak<Mutex<VecDeque<ExpiredDocumentTombstone>>>,
    id: EditorDocumentId,
    expires: Instant,
) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    runtime.spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(expires)).await;
        let Some(documents) = documents.upgrade() else {
            return;
        };
        let removed_info = {
            let Ok(mut documents) = documents.lock() else {
                return;
            };
            if documents
                .get(&id)
                .is_some_and(|value| value.expires == expires)
            {
                documents.remove(&id).map(|removed| {
                    let pending = match removed.use_state {
                        EditorDocumentUse::Pending(plan_id) => Some(plan_id),
                        _ => None,
                    };
                    let tombstone = ExpiredDocumentTombstone {
                        id,
                        host: removed.host,
                        host_session: removed.host_session,
                        sftp: removed.sftp,
                    };
                    (pending, tombstone)
                })
            } else {
                None
            }
        };
        if let Some((pending, tombstone)) = removed_info {
            if let Some(plan_id) = pending
                && let Some(plans) = plans.upgrade()
                && let Ok(mut plans) = plans.lock()
                && plans
                    .get(&plan_id)
                    .is_some_and(|stored| stored.editor_document == Some(id))
            {
                plans.remove(&plan_id);
            }
            record_tombstone_weak(&expired_documents, tombstone);
        }
    });
}

fn supports(info: &ubgops_model::SftpSessionInfo, name: &str, version: &str) -> bool {
    info.extensions
        .iter()
        .any(|extension| extension.name == name && extension.version == version)
}

fn normalize_remote_dir(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".into()
    } else {
        trimmed.into()
    }
}

struct ScannedLocalUpload {
    root_display: String,
    remote_root: String,
    directories: Vec<String>,
    files: Vec<ScannedLocalFile>,
    total_bytes: u64,
}

struct ScannedLocalFile {
    source: LocalUploadTreeSource,
    relative_display: String,
    remote_path: String,
    size: u64,
}

fn walk_local_upload_roots(
    roots: Vec<LocalUploadRoot>,
    remote_directory: &str,
    bounds: TreeBounds,
    cancel: &CancellationToken,
) -> Result<ScannedLocalUpload, AppError> {
    let mut top_names: HashSet<String> = HashSet::new();
    let mut top_display_names: Vec<String> = Vec::new();
    let mut directories: Vec<String> = Vec::new();
    let mut files: Vec<ScannedLocalFile> = Vec::new();
    let mut entry_count: usize = 0;
    let mut file_count: usize = 0;
    let mut total_bytes: u64 = 0;
    let single_root = roots.len() == 1;
    let mut single_remote_root: Option<String> = None;

    for root in roots {
        if cancel.is_cancelled() {
            return Err(AppError::new(
                ErrorCode::Cancelled,
                "The local folder scan was cancelled.",
            ));
        }
        match root {
            LocalUploadRoot::File(item) => {
                validate_local_source(&item)?;
                validate_child_name(&item.display_name)?;
                if !top_names.insert(item.display_name.clone()) {
                    return Err(AppError::new(
                        ErrorCode::Conflict,
                        "Duplicate top-level item name in selection.",
                    ));
                }
                let remote_path = join_remote(remote_directory, &item.display_name)?;
                if single_root {
                    single_remote_root = Some(remote_path.clone());
                }
                top_display_names.push(display_name(&item.display_name));
                entry_count = entry_count.saturating_add(1);
                if entry_count > bounds.max_entries {
                    return Err(policy_error(
                        "The folder exceeds the 2,000-entry safety limit.",
                    ));
                }
                file_count = file_count.saturating_add(1);
                if file_count > bounds.max_files {
                    return Err(policy_error(
                        "The folder exceeds the 1,000-file safety limit.",
                    ));
                }
                total_bytes = total_bytes
                    .checked_add(item.size)
                    .ok_or_else(|| policy_error("The folder total size overflowed."))?;
                if total_bytes > bounds.max_total_bytes {
                    return Err(policy_error(
                        "The folder exceeds the 2 GiB total transfer limit.",
                    ));
                }
                let rel_display = display_name(&item.display_name);
                let size = item.size;
                files.push(ScannedLocalFile {
                    source: LocalUploadTreeSource::SingleFile(item),
                    relative_display: rel_display,
                    remote_path,
                    size,
                });
            }
            LocalUploadRoot::Directory { name, directory } => {
                validate_local_directory_handle(&directory)?;
                validate_child_name(&name)?;
                if !top_names.insert(name.clone()) {
                    return Err(AppError::new(
                        ErrorCode::Conflict,
                        "Duplicate top-level folder name in selection.",
                    ));
                }
                let remote_root_dir = join_remote(remote_directory, &name)?;
                if single_root {
                    single_remote_root = Some(remote_root_dir.clone());
                }
                top_display_names.push(display_name(&name));
                entry_count = entry_count.saturating_add(1);
                if entry_count > bounds.max_entries {
                    return Err(policy_error(
                        "The folder exceeds the 2,000-entry safety limit.",
                    ));
                }
                directories.push(remote_root_dir.clone());
                let mut stack: Vec<(PathBuf, Vec<String>, String, usize)> =
                    vec![(directory.path.clone(), Vec::new(), remote_root_dir, 0)];
                while let Some((cur_local, rel_segs, cur_remote, depth)) = stack.pop() {
                    if cancel.is_cancelled() {
                        return Err(AppError::new(
                            ErrorCode::Cancelled,
                            "The local folder scan was cancelled.",
                        ));
                    }
                    let dir_iter = std::fs::read_dir(&cur_local).map_err(|_| {
                        local_access_error("A selected local directory could not be read.")
                    })?;
                    let mut children = Vec::new();
                    for item in dir_iter {
                        let entry = item.map_err(|_| {
                            local_access_error(
                                "A selected local directory entry could not be read.",
                            )
                        })?;
                        children.push(entry);
                    }
                    children.sort_by_key(|entry| entry.file_name());
                    for entry in children {
                        if cancel.is_cancelled() {
                            return Err(AppError::new(
                                ErrorCode::Cancelled,
                                "The local folder scan was cancelled.",
                            ));
                        }
                        let entry_path = entry.path();
                        let meta = std::fs::symlink_metadata(&entry_path).map_err(|_| {
                            local_access_error("A local entry metadata could not be inspected.")
                        })?;
                        if meta.file_type().is_symlink() || is_reparse(&meta) {
                            return Err(policy_error(
                                "Symbolic links and reparse points cannot be uploaded recursively.",
                            ));
                        }
                        let child_name = entry
                            .file_name()
                            .into_string()
                            .map_err(|_| policy_error("A local entry name is not valid UTF-8."))?;
                        validate_child_name(&child_name)?;
                        let child_remote = join_remote(&cur_remote, &child_name)?;
                        if meta.file_type().is_dir() {
                            if depth + 1 > bounds.max_depth {
                                return Err(policy_error(
                                    "The folder exceeds the maximum depth of 16 subdirectories.",
                                ));
                            }
                            entry_count = entry_count.saturating_add(1);
                            if entry_count > bounds.max_entries {
                                return Err(policy_error(
                                    "The folder exceeds the 2,000-entry safety limit.",
                                ));
                            }
                            let mut next_segs = rel_segs.clone();
                            next_segs.push(child_name);
                            directories.push(child_remote.clone());
                            stack.push((entry_path, next_segs, child_remote, depth + 1));
                        } else if meta.file_type().is_file() {
                            entry_count = entry_count.saturating_add(1);
                            if entry_count > bounds.max_entries {
                                return Err(policy_error(
                                    "The folder exceeds the 2,000-entry safety limit.",
                                ));
                            }
                            file_count = file_count.saturating_add(1);
                            if file_count > bounds.max_files {
                                return Err(policy_error(
                                    "The folder exceeds the 1,000-file safety limit.",
                                ));
                            }
                            let size = meta.len();
                            total_bytes = total_bytes
                                .checked_add(size)
                                .ok_or_else(|| policy_error("The folder total size overflowed."))?;
                            if total_bytes > bounds.max_total_bytes {
                                return Err(policy_error(
                                    "The folder exceeds the 2 GiB total transfer limit.",
                                ));
                            }
                            let handle = open_file_identity_handle(&entry_path)?;
                            let handle_meta = handle.metadata().map_err(|_| {
                                local_access_error("A local file identity could not be read.")
                            })?;
                            if !handle_meta.file_type().is_file() || is_reparse(&handle_meta) {
                                return Err(policy_error(
                                    "A selected local file is not a regular non-reparse file.",
                                ));
                            }
                            let expected_identity = handle_identity(&handle, &handle_meta)?;
                            let expected_size = expected_identity.size;
                            drop(handle);
                            let mut next_segs = rel_segs.clone();
                            next_segs.push(child_name);
                            let rel_display = display_name(&next_segs.join("/"));
                            files.push(ScannedLocalFile {
                                source: LocalUploadTreeSource::UnderDirectory {
                                    root_dir: directory.clone(),
                                    relative_segments: next_segs,
                                    expected_identity,
                                    expected_size,
                                },
                                relative_display: rel_display,
                                remote_path: child_remote,
                                size: expected_size,
                            });
                        } else {
                            return Err(policy_error(
                                "Special or non-regular local files cannot be uploaded recursively.",
                            ));
                        }
                    }
                }
            }
        }
    }

    let root_display = if top_display_names.len() == 1 {
        top_display_names[0].clone()
    } else {
        format!("{} items", top_display_names.len())
    };
    let remote_root = single_remote_root.unwrap_or_else(|| remote_directory.to_owned());
    Ok(ScannedLocalUpload {
        root_display,
        remote_root,
        directories,
        files,
        total_bytes,
    })
}

async fn remote_entry_identity(
    client: &dyn SftpClient,
    entry: &ubgops_model::RemoteEntry,
) -> Result<EntryIdentity, AppError> {
    let size = entry
        .size_bytes
        .as_deref()
        .and_then(|value| value.parse::<u64>().ok());
    let modified = entry
        .modified_at
        .as_deref()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .and_then(|dt| u32::try_from(dt.timestamp()).ok());
    if size.is_some() && modified.is_some() {
        return Ok(EntryIdentity {
            kind: entry.kind,
            size,
            modified,
        });
    }
    client
        .identity(&entry.path)
        .await?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "The remote file no longer exists."))
}

#[allow(clippy::type_complexity)]
fn check_local_download_conflicts(
    local_root: &LocalDirectory,
    directories: &[Vec<String>],
    raw_files: Vec<(RemoteSource, Vec<String>, String, String, u64)>,
    policy: ConflictPolicy,
) -> Result<
    (
        Vec<PlannedTreeDownloadFile>,
        u32,
        u32,
        u64,
        u32,
        Vec<FilePlanItem>,
    ),
    AppError,
> {
    validate_local_directory_handle(local_root)?;
    let lower_segs =
        |segs: &[String]| -> Vec<String> { segs.iter().map(|s| s.to_lowercase()).collect() };
    let mut existing_local_dirs: HashSet<Vec<String>> = HashSet::new();
    for dir_segs in directories {
        let dir_key = lower_segs(dir_segs);
        let parent_exists =
            dir_segs.len() == 1 || existing_local_dirs.contains(&dir_key[..dir_key.len() - 1]);
        if !parent_exists {
            continue;
        }
        let target = join_local_segments(&local_root.path, dir_segs);
        match std::fs::symlink_metadata(&target) {
            Ok(meta) => {
                if is_reparse(&meta) || meta.file_type().is_symlink() {
                    return Err(policy_error(
                        "A local destination directory is a symlink or reparse point.",
                    ));
                }
                if !meta.file_type().is_dir() {
                    return Err(AppError::new(
                        ErrorCode::Conflict,
                        "A local file already exists where a directory is planned.",
                    ));
                }
                existing_local_dirs.insert(dir_key);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err(local_access_error(
                    "A local destination directory could not be inspected.",
                ));
            }
        }
    }

    let mut planned_local_names: HashMap<Vec<String>, HashSet<String>> = HashMap::new();
    let mut files = Vec::with_capacity(raw_files.len());
    let mut conflict_count: u32 = 0;
    let mut skipped_count: u32 = 0;
    let mut transfer_bytes: u64 = 0;
    let mut transfer_files: u32 = 0;
    let mut preview_conflicts: Vec<FilePlanItem> = Vec::new();

    for (remote, rel_dir_segs, file_name, rel_display, size) in raw_files {
        let dir_key = lower_segs(&rel_dir_segs);
        let parent_exists = rel_dir_segs.is_empty() || existing_local_dirs.contains(&dir_key);
        let local_parent = join_local_segments(&local_root.path, &rel_dir_segs);
        let local_target = local_parent.join(&file_name);
        let existing = if parent_exists {
            match std::fs::symlink_metadata(&local_target) {
                Ok(meta) => {
                    if is_reparse(&meta) || meta.file_type().is_symlink() {
                        return Err(policy_error(
                            "A local destination is a symlink or reparse point.",
                        ));
                    }
                    if meta.file_type().is_dir() {
                        return Err(AppError::new(
                            ErrorCode::Conflict,
                            "A local directory already exists at a planned file destination.",
                        ));
                    }
                    local_identity(&local_target)?
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => {
                    return Err(local_access_error(
                        "A local destination could not be inspected.",
                    ));
                }
            }
        } else {
            None
        };
        let used_lower = planned_local_names.entry(dir_key).or_default();
        let (final_name, action, planned_action, has_conflict) = match (existing, policy) {
            (None, _) if used_lower.contains(&file_name.to_lowercase()) => {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "A planned Keep both name collides with another file in the folder download.",
                ));
            }
            (None, _) => (
                file_name,
                DestinationAction::CreateNew,
                PlannedDestinationAction::CreateNew,
                false,
            ),
            (Some(_), ConflictPolicy::Skip) => (
                file_name,
                DestinationAction::Skip,
                PlannedDestinationAction::Skip,
                true,
            ),
            (Some(_), ConflictPolicy::KeepBoth) => {
                let candidate = keep_both_local_avoiding(&local_parent, &file_name, used_lower)?;
                let name = candidate
                    .file_name()
                    .and_then(|v| v.to_str())
                    .ok_or_else(|| policy_error("The Keep both file name is invalid."))?
                    .to_owned();
                (
                    name,
                    DestinationAction::CreateNew,
                    PlannedDestinationAction::KeepBoth,
                    true,
                )
            }
            (Some(expected), ConflictPolicy::Replace) => (
                file_name,
                DestinationAction::ReplaceExisting(expected),
                PlannedDestinationAction::ReplaceExisting,
                true,
            ),
        };
        used_lower.insert(final_name.to_lowercase());
        if has_conflict {
            conflict_count = conflict_count.saturating_add(1);
            if matches!(action, DestinationAction::Skip) {
                skipped_count = skipped_count.saturating_add(1);
            }
            if preview_conflicts.len() < MAX_TREE_PLAN_PREVIEW_ITEMS {
                preview_conflicts.push(FilePlanItem {
                    source_display: rel_display.clone(),
                    destination_display: display_name(
                        &local_parent.join(&final_name).to_string_lossy(),
                    ),
                    size_bytes: Some(size.to_string()),
                    action: Some(planned_action),
                    has_conflict: Some(true),
                });
            }
        }
        if !matches!(action, DestinationAction::Skip) {
            transfer_bytes = transfer_bytes
                .checked_add(size)
                .ok_or_else(|| policy_error("The folder transfer byte total overflowed."))?;
            transfer_files = transfer_files.saturating_add(1);
        }
        files.push(PlannedTreeDownloadFile {
            remote,
            relative_dir_segments: rel_dir_segs,
            file_name: final_name,
            relative_display: rel_display,
            action,
            size,
        });
    }
    Ok((
        files,
        conflict_count,
        skipped_count,
        transfer_bytes,
        transfer_files,
        preview_conflicts,
    ))
}

fn join_local_segments(base: &Path, segments: &[String]) -> PathBuf {
    let mut path = base.to_path_buf();
    for segment in segments {
        path.push(segment);
    }
    path
}

pub(crate) fn ensure_non_reparse_local_path(
    root: &LocalDirectory,
    relative_segments: &[String],
) -> Result<PathBuf, AppError> {
    validate_local_directory_handle(root)?;
    let mut current = root.path.clone();
    for segment in relative_segments {
        validate_child_name(segment)?;
        current.push(segment);
        let meta = std::fs::symlink_metadata(&current)
            .map_err(|_| local_access_error("A local directory segment is unavailable."))?;
        if meta.file_type().is_symlink() || is_reparse(&meta) {
            return Err(policy_error(
                "A local path segment is a symlink or reparse point.",
            ));
        }
    }
    Ok(current)
}

pub(crate) fn is_reparse_pub(metadata: &std::fs::Metadata) -> bool {
    is_reparse(metadata)
}

async fn keep_both_remote_avoiding(
    client: &dyn SftpClient,
    directory: &str,
    name: &str,
    taken: &HashSet<String>,
) -> Result<String, AppError> {
    let (stem, extension) = split_name(name);
    for number in 1..=1_000 {
        let candidate = join_remote(directory, &format!("{stem} ({number}){extension}"))?;
        if !taken.contains(&candidate) && client.identity(&candidate).await?.is_none() {
            return Ok(candidate);
        }
    }
    Err(policy_error("No available Keep both name was found."))
}

fn keep_both_local_avoiding(
    directory: &Path,
    name: &str,
    taken_lower: &HashSet<String>,
) -> Result<PathBuf, AppError> {
    let (stem, extension) = split_name(name);
    for number in 1..=1_000 {
        let cand_name = format!("{stem} ({number}){extension}");
        validate_windows_file_name(&cand_name)?;
        let candidate = directory.join(&cand_name);
        if !taken_lower.contains(&cand_name.to_lowercase())
            && matches!(
                std::fs::symlink_metadata(&candidate),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            )
        {
            return Ok(candidate);
        }
    }
    Err(policy_error("No available Keep both name was found."))
}

#[cfg(test)]
fn keep_both_local(directory: &std::path::Path, name: &str) -> Result<PathBuf, AppError> {
    let taken = HashSet::new();
    keep_both_local_avoiding(directory, name, &taken)
}

pub fn validate_local_path_syntax(path: &std::path::Path) -> Result<(), AppError> {
    use std::path::Component;
    if !path.is_absolute() {
        return Err(policy_error("The local path must be absolute."));
    }
    for component in path.components() {
        match component {
            Component::ParentDir | Component::CurDir => {
                return Err(policy_error(
                    "The local path must not contain '.' or '..' segments.",
                ));
            }
            Component::Prefix(prefix) => {
                #[cfg(windows)]
                {
                    use std::path::Prefix;
                    match prefix.kind() {
                        Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {}
                        Prefix::UNC(..)
                        | Prefix::VerbatimUNC(..)
                        | Prefix::DeviceNS(_)
                        | Prefix::Verbatim(_) => {
                            return Err(policy_error(
                                "Network UNC, device namespace, and non-disk verbatim paths are not allowed.",
                            ));
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = prefix;
                }
            }
            Component::RootDir => {}
            Component::Normal(segment) => {
                if segment.as_encoded_bytes().contains(&0) {
                    return Err(policy_error("The local path contains a NUL byte."));
                }
                #[cfg(windows)]
                {
                    let Some(text) = segment.to_str() else {
                        return Err(policy_error(
                            "The local path contains invalid UTF-16 characters.",
                        ));
                    };
                    if text.contains(':') {
                        return Err(policy_error(
                            "Windows alternate data streams are not allowed in local paths.",
                        ));
                    }
                    if crate::path::is_reserved_windows_device_name(text) {
                        return Err(policy_error(
                            "Windows reserved device names are not allowed in local paths.",
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn split_name(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(index) if index > 0 => (&name[..index], &name[index..]),
        _ => (name, ""),
    }
}

pub fn local_identity(path: &std::path::Path) -> Result<Option<LocalIdentity>, AppError> {
    validate_local_path_syntax(path)?;
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_file() || is_reparse(&metadata) {
                return Err(policy_error(
                    "The local destination is not a regular non-reparse file.",
                ));
            }
            let handle = open_file_identity_handle(path)?;
            let handle_metadata = handle.metadata().map_err(|_| {
                local_access_error("The local destination identity could not be read.")
            })?;
            if !handle_metadata.file_type().is_file() || is_reparse(&handle_metadata) {
                return Err(policy_error(
                    "The local destination is not a regular non-reparse file.",
                ));
            }
            Ok(Some(handle_identity(&handle, &handle_metadata)?))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(AppError::new(
            ErrorCode::LocalAccess,
            "The local destination metadata could not be read.",
        )),
    }
}

pub fn validate_local_directory(path: &std::path::Path) -> Result<(), AppError> {
    validate_local_path_syntax(path)?;
    for component in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if component.as_os_str().is_empty() {
            continue;
        }
        let metadata = std::fs::symlink_metadata(component).map_err(|_| {
            AppError::new(
                ErrorCode::LocalAccess,
                "The selected local directory ancestry is unavailable.",
            )
        })?;
        if is_reparse(&metadata) {
            return Err(policy_error(
                "The selected local directory ancestry contains a symlink or reparse point.",
            ));
        }
    }
    if !std::fs::symlink_metadata(path)
        .map_err(|_| local_access_error("The selected local directory is unavailable."))?
        .is_dir()
    {
        return Err(policy_error(
            "The selected local destination is not a directory.",
        ));
    }
    Ok(())
}

pub fn open_verified_local_file(
    path: &std::path::Path,
) -> Result<(File, std::fs::Metadata), AppError> {
    validate_local_path_syntax(path)?;
    if let Some(parent) = path.parent() {
        validate_local_directory(parent)?;
    }
    let path_metadata = std::fs::symlink_metadata(path)
        .map_err(|_| local_access_error("A selected local file is unavailable."))?;
    if !path_metadata.file_type().is_file() || is_reparse(&path_metadata) {
        return Err(local_access_error(
            "Uploads accept only regular non-reparse files.",
        ));
    }
    let handle = open_source_handle(path)?;
    let handle_metadata = handle
        .metadata()
        .map_err(|_| local_access_error("A selected local file identity is unavailable."))?;
    if !handle_metadata.file_type().is_file() || is_reparse(&handle_metadata) {
        return Err(local_access_error(
            "Uploads accept only regular non-reparse files.",
        ));
    }
    let identity = handle_identity(&handle, &handle_metadata)?;
    let path_handle = open_file_identity_handle(path)?;
    let path_handle_metadata = path_handle
        .metadata()
        .map_err(|_| local_access_error("A selected local file identity is unavailable."))?;
    if !path_handle_metadata.file_type().is_file()
        || is_reparse(&path_handle_metadata)
        || identity != handle_identity(&path_handle, &path_handle_metadata)?
    {
        return Err(local_access_error(
            "The selected local file changed while it was opened.",
        ));
    }
    Ok((handle, handle_metadata))
}

pub fn open_local_source(path: PathBuf, display_name: String) -> Result<LocalItem, AppError> {
    let (handle, handle_metadata) = open_verified_local_file(&path)?;
    let identity = handle_identity(&handle, &handle_metadata)?;
    Ok(LocalItem {
        path,
        display_name,
        size: identity.size,
        modified: identity.modified,
        identity,
        handle: Arc::new(handle),
    })
}

pub fn open_local_directory(path: PathBuf) -> Result<LocalDirectory, AppError> {
    validate_local_path_syntax(&path)?;
    validate_local_directory(&path)?;
    let handle = open_directory_handle(&path)?;
    let handle_metadata = handle
        .metadata()
        .map_err(|_| local_access_error("The selected directory identity is unavailable."))?;
    if !handle_metadata.file_type().is_dir() || is_reparse(&handle_metadata) {
        return Err(policy_error(
            "The selected local directory is a symlink, reparse point, or not a directory.",
        ));
    }
    let identity = handle_identity(&handle, &handle_metadata)?;
    let path_handle = open_directory_handle(&path)?;
    let path_metadata = path_handle
        .metadata()
        .map_err(|_| local_access_error("The selected directory identity is unavailable."))?;
    if !path_metadata.file_type().is_dir() || is_reparse(&path_metadata) {
        return Err(policy_error(
            "The selected local directory is a symlink, reparse point, or not a directory.",
        ));
    }
    let path_identity = handle_identity(&path_handle, &path_metadata)?;
    if identity != path_identity {
        return Err(local_access_error(
            "The selected directory changed while it was opened.",
        ));
    }
    let display_name = display_name(&path.to_string_lossy());
    Ok(LocalDirectory {
        path,
        display_name,
        identity,
        handle: Arc::new(handle),
    })
}

pub fn validate_local_source(item: &LocalItem) -> Result<(), AppError> {
    if let Some(parent) = item.path.parent() {
        validate_local_directory(parent)?;
    }
    let path_metadata = std::fs::symlink_metadata(&item.path).map_err(|_| {
        AppError::new(
            ErrorCode::LocalAccess,
            "The selected local source is unavailable.",
        )
    })?;
    let path_handle = open_file_identity_handle(&item.path)?;
    let path_handle_metadata = path_handle
        .metadata()
        .map_err(|_| local_access_error("The selected local source is unavailable."))?;
    let handle_metadata = item
        .handle
        .metadata()
        .map_err(|_| local_access_error("The selected local source handle is unavailable."))?;
    if !path_metadata.file_type().is_file()
        || is_reparse(&path_metadata)
        || !path_handle_metadata.file_type().is_file()
        || is_reparse(&path_handle_metadata)
        || handle_identity(&path_handle, &path_handle_metadata)? != item.identity
        || handle_identity(&item.handle, &handle_metadata)? != item.identity
    {
        return Err(policy_error(
            "The selected local source changed after approval.",
        ));
    }
    Ok(())
}

pub fn validate_local_directory_handle(directory: &LocalDirectory) -> Result<(), AppError> {
    validate_local_directory(&directory.path)?;
    let path_handle = open_directory_handle(&directory.path)?;
    let path_metadata = path_handle
        .metadata()
        .map_err(|_| local_access_error("The selected local directory is unavailable."))?;
    if !path_metadata.file_type().is_dir() || is_reparse(&path_metadata) {
        return Err(policy_error(
            "The selected local directory changed to a symlink, reparse point, or non-directory.",
        ));
    }
    let path_identity = handle_identity(&path_handle, &path_metadata)?;
    let selected_metadata = directory
        .handle
        .metadata()
        .map_err(|_| local_access_error("The selected directory handle is unavailable."))?;
    if !selected_metadata.file_type().is_dir() || is_reparse(&selected_metadata) {
        return Err(policy_error(
            "The selected local directory handle is no longer a regular directory.",
        ));
    }
    let selected_identity = handle_identity(&directory.handle, &selected_metadata)?;
    if !same_local_object(&path_identity, &directory.identity)
        || !same_local_object(&selected_identity, &directory.identity)
    {
        return Err(policy_error(
            "The selected local directory changed after selection.",
        ));
    }
    Ok(())
}

fn same_local_object(left: &LocalIdentity, right: &LocalIdentity) -> bool {
    left.object_id == right.object_id
}

#[cfg(windows)]
fn handle_identity(handle: &File, metadata: &std::fs::Metadata) -> Result<LocalIdentity, AppError> {
    let id = fs_id::FileID::new(handle).map_err(|_| {
        local_access_error("Strong local filesystem identity is unavailable for this object.")
    })?;
    Ok(LocalIdentity {
        size: metadata.len(),
        modified: metadata.modified().ok(),
        object_id: LocalObjectId {
            storage_id: id.storage_id(),
            file_id: id.internal_file_id(),
        },
    })
}

#[cfg(unix)]
fn handle_identity(
    _handle: &File,
    metadata: &std::fs::Metadata,
) -> Result<LocalIdentity, AppError> {
    use std::os::unix::fs::MetadataExt;

    Ok(LocalIdentity {
        size: metadata.len(),
        modified: metadata.modified().ok(),
        object_id: LocalObjectId {
            storage_id: metadata.dev(),
            file_id: u128::from(metadata.ino()),
        },
    })
}

#[cfg(unix)]
mod unix_open_flags {
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "s390x"
        )
    ))]
    pub const O_NONBLOCK: i32 = 0x800;
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "s390x"
        )
    ))]
    pub const O_DIRECTORY: i32 = 0x10000;
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "s390x"
        )
    ))]
    pub const O_NOFOLLOW: i32 = 0x20000;

    #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
    pub const O_NONBLOCK: i32 = 0x800;
    #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
    pub const O_DIRECTORY: i32 = 0x4000;
    #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
    pub const O_NOFOLLOW: i32 = 0x8000;

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    pub const O_NONBLOCK: i32 = 0x0004;
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    pub const O_NOFOLLOW: i32 = 0x0100;
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    pub const O_DIRECTORY: i32 = 0x0010_0000;

    #[cfg(target_os = "freebsd")]
    pub const O_NONBLOCK: i32 = 0x0004;
    #[cfg(target_os = "freebsd")]
    pub const O_NOFOLLOW: i32 = 0x0100;
    #[cfg(target_os = "freebsd")]
    pub const O_DIRECTORY: i32 = 0x0002_0000;
}

#[cfg(windows)]
pub(crate) fn open_directory_handle(path: &std::path::Path) -> Result<File, AppError> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x0000_0001 | 0x0000_0002)
        .custom_flags(0x0200_0000 | 0x0020_0000)
        .open(path)
        .map_err(|_| local_access_error("The selected directory could not be opened safely."))
}
#[cfg(unix)]
pub(crate) fn open_directory_handle(path: &std::path::Path) -> Result<File, AppError> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(
            unix_open_flags::O_NOFOLLOW
                | unix_open_flags::O_NONBLOCK
                | unix_open_flags::O_DIRECTORY,
        )
        .open(path)
        .map_err(|_| local_access_error("The selected directory could not be opened safely."))
}
#[cfg(all(not(windows), not(unix)))]
pub(crate) fn open_directory_handle(path: &std::path::Path) -> Result<File, AppError> {
    File::open(path)
        .map_err(|_| local_access_error("The selected directory could not be opened safely."))
}

#[cfg(windows)]
fn open_source_handle(path: &std::path::Path) -> Result<File, AppError> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x0000_0001)
        .custom_flags(0x0020_0000)
        .open(path)
        .map_err(|_| local_access_error("The selected local file could not be locked for reading."))
}

#[cfg(windows)]
fn open_file_identity_handle(path: &std::path::Path) -> Result<File, AppError> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x0000_0001)
        .custom_flags(0x0020_0000)
        .open(path)
        .map_err(|_| local_access_error("The local filesystem object could not be identified."))
}
#[cfg(unix)]
fn open_file_identity_handle(path: &std::path::Path) -> Result<File, AppError> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(unix_open_flags::O_NOFOLLOW | unix_open_flags::O_NONBLOCK)
        .open(path)
        .map_err(|_| local_access_error("The local filesystem object could not be identified."))
}
#[cfg(all(not(windows), not(unix)))]
fn open_file_identity_handle(path: &std::path::Path) -> Result<File, AppError> {
    File::open(path)
        .map_err(|_| local_access_error("The local filesystem object could not be identified."))
}
#[cfg(unix)]
fn open_source_handle(path: &std::path::Path) -> Result<File, AppError> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(unix_open_flags::O_NOFOLLOW | unix_open_flags::O_NONBLOCK)
        .open(path)
        .map_err(|_| local_access_error("The selected local file could not be opened."))
}
#[cfg(all(not(windows), not(unix)))]
fn open_source_handle(path: &std::path::Path) -> Result<File, AppError> {
    File::open(path).map_err(|_| local_access_error("The selected local file could not be opened."))
}

#[cfg(windows)]
fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

pub fn content_sha256_hex(bytes: &[u8]) -> String {
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn expired_editor_document_error() -> AppError {
    AppError::new(
        ErrorCode::EditorDocumentExpired,
        "The editor document authority expired; re-syncing against the remote file is required.",
    )
}

fn policy_error(message: &'static str) -> AppError {
    AppError::new(ErrorCode::FilePolicy, message)
}

fn local_access_error(message: &'static str) -> AppError {
    AppError::new(ErrorCode::LocalAccess, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::sync::Arc;
    use tokio::io::{AsyncRead, AsyncWrite};
    use tokio_util::sync::CancellationToken;
    use ubgops_model::{
        DirectoryListing, HostSessionId, RemoteEntry, SftpLimits, SftpSessionId, SftpSessionInfo,
    };

    struct PlanClient {
        info: SftpSessionInfo,
        editor_bytes: Mutex<Vec<u8>>,
        editor_read_gate: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
    }

    impl PlanClient {
        fn new() -> Arc<Self> {
            Self::with_extensions(Vec::new())
        }
        fn with_extensions(extensions: Vec<ubgops_model::SftpExtension>) -> Arc<Self> {
            Arc::new(Self {
                info: SftpSessionInfo {
                    id: SftpSessionId::new(),
                    host_id: HostId::new(),
                    host_session_id: HostSessionId::new(),
                    protocol_version: 3,
                    extensions,
                    limits: SftpLimits {
                        max_packet_bytes: None,
                        max_read_bytes: None,
                        max_write_bytes: None,
                        max_open_handles: None,
                        client_chunk_bytes: "65536".into(),
                        listing_entry_cap: 5_000,
                    },
                    root_path: "/home/test".into(),
                    observation_revision: 0,
                },
                editor_bytes: Mutex::new(b"data".to_vec()),
                editor_read_gate: Mutex::new(None),
            })
        }
    }

    fn unused() -> AppError {
        AppError::new(ErrorCode::SftpProtocol, "Unused mock operation.")
    }

    #[async_trait]
    impl SftpClient for PlanClient {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(&self, _: &str, _: CancellationToken) -> Result<DirectoryListing, AppError> {
            Err(unused())
        }
        async fn stat(&self, _: &str) -> Result<RemoteEntry, AppError> {
            Ok(RemoteEntry {
                name: "remote-source.bin".into(),
                display_name: "remote-source.bin".into(),
                path: "/home/test/remote-source.bin".into(),
                kind: RemoteEntryKind::File,
                size_bytes: Some("4".into()),
                modified_at: None,
                permissions: None,
                uid: None,
                gid: None,
            })
        }
        async fn identity(&self, path: &str) -> Result<Option<EntryIdentity>, AppError> {
            if path.ends_with("remote-source.bin") {
                Ok(Some(EntryIdentity {
                    kind: RemoteEntryKind::File,
                    size: Some(4),
                    modified: Some(1),
                }))
            } else {
                Ok(None)
            }
        }
        async fn editor_revision(&self, _: &str) -> Result<EditorRevision, AppError> {
            Ok(EditorRevision {
                identity: EntryIdentity {
                    kind: RemoteEntryKind::File,
                    size: Some(4),
                    modified: Some(1),
                },
                raw_mode: 0o100640,
                uid: 1000,
                gid: 1000,
            })
        }
        async fn read_editor_bytes(&self, _: &str) -> Result<Vec<u8>, AppError> {
            let gate = self.editor_read_gate.lock().unwrap().clone();
            if let Some((started, release)) = gate {
                started.notify_one();
                release.notified().await;
            }
            Ok(self.editor_bytes.lock().unwrap().clone())
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn upload_staged(
            &self,
            _: &mut (dyn AsyncRead + Unpin + Send),
            _: &str,
            _: crate::StagingOwnership,
            _: CancellationToken,
            _: crate::Progress,
        ) -> crate::StagedUploadResult {
            Err(crate::StagedUploadFailure::NotCreated(unused()))
        }
        async fn download(
            &self,
            _: &str,
            _: Option<&EntryIdentity>,
            _: u64,
            _: &mut (dyn AsyncWrite + Unpin + Send),
            _: CancellationToken,
            _: crate::Progress,
        ) -> Result<u64, AppError> {
            Err(unused())
        }
        async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn remove_owned_staging(&self, _: &str) -> Result<crate::StagingCleanup, AppError> {
            Ok(crate::StagingCleanup::Removed)
        }
        async fn close(&self) {}
    }

    #[test]
    fn keep_both_names_are_bounded_and_preserve_extension() {
        assert_eq!(split_name("archive.tar.gz"), ("archive.tar", ".gz"));
        assert_eq!(split_name("README"), ("README", ""));
    }

    #[test]
    fn plans_are_owned_one_shot_and_expire() {
        let client = PlanClient::new();
        let store = FilePlanStore::default();
        let first = store
            .plan_mutation(
                client.clone(),
                MutationSpec::CreateDirectory {
                    path: "/home/test/new".into(),
                },
            )
            .unwrap();
        assert_eq!(
            store
                .consume(
                    first.id,
                    HostId::new(),
                    first.host_session_id,
                    first.sftp_session_id
                )
                .err()
                .unwrap()
                .code,
            ErrorCode::FilePolicy
        );
        // A wrong owner cannot consume another session's authority.
        store
            .consume(
                first.id,
                first.host_id,
                first.host_session_id,
                first.sftp_session_id,
            )
            .unwrap();

        let replay = store
            .plan_mutation(
                client.clone(),
                MutationSpec::CreateDirectory {
                    path: "/home/test/once".into(),
                },
            )
            .unwrap();
        store
            .consume(
                replay.id,
                replay.host_id,
                replay.host_session_id,
                replay.sftp_session_id,
            )
            .unwrap();
        assert_eq!(
            store
                .consume(
                    replay.id,
                    replay.host_id,
                    replay.host_session_id,
                    replay.sftp_session_id
                )
                .err()
                .unwrap()
                .code,
            ErrorCode::FilePolicy
        );

        let expired = store
            .plan_mutation(
                client,
                MutationSpec::CreateDirectory {
                    path: "/home/test/expired".into(),
                },
            )
            .unwrap();
        store
            .plans
            .lock()
            .unwrap()
            .get_mut(&expired.id)
            .unwrap()
            .expires = Instant::now() - Duration::from_millis(1);
        assert_eq!(
            store
                .consume(
                    expired.id,
                    expired.host_id,
                    expired.host_session_id,
                    expired.sftp_session_id
                )
                .err()
                .unwrap()
                .code,
            ErrorCode::FilePolicy
        );
    }

    #[tokio::test]
    async fn editor_plan_binds_session_revision_bytes_and_single_use() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = FilePlanStore::default();
        let revision = client.editor_revision("/home/test/a.txt").await.unwrap();
        let document = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                revision.clone(),
                b"data",
                TextNewline::CrLf,
                true,
            )
            .unwrap();
        let unrelated = PlanClient::with_extensions(client.info.extensions.clone());
        assert!(
            store
                .plan_editor_save(unrelated, document, "wrong session".into())
                .await
                .is_err()
        );
        let plan = store
            .plan_editor_save(client.clone(), document, "new\ntext".into())
            .await
            .unwrap();
        assert_eq!(plan.kind, FileOperationKind::EditText);
        assert!(
            store
                .consume(
                    plan.id,
                    HostId::new(),
                    plan.host_session_id,
                    plan.sftp_session_id
                )
                .is_err()
        );
        let consumed = store
            .consume(
                plan.id,
                plan.host_id,
                plan.host_session_id,
                plan.sftp_session_id,
            )
            .unwrap();
        match consumed.payload {
            PlanPayload::EditorSave {
                path,
                expected,
                bytes,
                ..
            } => {
                assert_eq!(path, "/home/test/a.txt");
                assert_eq!(expected, revision);
                assert_eq!(bytes, b"\xef\xbb\xbfnew\r\ntext");
            }
            _ => panic!("wrong plan payload"),
        }
        assert!(
            store
                .consume(
                    plan.id,
                    plan.host_id,
                    plan.host_session_id,
                    plan.sftp_session_id
                )
                .is_err()
        );
        assert!(
            store
                .plan_editor_save(client.clone(), document, "again".into())
                .await
                .is_err()
        );
        let another = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                revision,
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let pending = store
            .plan_editor_save(client.clone(), another, "cancel".into())
            .await
            .unwrap();
        assert!(
            store
                .discard(
                    pending.id,
                    plan.host_id,
                    plan.host_session_id,
                    plan.sftp_session_id,
                )
                .unwrap()
        );
        assert!(
            !store
                .discard(
                    pending.id,
                    plan.host_id,
                    plan.host_session_id,
                    plan.sftp_session_id,
                )
                .unwrap()
        );
        assert!(
            store
                .consume(
                    pending.id,
                    plan.host_id,
                    plan.host_session_id,
                    plan.sftp_session_id
                )
                .is_err()
        );
        let replacement = store
            .plan_editor_save(client.clone(), another, "new after cancel".into())
            .await
            .unwrap();
        assert_ne!(replacement.id, pending.id);
        let replacement_payload = store
            .consume(
                replacement.id,
                replacement.host_id,
                replacement.host_session_id,
                replacement.sftp_session_id,
            )
            .unwrap();
        assert!(
            matches!(replacement_payload.payload, PlanPayload::EditorSave { bytes, .. } if bytes == b"new after cancel")
        );
        assert!(
            !store
                .discard(
                    replacement.id,
                    replacement.host_id,
                    replacement.host_session_id,
                    replacement.sftp_session_id
                )
                .unwrap()
        );
        assert!(
            store
                .plan_editor_save(client.clone(), another, "third".into())
                .await
                .is_err()
        );
        let revoked = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                client.editor_revision("/home/test/a.txt").await.unwrap(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        store.revoke_session(plan.host_id, plan.host_session_id);
        assert!(
            store
                .plan_editor_save(client, revoked, "stale".into())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn concurrent_editor_plans_consume_document_authority_once() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = Arc::new(FilePlanStore::default());
        let token = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                client.editor_revision("/home/test/a.txt").await.unwrap(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let (left, right) = tokio::join!(
            store.plan_editor_save(client.clone(), token, "left".into()),
            store.plan_editor_save(client.clone(), token, "right".into()),
        );
        assert_eq!(usize::from(left.is_ok()) + usize::from(right.is_ok()), 1);
    }

    #[tokio::test]
    async fn cancelled_editor_plan_rechecks_original_digest_even_with_unchanged_metadata() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = FilePlanStore::default();
        let document = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                client.editor_revision("/home/test/a.txt").await.unwrap(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let first = store
            .plan_editor_save(client.clone(), document, "local text".into())
            .await
            .unwrap();
        assert!(
            store
                .discard(
                    first.id,
                    first.host_id,
                    first.host_session_id,
                    first.sftp_session_id
                )
                .unwrap()
        );
        *client.editor_bytes.lock().unwrap() = b"evil".to_vec(); // Same length; mock revision/mtime remain unchanged.
        let error = store
            .plan_editor_save(client.clone(), document, "local text".into())
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert!(store.plans.lock().unwrap().is_empty());
        assert_eq!(client.editor_bytes.lock().unwrap().as_slice(), b"evil");
    }

    #[tokio::test]
    async fn delayed_editor_planning_cannot_publish_after_close_or_revoke() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = Arc::new(FilePlanStore::default());
        let info = client.info();
        for revoke in [false, true] {
            let document = store
                .register_editor_document(
                    client.as_ref(),
                    "/home/test/a.txt".into(),
                    client.editor_revision("/home/test/a.txt").await.unwrap(),
                    b"data",
                    TextNewline::Lf,
                    false,
                )
                .unwrap();
            let started = Arc::new(tokio::sync::Notify::new());
            let release = Arc::new(tokio::sync::Notify::new());
            *client.editor_read_gate.lock().unwrap() = Some((started.clone(), release.clone()));
            let task_store = store.clone();
            let task_client = client.clone();
            let task = tokio::spawn(async move {
                task_store
                    .plan_editor_save(task_client, document, "new".into())
                    .await
            });
            started.notified().await;
            if revoke {
                store.revoke_session(info.host_id, info.host_session_id);
            } else {
                store
                    .discard_editor_document(document, info.host_id, info.host_session_id, info.id)
                    .unwrap();
            }
            release.notify_one();
            assert!(task.await.unwrap().is_err());
            *client.editor_read_gate.lock().unwrap() = None;
            assert!(store.plans.lock().unwrap().is_empty());
            assert!(!store.documents.lock().unwrap().contains_key(&document));
        }
    }

    #[tokio::test]
    async fn aborted_editor_planning_releases_only_its_own_reservation() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = Arc::new(FilePlanStore::default());
        let document = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                client.editor_revision("/home/test/a.txt").await.unwrap(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *client.editor_read_gate.lock().unwrap() = Some((started.clone(), release));
        let task_store = store.clone();
        let task_client = client.clone();
        let task = tokio::spawn(async move {
            task_store
                .plan_editor_save(task_client, document, "aborted".into())
                .await
        });
        started.notified().await;
        task.abort();
        assert!(task.await.is_err());
        *client.editor_read_gate.lock().unwrap() = None;
        assert_eq!(
            store
                .documents
                .lock()
                .unwrap()
                .get(&document)
                .unwrap()
                .use_state,
            EditorDocumentUse::Ready
        );
        let next = store
            .plan_editor_save(client.clone(), document, "new".into())
            .await
            .unwrap();
        assert!(
            store
                .discard(
                    next.id,
                    next.host_id,
                    next.host_session_id,
                    next.sftp_session_id
                )
                .unwrap()
        );
    }

    #[tokio::test]
    async fn editor_cancel_and_execute_race_has_only_one_winner() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = Arc::new(FilePlanStore::default());
        let document = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                client.editor_revision("/home/test/a.txt").await.unwrap(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let plan = store
            .plan_editor_save(client.clone(), document, "new".into())
            .await
            .unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let cancel_store = store.clone();
        let cancel_barrier = barrier.clone();
        let cancel = tokio::task::spawn_blocking(move || {
            cancel_barrier.wait();
            cancel_store
                .discard(
                    plan.id,
                    plan.host_id,
                    plan.host_session_id,
                    plan.sftp_session_id,
                )
                .unwrap()
        });
        let execute_store = store.clone();
        let execute = tokio::task::spawn_blocking(move || {
            barrier.wait();
            execute_store.consume(
                plan.id,
                plan.host_id,
                plan.host_session_id,
                plan.sftp_session_id,
            )
        });
        let cancelled = cancel.await.unwrap();
        let consumed = execute.await.unwrap();
        assert_ne!(cancelled, consumed.is_ok());
        if cancelled {
            assert_eq!(
                store
                    .documents
                    .lock()
                    .unwrap()
                    .get(&document)
                    .unwrap()
                    .use_state,
                EditorDocumentUse::Ready
            );
        } else {
            assert!(!store.documents.lock().unwrap().contains_key(&document));
            assert!(
                store
                    .plan_editor_save(client, document, "retry".into())
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn pending_editor_plan_expiry_releases_reservation_without_extending_document() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = FilePlanStore {
            plans: Arc::default(),
            documents: Arc::default(),
            expired_documents: Arc::default(),
            lifetime: Duration::from_millis(10),
            document_lifetime: DOCUMENT_LIFETIME,
        };
        let document = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                client.editor_revision("/home/test/a.txt").await.unwrap(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let original_expiry = store
            .documents
            .lock()
            .unwrap()
            .get(&document)
            .unwrap()
            .expires;
        let first = store
            .plan_editor_save(client.clone(), document, "first".into())
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!store.plans.lock().unwrap().contains_key(&first.id));
        assert!(
            !store
                .discard(
                    first.id,
                    first.host_id,
                    first.host_session_id,
                    first.sftp_session_id
                )
                .unwrap()
        );
        assert_eq!(
            store
                .documents
                .lock()
                .unwrap()
                .get(&document)
                .unwrap()
                .use_state,
            EditorDocumentUse::Ready
        );
        assert_eq!(
            store
                .documents
                .lock()
                .unwrap()
                .get(&document)
                .unwrap()
                .expires,
            original_expiry
        );
        let second = store
            .plan_editor_save(client, document, "second".into())
            .await
            .unwrap();
        assert_ne!(first.id, second.id);
    }

    #[tokio::test]
    async fn repeated_editor_cancel_releases_payloads_without_extending_document_expiry() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = FilePlanStore::default();
        let info = client.info();
        let document = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/a.txt".into(),
                client.editor_revision("/home/test/a.txt").await.unwrap(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let original_expiry = store
            .documents
            .lock()
            .unwrap()
            .get(&document)
            .unwrap()
            .expires;
        for index in 0..(PLAN_CAP + 20) {
            let plan = store
                .plan_editor_save(client.clone(), document, format!("local-{index}"))
                .await
                .unwrap();
            assert!(
                store
                    .discard(plan.id, info.host_id, info.host_session_id, info.id)
                    .unwrap()
            );
            assert!(store.plans.lock().unwrap().is_empty());
        }
        assert_eq!(
            store
                .documents
                .lock()
                .unwrap()
                .get(&document)
                .unwrap()
                .expires,
            original_expiry
        );
        let plan = store
            .plan_editor_save(client.clone(), document, "final".into())
            .await
            .unwrap();
        store
            .documents
            .lock()
            .unwrap()
            .get_mut(&document)
            .unwrap()
            .expires = Instant::now() - Duration::from_secs(1);
        assert!(
            !store
                .discard(plan.id, info.host_id, info.host_session_id, info.id)
                .unwrap()
        );
        assert!(!store.documents.lock().unwrap().contains_key(&document));
        assert!(
            store
                .plan_editor_save(client, document, "retry".into())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn ed03_explicit_document_close_is_scoped_idempotent_and_releases_capacity() {
        let client = PlanClient::new();
        let other = PlanClient::new();
        let info = client.info();
        let revision = client.editor_revision("/home/test/a.txt").await.unwrap();
        let store = FilePlanStore::default();
        let retained = store
            .register_editor_document(
                other.as_ref(),
                "/home/test/retained".into(),
                revision.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        for index in 0..=PLAN_CAP {
            let id = store
                .register_editor_document(
                    client.as_ref(),
                    format!("/home/test/{index}.txt"),
                    revision.clone(),
                    b"data",
                    TextNewline::Lf,
                    false,
                )
                .unwrap();
            assert!(
                store
                    .discard_editor_document(
                        id,
                        other.info.host_id,
                        other.info.host_session_id,
                        other.info.id
                    )
                    .is_err()
            );
            assert!(store.documents.lock().unwrap().contains_key(&id));
            store
                .discard_editor_document(id, info.host_id, info.host_session_id, info.id)
                .unwrap();
            store
                .discard_editor_document(id, info.host_id, info.host_session_id, info.id)
                .unwrap();
        }
        assert!(store.documents.lock().unwrap().contains_key(&retained));
        store
            .documents
            .lock()
            .unwrap()
            .get_mut(&retained)
            .unwrap()
            .expires = Instant::now() - Duration::from_millis(1);
        assert!(
            store
                .plan_editor_save(other.clone(), retained, "new".into())
                .await
                .is_err()
        );
        store
            .discard_editor_document(
                retained,
                other.info.host_id,
                other.info.host_session_id,
                other.info.id,
            )
            .unwrap();
    }

    #[tokio::test]
    async fn upload_plan_rejects_servers_without_safe_no_clobber_extension() {
        let client = PlanClient::new();
        let store = FilePlanStore::default();
        let directory = tempfile::tempdir().unwrap();
        let source_path = directory.path().join("data.bin");
        std::fs::write(&source_path, [1_u8]).unwrap();
        let error = store
            .plan_upload(
                client,
                vec![
                    open_local_source(source_path.canonicalize().unwrap(), "data.bin".into())
                        .unwrap(),
                ],
                "/home/test",
                ConflictPolicy::Skip,
            )
            .await
            .expect_err("unsafe server must be rejected before approval");
        assert_eq!(error.code, ErrorCode::FilePolicy);
    }

    #[cfg(windows)]
    #[test]
    fn selected_directory_handle_blocks_parent_replacement() {
        let parent = tempfile::tempdir().unwrap();
        let destination = parent.path().join("destination");
        std::fs::create_dir(&destination).unwrap();
        let selected = open_local_directory(destination.canonicalize().unwrap()).unwrap();
        assert!(std::fs::rename(&destination, parent.path().join("moved")).is_err());
        validate_local_directory_handle(&selected).unwrap();
    }

    #[tokio::test]
    async fn replace_preference_plans_absent_targets_as_create_new() {
        let client = PlanClient::with_extensions(vec![
            ubgops_model::SftpExtension {
                name: "hardlink@openssh.com".into(),
                version: "1".into(),
            },
            ubgops_model::SftpExtension {
                name: "posix-rename@openssh.com".into(),
                version: "1".into(),
            },
        ]);
        let store = FilePlanStore::default();
        let local = tempfile::tempdir().unwrap();
        let upload_path = local.path().join("upload.bin");
        std::fs::write(&upload_path, b"data").unwrap();
        let upload = store
            .plan_upload(
                client.clone(),
                vec![
                    open_local_source(upload_path.canonicalize().unwrap(), "upload.bin".into())
                        .unwrap(),
                ],
                "/home/test",
                ConflictPolicy::Replace,
            )
            .await
            .unwrap();
        let upload = store
            .consume(
                upload.id,
                upload.host_id,
                upload.host_session_id,
                upload.sftp_session_id,
            )
            .unwrap();
        assert!(matches!(
            upload.payload,
            PlanPayload::Upload { ref items, .. }
                if items.len() == 1 && items[0].action == DestinationAction::CreateNew
        ));

        let destination = open_local_directory(local.path().canonicalize().unwrap()).unwrap();
        let download = store
            .plan_download(
                client,
                vec!["/home/test/remote-source.bin".into()],
                destination,
                ConflictPolicy::Replace,
            )
            .await
            .unwrap();
        let download = store
            .consume(
                download.id,
                download.host_id,
                download.host_session_id,
                download.sftp_session_id,
            )
            .unwrap();
        assert!(matches!(
            download.payload,
            PlanPayload::Download { ref items, .. }
                if items.len() == 1 && items[0].action == DestinationAction::CreateNew
        ));
    }

    #[tokio::test]
    async fn download_approval_displays_full_final_destination() {
        let client = PlanClient::new();
        let store = FilePlanStore::default();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();

        let first_plan = store
            .plan_download(
                client.clone(),
                vec!["/home/test/remote-source.bin".into()],
                open_local_directory(first.path().canonicalize().unwrap()).unwrap(),
                ConflictPolicy::Skip,
            )
            .await
            .unwrap();
        let second_plan = store
            .plan_download(
                client.clone(),
                vec!["/home/test/remote-source.bin".into()],
                open_local_directory(second.path().canonicalize().unwrap()).unwrap(),
                ConflictPolicy::Skip,
            )
            .await
            .unwrap();
        let first_display = &first_plan.items[0].destination_display;
        let second_display = &second_plan.items[0].destination_display;
        assert_ne!(first_display, second_display);
        assert!(first_display.ends_with("remote-source.bin"));
        assert!(second_display.ends_with("remote-source.bin"));

        std::fs::write(first.path().join("remote-source.bin"), b"existing").unwrap();
        let keep_both = store
            .plan_download(
                client,
                vec!["/home/test/remote-source.bin".into()],
                open_local_directory(first.path().canonicalize().unwrap()).unwrap(),
                ConflictPolicy::KeepBoth,
            )
            .await
            .unwrap();
        assert!(
            keep_both.items[0]
                .destination_display
                .ends_with("remote-source (1).bin")
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_object_identity_uses_volume_and_full_file_id() {
        use std::os::windows::fs::{FileTimesExt, MetadataExt};

        let directory = tempfile::tempdir().unwrap();
        let first_path = directory.path().join("first.bin");
        let second_path = directory.path().join("second.bin");
        std::fs::write(&first_path, b"same-size").unwrap();
        std::fs::write(&second_path, b"same-size").unwrap();
        let timestamp = std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let times = std::fs::FileTimes::new()
            .set_created(timestamp)
            .set_modified(timestamp);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&first_path)
            .unwrap()
            .set_times(times)
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&second_path)
            .unwrap()
            .set_times(times)
            .unwrap();
        let first_metadata = std::fs::metadata(&first_path).unwrap();
        let second_metadata = std::fs::metadata(&second_path).unwrap();
        assert_eq!(
            first_metadata.creation_time(),
            second_metadata.creation_time()
        );
        assert_eq!(first_metadata.file_size(), second_metadata.file_size());

        let first = local_identity(&first_path).unwrap().unwrap();
        let second = local_identity(&second_path).unwrap().unwrap();
        assert_eq!(first.size, second.size);
        assert_ne!(first.object_id, second.object_id);

        let first_again = local_identity(&first_path).unwrap().unwrap();
        assert_eq!(first.object_id, first_again.object_id);

        std::fs::write(&first_path, b"changed-size-and-content").unwrap();
        let changed = local_identity(&first_path).unwrap().unwrap();
        assert_eq!(first.object_id, changed.object_id);
        assert_ne!(first, changed);

        let first_directory =
            open_local_directory(directory.path().canonicalize().unwrap()).unwrap();
        let other = tempfile::tempdir().unwrap();
        let second_directory = open_local_directory(other.path().canonicalize().unwrap()).unwrap();
        assert_ne!(
            first_directory.identity.object_id,
            second_directory.identity.object_id
        );
    }

    #[cfg(windows)]
    #[tokio::test(start_paused = true)]
    async fn pending_plan_discard_and_idle_expiry_release_directory_handles() {
        let client = PlanClient::new();
        let parent = tempfile::tempdir().unwrap();

        let discarded_path = parent.path().join("discarded");
        std::fs::create_dir(&discarded_path).unwrap();
        let discarded_store = FilePlanStore::default();
        let discarded = discarded_store
            .plan_download(
                client.clone(),
                vec!["/home/test/remote-source.bin".into()],
                open_local_directory(discarded_path.canonicalize().unwrap()).unwrap(),
                ConflictPolicy::Skip,
            )
            .await
            .unwrap();
        assert!(std::fs::rename(&discarded_path, parent.path().join("still-locked")).is_err());
        discarded_store
            .discard(
                discarded.id,
                discarded.host_id,
                discarded.host_session_id,
                discarded.sftp_session_id,
            )
            .unwrap();
        std::fs::rename(&discarded_path, parent.path().join("discard-released")).unwrap();

        let consumed_path = parent.path().join("consumed");
        std::fs::create_dir(&consumed_path).unwrap();
        let consumed_store = FilePlanStore::default();
        let consumed_view = consumed_store
            .plan_download(
                client.clone(),
                vec!["/home/test/remote-source.bin".into()],
                open_local_directory(consumed_path.canonicalize().unwrap()).unwrap(),
                ConflictPolicy::Skip,
            )
            .await
            .unwrap();
        let consumed = consumed_store
            .consume(
                consumed_view.id,
                consumed_view.host_id,
                consumed_view.host_session_id,
                consumed_view.sftp_session_id,
            )
            .unwrap();
        consumed_store
            .discard(
                consumed_view.id,
                consumed_view.host_id,
                consumed_view.host_session_id,
                consumed_view.sftp_session_id,
            )
            .unwrap();
        assert!(std::fs::rename(&consumed_path, parent.path().join("active-plan")).is_err());
        drop(consumed);
        std::fs::rename(&consumed_path, parent.path().join("consume-released")).unwrap();

        let expiring_path = parent.path().join("expiring");
        std::fs::create_dir(&expiring_path).unwrap();
        let expiring_store = FilePlanStore {
            plans: Arc::default(),
            documents: Arc::default(),
            expired_documents: Arc::default(),
            lifetime: Duration::from_secs(10),
            document_lifetime: DOCUMENT_LIFETIME,
        };
        expiring_store
            .plan_download(
                client,
                vec!["/home/test/remote-source.bin".into()],
                open_local_directory(expiring_path.canonicalize().unwrap()).unwrap(),
                ConflictPolicy::Skip,
            )
            .await
            .unwrap();
        assert!(std::fs::rename(&expiring_path, parent.path().join("not-yet")).is_err());
        tokio::time::advance(Duration::from_secs(11)).await;
        tokio::task::yield_now().await;
        assert!(expiring_store.plans.lock().unwrap().is_empty());
        std::fs::rename(&expiring_path, parent.path().join("expiry-released")).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn single_authority_rejects_duplicate_open_across_document_and_plan_and_allows_after_expiry_or_consume()
     {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = FilePlanStore {
            plans: Arc::default(),
            documents: Arc::default(),
            expired_documents: Arc::default(),
            lifetime: Duration::from_secs(10),
            document_lifetime: DOCUMENT_LIFETIME,
        };
        let rev = client
            .editor_revision("/home/test/single.txt")
            .await
            .unwrap();
        let doc1 = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/single.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        assert!(
            store
                .has_active_editor_document(
                    client.info().host_id,
                    client.info().host_session_id,
                    client.info().id,
                    "/home/test/single.txt",
                )
                .unwrap()
        );

        // Second registration while Ready document is active MUST fail with Conflict.
        let dup_doc = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/single.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap_err();
        assert_eq!(dup_doc.code, ErrorCode::Conflict);

        // Move document into active SavePlan (Planning/Pending); duplicate registration MUST still Conflict.
        let plan = store
            .plan_editor_save(client.clone(), doc1, "v2".into())
            .await
            .unwrap();
        let dup_during_plan = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/single.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap_err();
        assert_eq!(dup_during_plan.code, ErrorCode::Conflict);

        // Consuming the plan removes both document authority and pending plan so reload succeeds.
        store
            .consume(
                plan.id,
                plan.host_id,
                plan.host_session_id,
                plan.sftp_session_id,
            )
            .unwrap();
        let doc2 = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/single.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();

        // Mark doc2 expired; register_editor_document purges expired authorities automatically.
        store
            .documents
            .lock()
            .unwrap()
            .get_mut(&doc2)
            .unwrap()
            .expires = Instant::now() - Duration::from_secs(1);
        let doc3 = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/single.txt".into(),
                rev,
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        assert_ne!(doc2, doc3);

        // Expired pending plan: consume rejects with Policy ("expired"), releases doc3 to Ready,
        // leaving doc3 active until explicit discard_editor_document unlocks re-registration.
        let plan_exp = store
            .plan_editor_save(client.clone(), doc3, "v-exp".into())
            .await
            .unwrap();
        store
            .plans
            .lock()
            .unwrap()
            .get_mut(&plan_exp.id)
            .unwrap()
            .expires = Instant::now() - Duration::from_secs(1);
        let Err(exp_err) = store.consume(
            plan_exp.id,
            plan_exp.host_id,
            plan_exp.host_session_id,
            plan_exp.sftp_session_id,
        ) else {
            panic!("expected expired plan consume to fail");
        };
        assert_eq!(exp_err.code, ErrorCode::FilePolicy);

        // Authority doc3 still blocks new registration until discarded.
        let blocked = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/single.txt".into(),
                crate::EditorRevision {
                    identity: EntryIdentity {
                        kind: RemoteEntryKind::File,
                        size: Some(4),
                        modified: Some(1),
                    },
                    raw_mode: 0o100644,
                    uid: 1000,
                    gid: 1000,
                },
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap_err();
        assert_eq!(blocked.code, ErrorCode::Conflict);

        store
            .discard_editor_document(
                doc3,
                plan_exp.host_id,
                plan_exp.host_session_id,
                plan_exp.sftp_session_id,
            )
            .unwrap();
        let doc4 = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/single.txt".into(),
                crate::EditorRevision {
                    identity: EntryIdentity {
                        kind: RemoteEntryKind::File,
                        size: Some(4),
                        modified: Some(1),
                    },
                    raw_mode: 0o100644,
                    uid: 1000,
                    gid: 1000,
                },
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        assert_ne!(doc3, doc4);
    }

    #[tokio::test(start_paused = true)]
    async fn expired_editor_document_returns_distinct_code_for_inline_and_timer_expiry() {
        let client = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = FilePlanStore::with_document_lifetime(Duration::from_secs(30));
        let rev = client
            .editor_revision("/home/test/ttl-inline.txt")
            .await
            .unwrap();

        // 1. Inline expiry check inside plan_editor_save returns EditorDocumentExpired
        let inline_doc = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/ttl-inline.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        store
            .documents
            .lock()
            .unwrap()
            .get_mut(&inline_doc)
            .unwrap()
            .expires = Instant::now() - Duration::from_secs(1);
        let inline_err = store
            .plan_editor_save(client.clone(), inline_doc, "v2".into())
            .await
            .unwrap_err();
        assert_eq!(inline_err.code, ErrorCode::EditorDocumentExpired);

        // 2. Background schedule_document_expiry eviction stores bounded tombstone -> EditorDocumentExpired
        let timer_doc = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/ttl-timer.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        tokio::time::advance(Duration::from_secs(31)).await;
        tokio::task::yield_now().await;
        assert!(!store.documents.lock().unwrap().contains_key(&timer_doc));
        let timer_err = store
            .plan_editor_save(client.clone(), timer_doc, "v2".into())
            .await
            .unwrap_err();
        assert_eq!(timer_err.code, ErrorCode::EditorDocumentExpired);

        // 3. Never-registered and already-consumed IDs MUST still return ErrorCode::FilePolicy
        let unknown_err = store
            .plan_editor_save(client.clone(), EditorDocumentId::new(), "v2".into())
            .await
            .unwrap_err();
        assert_eq!(unknown_err.code, ErrorCode::FilePolicy);

        let consumed_doc = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/consumed.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let consumed_plan = store
            .plan_editor_save(client.clone(), consumed_doc, "v2".into())
            .await
            .unwrap();
        store
            .consume(
                consumed_plan.id,
                consumed_plan.host_id,
                consumed_plan.host_session_id,
                consumed_plan.sftp_session_id,
            )
            .unwrap();
        let consumed_retry_err = store
            .plan_editor_save(client.clone(), consumed_doc, "v3".into())
            .await
            .unwrap_err();
        assert_eq!(consumed_retry_err.code, ErrorCode::FilePolicy);

        // 4. Re-registration after TTL expiry succeeds with a new ID and plan succeeds
        let replacement_doc = store
            .register_editor_document(
                client.as_ref(),
                "/home/test/ttl-timer.txt".into(),
                rev,
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        assert_ne!(replacement_doc, timer_doc);
        let replacement_plan = store
            .plan_editor_save(client, replacement_doc, "v3".into())
            .await
            .unwrap();
        assert_eq!(replacement_plan.kind, FileOperationKind::EditText);
    }

    #[tokio::test(start_paused = true)]
    async fn expired_tombstone_respects_session_isolation_discard_revoke_and_cap() {
        let client_a = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let client_b = PlanClient::with_extensions(vec![ubgops_model::SftpExtension {
            name: "posix-rename@openssh.com".into(),
            version: "1".into(),
        }]);
        let store = FilePlanStore::with_document_lifetime(Duration::from_secs(10));
        let rev = client_a
            .editor_revision("/home/test/iso.txt")
            .await
            .unwrap();

        let doc_a1 = store
            .register_editor_document(
                client_a.as_ref(),
                "/home/test/iso1.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let doc_a2 = store
            .register_editor_document(
                client_a.as_ref(),
                "/home/test/iso2.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();
        let doc_b1 = store
            .register_editor_document(
                client_b.as_ref(),
                "/home/test/iso-b.txt".into(),
                rev.clone(),
                b"data",
                TextNewline::Lf,
                false,
            )
            .unwrap();

        tokio::time::advance(Duration::from_secs(11)).await;
        tokio::task::yield_now().await;

        // Cross-session query for host A's expired tombstone returns FilePolicy
        let cross_err = store
            .plan_editor_save(client_b.clone(), doc_a1, "v2".into())
            .await
            .unwrap_err();
        assert_eq!(cross_err.code, ErrorCode::FilePolicy);

        // Discarding an expired tombstoned document clears only that tombstone
        store
            .discard_editor_document(
                doc_a1,
                client_a.info().host_id,
                client_a.info().host_session_id,
                client_a.info().id,
            )
            .unwrap();
        let post_discard_err = store
            .plan_editor_save(client_a.clone(), doc_a1, "v2".into())
            .await
            .unwrap_err();
        assert_eq!(post_discard_err.code, ErrorCode::FilePolicy);

        // Session A's remaining doc_a2 still reports EditorDocumentExpired until session revoke
        let a2_err = store
            .plan_editor_save(client_a.clone(), doc_a2, "v2".into())
            .await
            .unwrap_err();
        assert_eq!(a2_err.code, ErrorCode::EditorDocumentExpired);

        store.revoke_session(client_a.info().host_id, client_a.info().host_session_id);
        let post_revoke_err = store
            .plan_editor_save(client_a.clone(), doc_a2, "v2".into())
            .await
            .unwrap_err();
        assert_eq!(post_revoke_err.code, ErrorCode::FilePolicy);

        // Revoking session A preserves session B's tombstone
        let b1_err = store
            .plan_editor_save(client_b.clone(), doc_b1, "v2".into())
            .await
            .unwrap_err();
        assert_eq!(b1_err.code, ErrorCode::EditorDocumentExpired);

        // Tombstone queue stays strictly capped at PLAN_CAP (100) via FIFO eviction
        for i in 0..(PLAN_CAP + 5) {
            store.record_expired_tombstone(ExpiredDocumentTombstone {
                id: EditorDocumentId::new(),
                host: client_b.info().host_id,
                host_session: client_b.info().host_session_id,
                sftp: client_b.info().id,
            });
            let _ = i;
        }
        let expired_len = store.expired_documents.lock().unwrap().len();
        assert_eq!(expired_len, PLAN_CAP);
        assert!(
            store
                .plan_editor_save(client_b.clone(), doc_b1, "v3".into())
                .await
                .unwrap_err()
                .code
                == ErrorCode::FilePolicy
        );
    }

    struct TreeMockClient {
        info: SftpSessionInfo,
        dirs: Mutex<HashMap<String, Vec<ubgops_model::RemoteEntry>>>,
        files: Mutex<HashMap<String, Vec<u8>>>,
        file_identities: Mutex<HashMap<String, EntryIdentity>>,
        partial_dirs: Mutex<HashSet<String>>,
    }

    impl TreeMockClient {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                info: SftpSessionInfo {
                    id: SftpSessionId::new(),
                    host_id: HostId::new(),
                    host_session_id: HostSessionId::new(),
                    protocol_version: 3,
                    extensions: vec![
                        ubgops_model::SftpExtension {
                            name: "hardlink@openssh.com".into(),
                            version: "1".into(),
                        },
                        ubgops_model::SftpExtension {
                            name: "posix-rename@openssh.com".into(),
                            version: "1".into(),
                        },
                    ],
                    limits: SftpLimits {
                        max_packet_bytes: None,
                        max_read_bytes: None,
                        max_write_bytes: None,
                        max_open_handles: None,
                        client_chunk_bytes: "65536".into(),
                        listing_entry_cap: 5_000,
                    },
                    root_path: "/srv/test".into(),
                    observation_revision: 0,
                },
                dirs: Mutex::new(HashMap::new()),
                files: Mutex::new(HashMap::new()),
                file_identities: Mutex::new(HashMap::new()),
                partial_dirs: Mutex::new(HashSet::new()),
            })
        }

        fn add_dir(&self, path: &str, entries: Vec<ubgops_model::RemoteEntry>) {
            self.dirs.lock().unwrap().insert(path.into(), entries);
        }

        fn add_file(&self, path: &str, data: Vec<u8>) {
            let size = data.len() as u64;
            self.files.lock().unwrap().insert(path.into(), data);
            self.file_identities.lock().unwrap().insert(
                path.into(),
                EntryIdentity {
                    kind: RemoteEntryKind::File,
                    size: Some(size),
                    modified: Some(1_700_000_000),
                },
            );
        }
    }

    fn remote_entry(
        parent: &str,
        name: &str,
        kind: RemoteEntryKind,
        size: Option<u64>,
    ) -> ubgops_model::RemoteEntry {
        ubgops_model::RemoteEntry {
            name: name.into(),
            display_name: name.into(),
            path: join_remote(parent, name).unwrap(),
            kind,
            size_bytes: size.map(|s| s.to_string()),
            modified_at: chrono::DateTime::from_timestamp(1_700_000_000, 0)
                .map(|dt| dt.to_rfc3339()),
            permissions: None,
            uid: None,
            gid: None,
        }
    }

    #[async_trait]
    impl SftpClient for TreeMockClient {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(
            &self,
            path: &str,
            _: CancellationToken,
        ) -> Result<DirectoryListing, AppError> {
            let entries = self
                .dirs
                .lock()
                .unwrap()
                .get(path)
                .cloned()
                .unwrap_or_default();
            let partial = self.partial_dirs.lock().unwrap().contains(path);
            Ok(DirectoryListing {
                host_id: self.info.host_id,
                host_session_id: self.info.host_session_id,
                sftp_session_id: self.info.id,
                path: path.into(),
                entries,
                partial,
                entry_cap: 5_000,
            })
        }
        async fn stat(&self, path: &str) -> Result<RemoteEntry, AppError> {
            if self.dirs.lock().unwrap().contains_key(path) {
                let name = path.rsplit_once('/').map_or(path, |(_, n)| n);
                return Ok(RemoteEntry {
                    name: name.into(),
                    display_name: name.into(),
                    path: path.into(),
                    kind: RemoteEntryKind::Directory,
                    size_bytes: None,
                    modified_at: None,
                    permissions: None,
                    uid: None,
                    gid: None,
                });
            }
            if let Some(id) = self.file_identities.lock().unwrap().get(path).cloned() {
                let name = path.rsplit_once('/').map_or(path, |(_, n)| n);
                return Ok(RemoteEntry {
                    name: name.into(),
                    display_name: name.into(),
                    path: path.into(),
                    kind: id.kind,
                    size_bytes: id.size.map(|s| s.to_string()),
                    modified_at: id
                        .modified
                        .and_then(|t| chrono::DateTime::from_timestamp(t as i64, 0))
                        .map(|dt| dt.to_rfc3339()),
                    permissions: None,
                    uid: None,
                    gid: None,
                });
            }
            Err(AppError::new(ErrorCode::NotFound, "Not found"))
        }
        async fn identity(&self, path: &str) -> Result<Option<EntryIdentity>, AppError> {
            if self.dirs.lock().unwrap().contains_key(path) {
                return Ok(Some(EntryIdentity {
                    kind: RemoteEntryKind::Directory,
                    size: None,
                    modified: None,
                }));
            }
            Ok(self.file_identities.lock().unwrap().get(path).cloned())
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn upload_staged(
            &self,
            _: &mut (dyn AsyncRead + Unpin + Send),
            _: &str,
            _: crate::StagingOwnership,
            _: CancellationToken,
            _: crate::Progress,
        ) -> crate::StagedUploadResult {
            Err(crate::StagedUploadFailure::NotCreated(unused()))
        }
        async fn download(
            &self,
            _: &str,
            _: Option<&EntryIdentity>,
            _: u64,
            _: &mut (dyn AsyncWrite + Unpin + Send),
            _: CancellationToken,
            _: crate::Progress,
        ) -> Result<u64, AppError> {
            Err(unused())
        }
        async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused())
        }
        async fn remove_owned_staging(&self, _: &str) -> Result<crate::StagingCleanup, AppError> {
            Ok(crate::StagingCleanup::Removed)
        }
        async fn close(&self) {}
    }

    #[test]
    fn tree_policy_constants_match_contract() {
        assert_eq!(MAX_TREE_DEPTH, 16);
        assert_eq!(MAX_TREE_ENTRIES, 2_000);
        assert_eq!(MAX_TREE_FILES, 1_000);
        assert_eq!(MAX_TREE_TOTAL_BYTES, 2 * 1024 * 1024 * 1024);
        assert_eq!(MAX_TREE_SCAN_TIMEOUT, Duration::from_secs(30));
    }

    #[tokio::test]
    async fn plan_upload_tree_enforces_depth_entry_file_and_byte_bounds() {
        let dir = tempfile::tempdir().unwrap();
        let root_path = dir.path().join("pkg");
        std::fs::create_dir_all(root_path.join("a/b")).unwrap();
        std::fs::write(root_path.join("a/b/one.txt"), b"12345").unwrap();
        std::fs::write(root_path.join("a/two.txt"), b"67890").unwrap();
        let local_dir = open_local_directory(root_path.canonicalize().unwrap()).unwrap();
        let client = TreeMockClient::new();
        client.add_dir("/srv/test", vec![]);
        let store = FilePlanStore::default();

        // Depth bound
        let err = store
            .plan_upload_tree_with_bounds(
                client.clone(),
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir.clone(),
                }],
                "/srv/test".into(),
                ConflictPolicy::Skip,
                CancellationToken::new(),
                TreeBounds {
                    max_depth: 1,
                    max_entries: 100,
                    max_files: 100,
                    max_total_bytes: 1024,
                },
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FilePolicy);

        // Entries bound
        let err = store
            .plan_upload_tree_with_bounds(
                client.clone(),
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir.clone(),
                }],
                "/srv/test".into(),
                ConflictPolicy::Skip,
                CancellationToken::new(),
                TreeBounds {
                    max_depth: 16,
                    max_entries: 3,
                    max_files: 100,
                    max_total_bytes: 1024,
                },
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FilePolicy);

        // Files bound
        let err = store
            .plan_upload_tree_with_bounds(
                client.clone(),
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir.clone(),
                }],
                "/srv/test".into(),
                ConflictPolicy::Skip,
                CancellationToken::new(),
                TreeBounds {
                    max_depth: 16,
                    max_entries: 100,
                    max_files: 1,
                    max_total_bytes: 1024,
                },
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FilePolicy);

        // Total bytes bound
        let err = store
            .plan_upload_tree_with_bounds(
                client.clone(),
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir,
                }],
                "/srv/test".into(),
                ConflictPolicy::Skip,
                CancellationToken::new(),
                TreeBounds {
                    max_depth: 16,
                    max_entries: 100,
                    max_files: 100,
                    max_total_bytes: 9,
                },
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FilePolicy);
    }

    #[tokio::test]
    async fn plan_upload_tree_detects_type_mismatch_and_conflict_policies() {
        let dir = tempfile::tempdir().unwrap();
        let root_path = dir.path().join("pkg");
        std::fs::create_dir_all(root_path.join("empty")).unwrap();
        std::fs::write(root_path.join("app.txt"), b"hello").unwrap();
        let local_dir = open_local_directory(root_path.canonicalize().unwrap()).unwrap();
        let store = FilePlanStore::default();

        // File-vs-directory type mismatch fails closed
        let mismatch = TreeMockClient::new();
        mismatch.add_dir("/srv/test", vec![]);
        mismatch.add_file("/srv/test/pkg", b"not-a-dir".to_vec());
        let err = store
            .plan_upload_tree(
                mismatch,
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir.clone(),
                }],
                "/srv/test".into(),
                ConflictPolicy::Skip,
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Conflict);

        // Conflict policies: Skip, KeepBoth, Replace
        let client = TreeMockClient::new();
        client.add_dir("/srv/test", vec![]);
        client.add_dir("/srv/test/pkg", vec![]);
        client.add_file("/srv/test/pkg/app.txt", b"old".to_vec());

        let skip_plan = store
            .plan_upload_tree(
                client.clone(),
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir.clone(),
                }],
                "/srv/test".into(),
                ConflictPolicy::Skip,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let skip_summary = skip_plan.tree_summary.unwrap();
        assert_eq!(skip_summary.conflict_count, 1);
        assert_eq!(skip_summary.skipped_count, 1);
        assert_eq!(skip_summary.total_directories, 2);
        assert_eq!(skip_summary.total_files, 1);

        let keep_plan = store
            .plan_upload_tree(
                client.clone(),
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir.clone(),
                }],
                "/srv/test".into(),
                ConflictPolicy::KeepBoth,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            keep_plan.items[0].action,
            Some(PlannedDestinationAction::KeepBoth)
        );
        assert!(
            keep_plan.items[0]
                .destination_display
                .contains("app (1).txt")
        );

        let replace_plan = store
            .plan_upload_tree(
                client,
                vec![LocalUploadRoot::Directory {
                    name: "pkg".into(),
                    directory: local_dir,
                }],
                "/srv/test".into(),
                ConflictPolicy::Replace,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            replace_plan.items[0].action,
            Some(PlannedDestinationAction::ReplaceExisting)
        );
    }

    #[tokio::test]
    async fn plan_download_tree_rejects_symlink_reserved_windows_name_and_case_collision() {
        let local = tempfile::tempdir().unwrap();
        let local_dir = open_local_directory(local.path().canonicalize().unwrap()).unwrap();
        let store = FilePlanStore::default();

        // Symlink rejected
        let symlink_client = TreeMockClient::new();
        symlink_client.add_dir(
            "/srv/test/bundle",
            vec![remote_entry(
                "/srv/test/bundle",
                "link",
                RemoteEntryKind::Symlink,
                None,
            )],
        );
        assert_eq!(
            store
                .plan_download_tree(
                    symlink_client,
                    vec!["/srv/test/bundle".into()],
                    local_dir.clone(),
                    ConflictPolicy::Skip,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );

        // Windows reserved name rejected
        let reserved_client = TreeMockClient::new();
        reserved_client.add_dir(
            "/srv/test/bundle",
            vec![remote_entry(
                "/srv/test/bundle",
                "CON",
                RemoteEntryKind::File,
                Some(1),
            )],
        );
        reserved_client.add_file("/srv/test/bundle/CON", b"x".to_vec());
        assert_eq!(
            store
                .plan_download_tree(
                    reserved_client,
                    vec!["/srv/test/bundle".into()],
                    local_dir.clone(),
                    ConflictPolicy::Skip,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );

        // Case-insensitive collision rejected
        let collision_client = TreeMockClient::new();
        collision_client.add_dir(
            "/srv/test/bundle",
            vec![
                remote_entry(
                    "/srv/test/bundle",
                    "foo.txt",
                    RemoteEntryKind::File,
                    Some(1),
                ),
                remote_entry(
                    "/srv/test/bundle",
                    "FOO.TXT",
                    RemoteEntryKind::File,
                    Some(1),
                ),
            ],
        );
        collision_client.add_file("/srv/test/bundle/foo.txt", b"a".to_vec());
        collision_client.add_file("/srv/test/bundle/FOO.TXT", b"b".to_vec());
        assert_eq!(
            store
                .plan_download_tree(
                    collision_client,
                    vec!["/srv/test/bundle".into()],
                    local_dir,
                    ConflictPolicy::Skip,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn plan_upload_tree_rejects_local_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let root_path = dir.path().join("pkg");
        std::fs::create_dir_all(&root_path).unwrap();
        let outside = dir.path().join("outside.txt");
        std::fs::write(&outside, b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, root_path.join("escape.txt")).unwrap();
        let local_dir = open_local_directory(root_path.canonicalize().unwrap()).unwrap();
        let client = TreeMockClient::new();
        client.add_dir("/srv/test", vec![]);
        let store = FilePlanStore::default();
        assert_eq!(
            store
                .plan_upload_tree(
                    client,
                    vec![LocalUploadRoot::Directory {
                        name: "pkg".into(),
                        directory: local_dir,
                    }],
                    "/srv/test".into(),
                    ConflictPolicy::Skip,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn plan_upload_tree_rejects_windows_reparse_junction() {
        let dir = tempfile::tempdir().unwrap();
        let root_path = dir.path().join("pkg");
        let target_dir = dir.path().join("outside");
        std::fs::create_dir_all(&root_path).unwrap();
        std::fs::create_dir_all(&target_dir).unwrap();
        let link = root_path.join("junction");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&target_dir)
            .output()
            .unwrap()
            .status;
        assert!(status.success(), "mklink /J failed");
        let local_dir = open_local_directory(root_path).unwrap();
        let client = TreeMockClient::new();
        client.add_dir("/srv/test", vec![]);
        let store = FilePlanStore::default();
        assert_eq!(
            store
                .plan_upload_tree(
                    client,
                    vec![LocalUploadRoot::Directory {
                        name: "pkg".into(),
                        directory: local_dir,
                    }],
                    "/srv/test".into(),
                    ConflictPolicy::Skip,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
    }

    #[test]
    fn plan_mutation_set_permissions_validates_bounds_and_special_bits() {
        let client = TreeMockClient::new();
        let store = FilePlanStore::default();
        let expected = EntryIdentity {
            kind: RemoteEntryKind::File,
            size: Some(12),
            modified: Some(1_700_000_000),
        };

        let plan = store
            .plan_mutation(
                client.clone(),
                MutationSpec::SetPermissions {
                    path: "/srv/test/app.sh".into(),
                    expected: expected.clone(),
                    expected_mode: 0o0644,
                    target_mode: 0o0755,
                },
            )
            .unwrap();
        assert_eq!(plan.kind, FileOperationKind::SetPermissions);
        assert_eq!(plan.risk, OperationRisk::Moderate);
        assert_eq!(plan.items.len(), 1);
        assert_eq!(plan.items[0].source_display, "/srv/test/app.sh");
        assert_eq!(plan.items[0].destination_display, "0644 -> 0755");

        for bad_target in [0o4755, 0o1777, 0o10000] {
            assert_eq!(
                store
                    .plan_mutation(
                        client.clone(),
                        MutationSpec::SetPermissions {
                            path: "/srv/test/app.sh".into(),
                            expected: expected.clone(),
                            expected_mode: 0o0644,
                            target_mode: bad_target,
                        },
                    )
                    .unwrap_err()
                    .code,
                ErrorCode::Validation
            );
        }

        for special_expected in [0o4755, 0o2755, 0o1777] {
            assert_eq!(
                store
                    .plan_mutation(
                        client.clone(),
                        MutationSpec::SetPermissions {
                            path: "/srv/test/app.sh".into(),
                            expected: expected.clone(),
                            expected_mode: special_expected,
                            target_mode: 0o0755,
                        },
                    )
                    .unwrap_err()
                    .code,
                ErrorCode::FilePolicy
            );
        }
    }

    #[test]
    fn validate_local_path_syntax_rejects_relative_traversal_unc_device_and_ads() {
        assert_eq!(
            validate_local_path_syntax(Path::new("relative/dir"))
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
        #[cfg(windows)]
        {
            for bad in [
                r"C:relative",
                r"\\server\share\dir",
                r"\\?\UNC\server\share\dir",
                r"\\.\NUL",
                r"C:\dir\file.txt:ads",
                r"C:\dir\CON",
                r"C:\a\..\b",
            ] {
                assert_eq!(
                    validate_local_path_syntax(Path::new(bad)).unwrap_err().code,
                    ErrorCode::FilePolicy,
                    "expected rejection for {bad}"
                );
            }
            assert!(validate_local_path_syntax(Path::new(r"C:\safe\dir")).is_ok());
            assert!(validate_local_path_syntax(Path::new(r"\\?\C:\safe\dir")).is_ok());
        }
        #[cfg(unix)]
        {
            assert_eq!(
                validate_local_path_syntax(Path::new("/a/../b"))
                    .unwrap_err()
                    .code,
                ErrorCode::FilePolicy
            );
            assert!(validate_local_path_syntax(Path::new("/safe/dir")).is_ok());
        }
    }

    #[test]
    fn keep_both_local_enforces_windows_name_length_limit() {
        let dir = tempfile::tempdir().unwrap();
        let long_name = format!("{}.txt", "a".repeat(250));
        assert_eq!(
            keep_both_local(dir.path(), &long_name).unwrap_err().code,
            ErrorCode::FilePolicy
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_open_helpers_reject_symlinks_and_keep_both_skips_dangling_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target_file = root.join("target.txt");
        std::fs::write(&target_file, b"secret").unwrap();
        let target_dir = root.join("target_dir");
        std::fs::create_dir(&target_dir).unwrap();
        let file_link = root.join("link.txt");
        let dir_link = root.join("dir_link");
        let dangling = root.join("dup (1).txt");
        std::os::unix::fs::symlink(&target_file, &file_link).unwrap();
        std::os::unix::fs::symlink(&target_dir, &dir_link).unwrap();
        std::os::unix::fs::symlink(root.join("missing"), &dangling).unwrap();

        assert!(open_source_handle(&file_link).is_err());
        assert!(open_file_identity_handle(&file_link).is_err());
        assert!(open_directory_handle(&dir_link).is_err());
        assert!(open_verified_local_file(&file_link).is_err());
        assert!(open_local_directory(dir_link).is_err());

        let kept = keep_both_local(&root, "dup.txt").unwrap();
        assert_eq!(kept.file_name().unwrap(), "dup (2).txt");
    }

    #[cfg(windows)]
    #[test]
    fn windows_local_open_rejects_junction() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("target");
        std::fs::create_dir(&target).unwrap();
        let link = root.join("junction");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .output()
            .unwrap()
            .status;
        assert!(status.success(), "mklink /J failed");
        assert_eq!(
            open_local_directory(link.clone()).unwrap_err().code,
            ErrorCode::FilePolicy
        );
        let file_in_target = target.join("key.pem");
        std::fs::write(&file_in_target, b"x").unwrap();
        assert_eq!(
            open_verified_local_file(&link.join("key.pem"))
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
    }

    #[tokio::test]
    async fn download_tree_rejects_missing_size_and_unicode_case_collisions() {
        let local = tempfile::tempdir().unwrap();
        let local_dir = open_local_directory(local.path().canonicalize().unwrap()).unwrap();
        let store = FilePlanStore::default();

        // Missing size fails closed.
        let tree_client = TreeMockClient::new();
        tree_client.add_dir(
            "/remote",
            vec![remote_entry(
                "/remote",
                "nosize.bin",
                RemoteEntryKind::File,
                None,
            )],
        );
        tree_client.file_identities.lock().unwrap().insert(
            "/remote/nosize.bin".into(),
            EntryIdentity {
                kind: RemoteEntryKind::File,
                size: None,
                modified: Some(1),
            },
        );
        assert_eq!(
            store
                .plan_download_tree(
                    tree_client,
                    vec!["/remote".into()],
                    local_dir.clone(),
                    ConflictPolicy::Skip,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );

        // Unicode case collision (Cyrillic Ф/ф) fails closed.
        let unicode_client = TreeMockClient::new();
        unicode_client.add_dir(
            "/remote",
            vec![
                remote_entry("/remote", "Ф.txt", RemoteEntryKind::File, Some(1)),
                remote_entry("/remote", "ф.txt", RemoteEntryKind::File, Some(1)),
            ],
        );
        unicode_client.add_file("/remote/Ф.txt", vec![1]);
        unicode_client.add_file("/remote/ф.txt", vec![2]);
        assert_eq!(
            store
                .plan_download_tree(
                    unicode_client,
                    vec!["/remote".into()],
                    local_dir,
                    ConflictPolicy::Skip,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
    }

    #[tokio::test]
    async fn single_batch_plan_download_and_upload_reject_collisions() {
        let local = tempfile::tempdir().unwrap();
        let root = local.path().canonicalize().unwrap();
        let local_dir = open_local_directory(root.clone()).unwrap();
        let store = FilePlanStore::default();

        // plan_download rejects README.md + readme.md
        let dl_client = TreeMockClient::new();
        dl_client.add_file("/a/README.md", vec![1]);
        dl_client.add_file("/b/readme.md", vec![2]);
        assert_eq!(
            store
                .plan_download(
                    dl_client,
                    vec!["/a/README.md".into(), "/b/readme.md".into()],
                    local_dir,
                    ConflictPolicy::KeepBoth,
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );

        // plan_upload rejects duplicate display_name in same batch
        let f1 = root.join("same.txt");
        std::fs::write(&f1, b"a").unwrap();
        let src1 = open_local_source(f1.clone(), "same.txt".into()).unwrap();
        let src2 = open_local_source(f1, "same.txt".into()).unwrap();
        let up_client = TreeMockClient::new();
        assert_eq!(
            store
                .plan_upload(
                    up_client,
                    vec![src1, src2],
                    "/remote",
                    ConflictPolicy::KeepBoth,
                )
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
    }
}
