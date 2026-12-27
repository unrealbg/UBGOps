mod client;
mod editor;
mod path;
mod policy;
mod transfer;

pub use client::{
    EditorRevision, EntryIdentity, LISTING_ENTRY_CAP, Progress, RawSftpClient, ReadOnlyFileBytes,
    SftpClient, StagedUploadFailure, StagedUploadResult, StagingCleanup, StagingOwnership,
};
pub use editor::{decode_text, encode_text};
pub use path::{
    display_name, join_remote, parent_remote, validate_child_name, validate_remote_path,
    validate_windows_file_name,
};
pub use policy::{
    DestinationAction, FilePlanStore, InternalPlan, LocalDirectory, LocalIdentity, LocalItem,
    LocalObjectId, LocalUploadRoot, LocalUploadTreeSource, MAX_TREE_DEPTH, MAX_TREE_ENTRIES,
    MAX_TREE_FILES, MAX_TREE_SCAN_TIMEOUT, MAX_TREE_TOTAL_BYTES, MutationSpec, PlanPayload,
    PlannedDownload, PlannedDownloadTree, PlannedTreeDownloadFile, PlannedTreeUploadFile,
    PlannedUpload, PlannedUploadTree, RemoteSource, content_sha256_hex, open_local_directory,
    open_local_source, open_verified_local_file, validate_local_directory,
    validate_local_directory_handle, validate_local_path_syntax,
};
pub use transfer::TransferManager;

use async_trait::async_trait;
use std::sync::Arc;
use ubgops_model::{AppError, HostId, HostSessionId};

#[async_trait]
pub trait SftpConnector: Send + Sync {
    async fn open_sftp(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
    ) -> Result<Arc<dyn SftpClient>, AppError>;
}
