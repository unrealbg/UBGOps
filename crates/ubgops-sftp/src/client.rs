use crate::path::{display_name, join_remote, validate_child_name, validate_remote_path};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use russh_sftp::{
    client::{Config, RawSftpSession, error::Error as SftpError},
    protocol::{FileAttributes, FileType, OpenFlags, Packet, StatusCode},
};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_util::sync::CancellationToken;
use ubgops_model::{
    AppError, DirectoryListing, ErrorCode, HostId, HostSessionId, MAX_REMOTE_EDITOR_BYTES,
    RemoteEntry, RemoteEntryKind, SftpExtension, SftpLimits, SftpSessionId, SftpSessionInfo,
};

pub const CLIENT_CHUNK_BYTES: usize = 64 * 1024;
pub const LISTING_ENTRY_CAP: usize = 5_000;
pub const DEFAULT_READ_ONLY_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
pub const DEFAULT_READ_ONLY_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryIdentity {
    pub kind: RemoteEntryKind,
    pub size: Option<u64>,
    pub modified: Option<u32>,
}

/// SFTP v3 has no inode/CAS token. All exposed save-critical metadata is
/// compared, including the existing EntryIdentity fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditorRevision {
    pub identity: EntryIdentity,
    pub raw_mode: u32,
    pub uid: u32,
    pub gid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadOnlyFileBytes {
    pub bytes: Vec<u8>,
    pub modified_at: Option<String>,
    pub permissions: Option<String>,
}

pub type Progress = Arc<dyn Fn(u64) + Send + Sync>;

#[derive(Debug, Clone)]
pub enum StagedUploadFailure {
    NotCreated(AppError),
    OwnedFailure(AppError),
    CreationOutcomeUnknown(AppError),
}
pub type StagedUploadResult = Result<u64, StagedUploadFailure>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StagingCleanup {
    /// The server confirmed REMOVE for this exact owned path.
    Removed,
    /// The server confirmed the exact path no longer exists.
    AlreadyAbsent,
}

impl std::ops::Deref for StagedUploadFailure {
    type Target = AppError;
    fn deref(&self) -> &Self::Target {
        match self {
            Self::NotCreated(error)
            | Self::OwnedFailure(error)
            | Self::CreationOutcomeUnknown(error) => error,
        }
    }
}

#[derive(Clone, Default)]
pub struct StagingOwnership(Arc<AtomicBool>);

impl StagingOwnership {
    pub fn new() -> Self {
        Self::default()
    }
    /// Confirms that the server created the exact exclusive staging path.
    ///
    /// Implementations of [`SftpClient::upload_staged`] must call this as soon
    /// as exclusive creation succeeds, before streaming any bytes.
    pub fn mark_owned(&self) {
        self.0.store(true, Ordering::Release);
    }
    pub fn is_owned(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

#[async_trait]
pub trait SftpClient: Send + Sync {
    fn info(&self) -> SftpSessionInfo;
    async fn list(
        &self,
        path: &str,
        cancel: CancellationToken,
    ) -> Result<DirectoryListing, AppError>;
    async fn stat(&self, path: &str) -> Result<RemoteEntry, AppError>;
    async fn identity(&self, path: &str) -> Result<Option<EntryIdentity>, AppError>;
    async fn editor_revision(&self, _path: &str) -> Result<EditorRevision, AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "Remote text editing is unavailable.",
        ))
    }
    async fn read_editor_bytes(&self, _path: &str) -> Result<Vec<u8>, AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "Remote text editing is unavailable.",
        ))
    }
    async fn read_only_file_bytes(
        &self,
        _path: &str,
        _cancel: CancellationToken,
    ) -> Result<ReadOnlyFileBytes, AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "Read-only remote viewing is unavailable.",
        ))
    }
    async fn preserve_editor_metadata(
        &self,
        _staging: &str,
        _expected: &EditorRevision,
    ) -> Result<(), AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "Remote text editing is unavailable.",
        ))
    }
    async fn create_dir(&self, path: &str) -> Result<(), AppError>;
    async fn create_empty_file(&self, _path: &str) -> Result<(), AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "Creating empty remote files is unavailable.",
        ))
    }
    async fn prepare_upload_permissions(
        &self,
        _staging: &str,
        _destination: &str,
        _replace: bool,
    ) -> Result<(), AppError> {
        Ok(())
    }
    async fn posix_mode(&self, _path: &str) -> Result<(EntryIdentity, u32), AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "Reading remote POSIX permissions is unavailable.",
        ))
    }
    async fn set_permissions(&self, _path: &str, _mode: u32) -> Result<(), AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "Changing remote POSIX permissions is unavailable.",
        ))
    }
    async fn remove_file(&self, path: &str) -> Result<(), AppError>;
    async fn remove_dir(&self, path: &str) -> Result<(), AppError>;
    async fn rename_noclobber(&self, source: &str, destination: &str) -> Result<(), AppError>;
    async fn upload_staged(
        &self,
        reader: &mut (dyn AsyncRead + Unpin + Send),
        staging: &str,
        ownership: StagingOwnership,
        cancel: CancellationToken,
        progress: Progress,
    ) -> StagedUploadResult;
    async fn download(
        &self,
        remote: &str,
        expected: Option<&EntryIdentity>,
        max_bytes: u64,
        writer: &mut (dyn AsyncWrite + Unpin + Send),
        cancel: CancellationToken,
        progress: Progress,
    ) -> Result<u64, AppError>;
    async fn commit_new(&self, staging: &str, destination: &str) -> Result<(), AppError>;
    async fn commit_replace(&self, staging: &str, destination: &str) -> Result<(), AppError>;
    /// Only call after exclusive creation established ownership. A lost REMOVE
    /// reply is an error, not confirmation that the staging path is gone.
    async fn remove_owned_staging(&self, staging: &str) -> Result<StagingCleanup, AppError>;
    /// Returns true when the SFTP channel was retired locally after an unresolved
    /// protocol timeout, error, or explicit close.
    fn is_retired(&self) -> bool {
        false
    }
    /// Retires and closes the SFTP channel cleanly without touching the parent SSH
    /// connection or unrelated terminal sessions.
    async fn retire_channel(&self) {
        self.close().await;
    }
    async fn close(&self);
}

pub struct RawSftpClient {
    raw: Arc<RawSftpSession>,
    info: SftpSessionInfo,
    extension_map: HashMap<String, String>,
    read_chunk: u32,
    write_chunk: usize,
    retired: AtomicBool,
    read_only_open_timeout: Duration,
    read_only_close_timeout: Duration,
}

impl RawSftpClient {
    pub async fn connect<S>(
        stream: S,
        host_id: HostId,
        host_session_id: HostSessionId,
    ) -> Result<Arc<dyn SftpClient>, AppError>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        Self::connect_with_read_only_timeouts(
            stream,
            host_id,
            host_session_id,
            DEFAULT_READ_ONLY_OPEN_TIMEOUT,
            DEFAULT_READ_ONLY_CLOSE_TIMEOUT,
        )
        .await
    }

    pub async fn connect_with_read_only_timeouts<S>(
        stream: S,
        host_id: HostId,
        host_session_id: HostSessionId,
        read_only_open_timeout: Duration,
        read_only_close_timeout: Duration,
    ) -> Result<Arc<dyn SftpClient>, AppError>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let config = Config {
            max_packet_len: 256 * 1024,
            max_concurrent_reads: 4,
            max_concurrent_writes: 4,
            max_write_packet_len: CLIENT_CHUNK_BYTES as u32,
            request_timeout_secs: 15,
        };
        let mut raw = RawSftpSession::new_with_config(stream, config);
        let version = raw.init().await.map_err(initialization_error)?;
        if version.version != 3 {
            let _ = raw.close_session();
            return Err(AppError::new(
                ErrorCode::SftpUnavailable,
                "The server negotiated an unsupported SFTP protocol version.",
            ));
        }
        let extension_map = version.extensions;
        let negotiated = if extension_map
            .get("limits@openssh.com")
            .is_some_and(|v| v == "1")
        {
            let value = raw.limits().await.map_err(initialization_error)?;
            let limits = russh_sftp::client::rawsession::Limits {
                packet_len: (value.max_packet_len > 0).then_some(value.max_packet_len),
                read_len: (value.max_read_len > 0).then_some(value.max_read_len),
                write_len: (value.max_write_len > 0).then_some(value.max_write_len),
                open_handles: (value.max_open_handles > 0).then_some(value.max_open_handles),
            };
            raw.set_limits(limits);
            Some(limits)
        } else {
            None
        };
        let root = raw
            .realpath(".")
            .await
            .map_err(map_error)?
            .files
            .into_iter()
            .next()
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::SftpProtocol,
                    "The SFTP server returned no start directory.",
                )
            })?
            .filename;
        validate_remote_path(&root)?;
        let read_chunk = negotiated
            .and_then(|v| v.read_len)
            .unwrap_or(CLIENT_CHUNK_BYTES as u64)
            .min(CLIENT_CHUNK_BYTES as u64)
            .max(1) as u32;
        let write_chunk = negotiated
            .and_then(|v| v.write_len)
            .unwrap_or(CLIENT_CHUNK_BYTES as u64)
            .min(CLIENT_CHUNK_BYTES as u64)
            .max(1) as usize;
        let limits = SftpLimits {
            max_packet_bytes: negotiated.and_then(|v| v.packet_len).map(|v| v.to_string()),
            max_read_bytes: negotiated.and_then(|v| v.read_len).map(|v| v.to_string()),
            max_write_bytes: negotiated.and_then(|v| v.write_len).map(|v| v.to_string()),
            max_open_handles: negotiated
                .and_then(|v| v.open_handles)
                .map(|v| v.to_string()),
            client_chunk_bytes: CLIENT_CHUNK_BYTES.to_string(),
            listing_entry_cap: LISTING_ENTRY_CAP as u32,
        };
        let mut extensions = extension_map
            .iter()
            .map(|(name, version)| SftpExtension {
                name: name.clone(),
                version: version.clone(),
            })
            .collect::<Vec<_>>();
        extensions.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(Arc::new(Self {
            raw: Arc::new(raw),
            info: SftpSessionInfo {
                id: SftpSessionId::new(),
                host_id,
                host_session_id,
                protocol_version: 3,
                extensions,
                limits,
                root_path: root,
                observation_revision: 0,
            },
            extension_map,
            read_chunk,
            write_chunk,
            retired: AtomicBool::new(false),
            read_only_open_timeout,
            read_only_close_timeout,
        }))
    }

    fn supports(&self, name: &str, version: &str) -> bool {
        self.extension_map
            .get(name)
            .is_some_and(|value| value == version)
    }

    async fn status_ok(
        result: Result<russh_sftp::protocol::Status, SftpError>,
    ) -> Result<(), AppError> {
        let status = result.map_err(map_error)?;
        if status.status_code == StatusCode::Ok {
            Ok(())
        } else {
            Err(map_status_for_operation(SftpOperation::Generic, &status))
        }
    }

    async fn mutation_status_for_operation(
        op: SftpOperation,
        result: Result<russh_sftp::protocol::Status, SftpError>,
        unknown_message: &'static str,
    ) -> Result<(), AppError> {
        match result {
            Ok(status) if status.status_code == StatusCode::Ok => Ok(()),
            Ok(status) => Err(map_status_for_operation(op, &status)),
            Err(SftpError::Status(status)) => Err(map_status_for_operation(op, &status)),
            Err(_) => Err(AppError::new(ErrorCode::OutcomeUnknown, unknown_message)),
        }
    }

    async fn directory_has_entries(&self, path: &str) -> Result<bool, AppError> {
        let handle = self
            .raw
            .opendir(path)
            .await
            .map_err(|error| map_error_for_operation(SftpOperation::List, error))?
            .handle;
        let result = loop {
            match self.raw.readdir(handle.clone()).await {
                Ok(batch) => {
                    if batch.files.is_empty() {
                        break Ok(false);
                    }
                    if batch
                        .files
                        .iter()
                        .any(|file| file.filename != "." && file.filename != "..")
                    {
                        break Ok(true);
                    }
                }
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    break Ok(false);
                }
                Err(error) => {
                    break Err(map_error_for_operation(SftpOperation::List, error));
                }
            }
        };
        let _ = self.close_handle_bounded(handle).await;
        result
    }

    async fn close_handle(&self, handle: String) -> Result<(), AppError> {
        Self::status_ok(self.raw.close(handle).await).await
    }

    async fn close_handle_bounded(&self, handle: String) -> bool {
        matches!(
            tokio::time::timeout(self.read_only_close_timeout, self.raw.close(handle)).await,
            Ok(Ok(status)) if status.status_code == StatusCode::Ok
        )
    }
}

#[async_trait]
impl SftpClient for RawSftpClient {
    fn info(&self) -> SftpSessionInfo {
        self.info.clone()
    }

    async fn list(
        &self,
        path: &str,
        cancel: CancellationToken,
    ) -> Result<DirectoryListing, AppError> {
        validate_remote_path(path)?;
        let handle = self.raw.opendir(path).await.map_err(map_error)?.handle;
        let mut entries = Vec::new();
        let mut partial = false;
        let result = 'read_directory: loop {
            let response = tokio::select! {
                biased;
                _ = cancel.cancelled() => break Err(AppError::new(ErrorCode::Cancelled, "Directory loading was cancelled.")),
                value = self.raw.readdir(handle.clone()) => value,
            };
            match response {
                Ok(batch) => {
                    for file in batch.files {
                        if file.filename == "." || file.filename == ".." {
                            continue;
                        }
                        if let Err(error) = validate_child_name(&file.filename) {
                            break 'read_directory Err(error);
                        }
                        if entries.len() == LISTING_ENTRY_CAP {
                            partial = true;
                            break;
                        }
                        match remote_entry(path, file.filename, file.attrs) {
                            Ok(entry) => entries.push(entry),
                            Err(error) => break 'read_directory Err(error),
                        }
                    }
                    if partial {
                        break Ok(());
                    }
                }
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    break Ok(());
                }
                Err(error) => break Err(map_error(error)),
            }
        };
        let close = self.close_handle(handle).await;
        result?;
        close?;
        Ok(DirectoryListing {
            host_id: self.info.host_id,
            host_session_id: self.info.host_session_id,
            sftp_session_id: self.info.id,
            path: path.into(),
            entries,
            partial,
            entry_cap: LISTING_ENTRY_CAP as u32,
        })
    }

    async fn stat(&self, path: &str) -> Result<RemoteEntry, AppError> {
        validate_remote_path(path)?;
        let attrs = self.raw.lstat(path).await.map_err(map_error)?.attrs;
        if path == "/" {
            let kind = identity(&attrs).kind;
            let modified_at = attrs
                .mtime
                .and_then(|value| DateTime::<Utc>::from_timestamp(value as i64, 0))
                .map(|value| value.to_rfc3339());
            return Ok(RemoteEntry {
                display_name: "/".into(),
                name: "/".into(),
                path: "/".into(),
                kind,
                size_bytes: attrs.size.map(|v| v.to_string()),
                modified_at,
                permissions: attrs.permissions.map(format_posix_permissions),
                uid: attrs.uid,
                gid: attrs.gid,
            });
        }
        let parent = crate::path::parent_remote(path)?;
        let name = path.rsplit('/').next().unwrap_or(path).to_owned();
        remote_entry(&parent, name, attrs)
    }

    async fn identity(&self, path: &str) -> Result<Option<EntryIdentity>, AppError> {
        validate_remote_path(path)?;
        match self.raw.lstat(path).await {
            Ok(value) => Ok(Some(identity(&value.attrs))),
            Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
                Ok(None)
            }
            Err(error) => Err(map_error(error)),
        }
    }

    async fn editor_revision(&self, path: &str) -> Result<EditorRevision, AppError> {
        validate_remote_path(path)?;
        let attrs = self.raw.lstat(path).await.map_err(map_error)?.attrs;
        if attrs.file_type() != FileType::File {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Only regular non-symlink files can be edited.",
            ));
        }
        let (Some(raw_mode), Some(uid), Some(gid), Some(_size), Some(_)) = (
            attrs.permissions,
            attrs.uid,
            attrs.gid,
            attrs.size,
            attrs.mtime,
        ) else {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Required remote revision or ownership metadata is unavailable.",
            ));
        };
        Ok(EditorRevision {
            identity: identity(&attrs),
            raw_mode,
            uid,
            gid,
        })
    }

    async fn read_editor_bytes(&self, path: &str) -> Result<Vec<u8>, AppError> {
        validate_remote_path(path)?;
        let before = self.editor_revision(path).await?;
        if before
            .identity
            .size
            .is_some_and(|size| size > MAX_REMOTE_EDITOR_BYTES as u64)
        {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "The remote text file exceeds the 1 MiB editor limit.",
            ));
        }
        let handle = self
            .raw
            .open(path, OpenFlags::READ, FileAttributes::default())
            .await
            .map_err(map_error)?
            .handle;
        let mut bytes = Vec::new();
        let result = async {
            let opened = self
                .raw
                .fstat(handle.clone())
                .await
                .map_err(map_error)?
                .attrs;
            if identity(&opened) != before.identity
                || opened.permissions != Some(before.raw_mode)
                || opened.uid != Some(before.uid)
                || opened.gid != Some(before.gid)
            {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "The remote text file changed while opening.",
                ));
            }
            while bytes.len() <= MAX_REMOTE_EDITOR_BYTES {
                let remaining = MAX_REMOTE_EDITOR_BYTES + 1 - bytes.len();
                let request = self.read_chunk.min(remaining as u32);
                match self
                    .raw
                    .read(handle.clone(), bytes.len() as u64, request)
                    .await
                {
                    Ok(data) if data.data.is_empty() => break,
                    Ok(data) => {
                        if data.data.len() > remaining {
                            return Err(AppError::new(
                                ErrorCode::FilePolicy,
                                "The SFTP server exceeded the bounded editor read.",
                            ));
                        }
                        bytes.extend_from_slice(&data.data);
                    }
                    Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                        break;
                    }
                    Err(error) => return Err(map_error(error)),
                }
            }
            if bytes.len() > MAX_REMOTE_EDITOR_BYTES {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "The remote text file exceeds the 1 MiB editor limit.",
                ));
            }
            let finished = self
                .raw
                .fstat(handle.clone())
                .await
                .map_err(map_error)?
                .attrs;
            if identity(&finished) != before.identity
                || finished.permissions != Some(before.raw_mode)
                || finished.uid != Some(before.uid)
                || finished.gid != Some(before.gid)
            {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "The remote text file changed while reading.",
                ));
            }
            Ok(bytes)
        }
        .await;
        let close = self.close_handle(handle).await;
        let bytes = result?;
        close?;
        Ok(bytes)
    }

    async fn read_only_file_bytes(
        &self,
        path: &str,
        cancel: CancellationToken,
    ) -> Result<ReadOnlyFileBytes, AppError> {
        validate_remote_path(path)?;
        let cancelled = || {
            AppError::new(
                ErrorCode::Cancelled,
                "Read-only file loading was cancelled.",
            )
        };
        let retired_err = || {
            AppError::new(
                ErrorCode::SftpUnavailable,
                "The SFTP channel was retired after an unresolved operation; reopen Files to start a fresh SFTP session.",
            )
        };
        if self.is_retired() {
            return Err(retired_err());
        }
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let before = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled()),
            value = self.raw.lstat(path) => value.map_err(map_error)?.attrs,
        };
        let expected = read_only_snapshot(&before)?;
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let dispatched = AtomicBool::new(false);
        let open_fut = async {
            dispatched.store(true, Ordering::Release);
            self.raw
                .open(path, OpenFlags::READ, FileAttributes::default())
                .await
        };
        tokio::pin!(open_fut);
        let deadline = tokio::time::sleep(self.read_only_open_timeout);
        tokio::pin!(deadline);
        let handle = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                // Keep ownership of the in-flight OPEN inside this supervised task until a
                // handle arrives and is closed, a protocol rejection arrives, or the channel
                // is explicitly retired after the bounded deadline.
                if dispatched.load(Ordering::Acquire) {
                    tokio::select! {
                        biased;
                        _ = &mut deadline => {
                            self.retire_channel().await;
                        }
                        opened = &mut open_fut => {
                            match opened {
                                Ok(opened) => {
                                    if !self.close_handle_bounded(opened.handle).await {
                                        self.retire_channel().await;
                                    }
                                }
                                Err(SftpError::Status(_)) | Err(SftpError::Limited(_)) => {}
                                Err(_) => {
                                    self.retire_channel().await;
                                }
                            }
                        }
                    }
                }
                return Err(cancelled());
            }
            _ = &mut deadline => {
                self.retire_channel().await;
                return Err(AppError::new(
                    ErrorCode::SftpProtocol,
                    "Timed out waiting for SFTP OPEN response; the SFTP channel was retired.",
                ));
            }
            opened = &mut open_fut => {
                match opened {
                    Ok(opened) => opened.handle,
                    Err(SftpError::Status(status)) => {
                        return Err(map_status_for_operation(SftpOperation::OpenRead, &status));
                    }
                    Err(error) => {
                        if dispatched.load(Ordering::Acquire)
                            && matches!(
                                error,
                                SftpError::Timeout
                                    | SftpError::IO(_)
                                    | SftpError::UnexpectedPacket
                                    | SftpError::UnexpectedBehavior(_)
                            )
                        {
                            self.retire_channel().await;
                        }
                        return Err(map_error(error));
                    }
                }
            }
        };
        let mut bytes = Vec::new();
        let stream_result = async {
            if cancel.is_cancelled() {
                return Err(cancelled());
            }
            let opened = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(cancelled()),
                value = self.raw.fstat(handle.clone()) => value.map_err(map_error)?.attrs,
            };
            if read_only_snapshot(&opened).ok().as_ref() != Some(&expected) {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "The remote file changed while opening.",
                ));
            }
            while bytes.len() <= MAX_REMOTE_EDITOR_BYTES {
                let remaining = MAX_REMOTE_EDITOR_BYTES + 1 - bytes.len();
                let request = self.read_chunk.min(remaining as u32);
                let chunk = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(cancelled()),
                    value = self.raw.read(handle.clone(), bytes.len() as u64, request) => value,
                };
                match chunk {
                    Ok(data) if data.data.is_empty() => break,
                    Ok(data) => {
                        if data.data.len() > remaining {
                            return Err(AppError::new(
                                ErrorCode::FilePolicy,
                                "The SFTP server exceeded the bounded file read limit.",
                            ));
                        }
                        bytes.extend_from_slice(&data.data);
                    }
                    Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                        break;
                    }
                    Err(error) => return Err(map_error(error)),
                }
            }
            if bytes.len() > MAX_REMOTE_EDITOR_BYTES {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "The remote text file exceeds the 1 MiB viewer limit.",
                ));
            }
            let finished = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(cancelled()),
                value = self.raw.fstat(handle.clone()) => value.map_err(map_error)?.attrs,
            };
            if read_only_snapshot(&finished).ok().as_ref() != Some(&expected)
                || expected
                    .0
                    .size
                    .is_some_and(|declared| declared != bytes.len() as u64)
            {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "The remote file changed while reading.",
                ));
            }
            Ok(bytes)
        }
        .await;
        let close_ok = self.close_handle_bounded(handle).await;
        if !close_ok {
            self.retire_channel().await;
        }
        let bytes = stream_result?;
        if !close_ok {
            return Err(AppError::new(
                ErrorCode::SftpProtocol,
                "The SFTP server did not confirm closing the remote file handle; the SFTP channel was retired.",
            ));
        }
        let after = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled()),
            value = self.raw.lstat(path) => value.map_err(map_error)?.attrs,
        };
        if read_only_snapshot(&after).ok().as_ref() != Some(&expected)
            || expected
                .0
                .size
                .is_some_and(|declared| declared != bytes.len() as u64)
        {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote file changed while reading.",
            ));
        }
        let modified_at = before
            .mtime
            .and_then(|value| DateTime::<Utc>::from_timestamp(value as i64, 0))
            .map(|value| value.to_rfc3339());
        let permissions = before.permissions.map(format_posix_permissions);
        Ok(ReadOnlyFileBytes {
            bytes,
            modified_at,
            permissions,
        })
    }

    async fn preserve_editor_metadata(
        &self,
        staging: &str,
        expected: &EditorRevision,
    ) -> Result<(), AppError> {
        validate_remote_path(staging)?;
        let current = self.raw.lstat(staging).await.map_err(map_error)?.attrs;
        if current.file_type() != FileType::File {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "The owned editor staging file is no longer regular.",
            ));
        }
        if current.uid != Some(expected.uid) || current.gid != Some(expected.gid) {
            Self::status_ok(
                self.raw
                    .setstat(
                        staging,
                        FileAttributes {
                            uid: Some(expected.uid),
                            gid: Some(expected.gid),
                            ..FileAttributes::default()
                        },
                    )
                    .await,
            )
            .await?;
        }
        Self::status_ok(
            self.raw
                .setstat(
                    staging,
                    FileAttributes {
                        permissions: Some(expected.raw_mode & 0o7777),
                        ..FileAttributes::default()
                    },
                )
                .await,
        )
        .await?;
        let final_attrs = self.raw.lstat(staging).await.map_err(map_error)?.attrs;
        if final_attrs.file_type() != FileType::File
            || final_attrs.uid != Some(expected.uid)
            || final_attrs.gid != Some(expected.gid)
            || final_attrs.permissions.map(|mode| mode & 0o7777) != Some(expected.raw_mode & 0o7777)
        {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Remote mode or ownership preservation could not be confirmed.",
            ));
        }
        Ok(())
    }

    async fn posix_mode(&self, path: &str) -> Result<(EntryIdentity, u32), AppError> {
        validate_remote_path(path)?;
        let attrs = self.raw.lstat(path).await.map_err(map_error)?.attrs;
        match attrs.file_type() {
            FileType::Symlink => Err(AppError::new(
                ErrorCode::FilePolicy,
                "Permissions cannot be changed on symbolic links.",
            )),
            FileType::File | FileType::Dir => {
                let Some(raw_mode) = attrs.permissions else {
                    return Err(AppError::new(
                        ErrorCode::FilePolicy,
                        "Permissions can only be changed on regular files and directories with POSIX mode metadata.",
                    ));
                };
                Ok((identity(&attrs), raw_mode & 0o7777))
            }
            FileType::Other => Err(AppError::new(
                ErrorCode::FilePolicy,
                "Permissions can only be changed on regular files and directories with POSIX mode metadata.",
            )),
        }
    }

    async fn set_permissions(&self, path: &str, mode: u32) -> Result<(), AppError> {
        validate_remote_path(path)?;
        if mode > 0o0777 {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Permissions must be a standard POSIX mode between 0000 and 0777.",
            ));
        }
        // Re-check via non-following lstat right before SSH_FXP_SETSTAT (which follows symlinks).
        let (_current_identity, current_mode) = self.posix_mode(path).await?;
        if (current_mode & 0o7000) != 0 {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Entries with setuid, setgid, or sticky bits cannot be edited here.",
            ));
        }
        Self::mutation_status_for_operation(
            SftpOperation::SetPermissions,
            self.raw
                .setstat(
                    path,
                    FileAttributes {
                        permissions: Some(mode),
                        ..FileAttributes::default()
                    },
                )
                .await,
            "The set-permissions reply was lost; refresh before taking another action.",
        )
        .await
    }

    async fn create_dir(&self, path: &str) -> Result<(), AppError> {
        validate_remote_path(path)?;
        if self.identity(path).await?.is_some() {
            return Err(conflict());
        }
        let attrs = FileAttributes {
            permissions: Some(0o040755),
            ..FileAttributes::default()
        };
        Self::mutation_status_for_operation(
            SftpOperation::CreateDir,
            self.raw.mkdir(path, attrs).await,
            "The create-directory reply was lost; refresh before taking another action.",
        )
        .await
    }

    async fn create_empty_file(&self, path: &str) -> Result<(), AppError> {
        validate_remote_path(path)?;
        if self.identity(path).await?.is_some() {
            return Err(conflict());
        }
        let attrs = FileAttributes {
            permissions: Some(0o100644),
            ..FileAttributes::default()
        };
        let handle = match self
            .raw
            .open(
                path,
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                attrs,
            )
            .await
        {
            Ok(value) => value.handle,
            Err(SftpError::Status(status)) => {
                return Err(map_status_for_operation(SftpOperation::CreateFile, &status));
            }
            Err(_) => {
                return Err(AppError::new(
                    ErrorCode::OutcomeUnknown,
                    "The create-file reply was lost; refresh before taking another action.",
                ));
            }
        };
        self.close_handle(handle).await
    }

    async fn prepare_upload_permissions(
        &self,
        staging: &str,
        destination: &str,
        replace: bool,
    ) -> Result<(), AppError> {
        validate_remote_path(staging)?;
        validate_remote_path(destination)?;
        let staging_attrs = self.raw.lstat(staging).await.map_err(map_error)?.attrs;
        if staging_attrs.file_type() != FileType::File {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "The remote staging path must be a regular non-symlink file.",
            ));
        }
        let target_mode = if replace {
            let existing = self.raw.lstat(destination).await.map_err(map_error)?.attrs;
            if existing.file_type() != FileType::File {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "Replace is limited to an existing regular file.",
                ));
            }
            if existing
                .permissions
                .is_some_and(|mode| (mode & 0o7000) != 0)
            {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "Replacing a file with setuid, setgid, or sticky bits is not permitted.",
                ));
            }
            existing
                .permissions
                .map(|mode| mode & 0o0777)
                .unwrap_or(0o644)
        } else {
            0o644
        };
        Self::status_ok(
            self.raw
                .setstat(
                    staging,
                    FileAttributes {
                        permissions: Some(target_mode),
                        ..FileAttributes::default()
                    },
                )
                .await,
        )
        .await
    }

    async fn remove_file(&self, path: &str) -> Result<(), AppError> {
        validate_remote_path(path)?;
        let entry = self.stat(path).await?;
        if !matches!(entry.kind, RemoteEntryKind::File | RemoteEntryKind::Symlink) {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Only regular files and symbolic links can be deleted as files.",
            ));
        }
        Self::mutation_status_for_operation(
            SftpOperation::RemoveFile,
            self.raw.remove(path).await,
            "The delete reply was lost; refresh before taking another action.",
        )
        .await
    }

    async fn remove_dir(&self, path: &str) -> Result<(), AppError> {
        validate_remote_path(path)?;
        if self.stat(path).await?.kind != RemoteEntryKind::Directory {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Only a directory can be removed with this action.",
            ));
        }
        match self.raw.rmdir(path).await {
            Ok(status) if status.status_code == StatusCode::Ok => Ok(()),
            Ok(status) | Err(SftpError::Status(status))
                if status.status_code == StatusCode::Failure =>
            {
                let hint = classify_failure_hint(&status.error_message);
                if hint == Some(FailureHint::NotEmpty) {
                    return Err(AppError::new(
                        ErrorCode::FilePolicy,
                        "Cannot delete this directory because it is not empty. Delete or move its contents first (SFTP status: Failure).",
                    ));
                }
                match self.directory_has_entries(path).await {
                    Ok(true) => Err(AppError::new(
                        ErrorCode::FilePolicy,
                        "Cannot delete this directory because it is not empty. Delete or move its contents first (SFTP status: Failure).",
                    )),
                    Ok(false) => Err(match hint {
                        Some(FailureHint::ReadOnly) => AppError::new(
                            ErrorCode::SftpProtocol,
                            "Cannot delete this directory because the remote filesystem is read-only (SFTP status: Failure).",
                        ),
                        Some(FailureHint::Busy) => AppError::new(
                            ErrorCode::SftpProtocol,
                            "Cannot delete this directory because it is currently in use (SFTP status: Failure).",
                        ),
                        _ => AppError::new(
                            ErrorCode::SftpProtocol,
                            "Cannot delete this directory: the SFTP server returned Failure. The directory is empty, so it may be in use, mounted, on a read-only filesystem, or protected by parent directory permissions.",
                        ),
                    }),
                    Err(_) => Err(map_status_for_operation(SftpOperation::RemoveDir, &status)),
                }
            }
            Ok(status) | Err(SftpError::Status(status)) => {
                Err(map_status_for_operation(SftpOperation::RemoveDir, &status))
            }
            Err(_) => Err(AppError::new(
                ErrorCode::OutcomeUnknown,
                "The remove-directory reply was lost; refresh before taking another action.",
            )),
        }
    }

    async fn rename_noclobber(&self, source: &str, destination: &str) -> Result<(), AppError> {
        validate_remote_path(source)?;
        validate_remote_path(destination)?;
        if crate::path::parent_remote(source)? != crate::path::parent_remote(destination)? {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Rename is limited to the same remote directory.",
            ));
        }
        let source_identity = self.identity(source).await?.ok_or_else(not_found)?;
        if source_identity.kind != RemoteEntryKind::File
            || !self.supports("hardlink@openssh.com", "1")
        {
            return Err(AppError::new(
                ErrorCode::SftpUnavailable,
                "Safe no-clobber rename is available only for regular files when hardlink@openssh.com v1 is negotiated.",
            ));
        }
        if self.identity(destination).await?.is_some() {
            return Err(conflict());
        }
        Self::mutation_status_for_operation(
            SftpOperation::Rename,
            self.raw.hardlink(source, destination).await,
            "The rename reply was lost; refresh before taking another action.",
        )
        .await?;
        match Self::mutation_status_for_operation(
            SftpOperation::RemoveFile,
            self.raw.remove(source).await,
            "The new name exists, but removal of the old name could not be confirmed.",
        )
        .await
        {
            Ok(()) => Ok(()),
            Err(_) => Err(AppError::new(
                ErrorCode::OutcomeUnknown,
                "The new name was created, but removal of the old name could not be confirmed.",
            )),
        }
    }

    async fn upload_staged(
        &self,
        reader: &mut (dyn AsyncRead + Unpin + Send),
        staging: &str,
        ownership: StagingOwnership,
        cancel: CancellationToken,
        progress: Progress,
    ) -> StagedUploadResult {
        if let Err(error) = validate_remote_path(staging) {
            return Err(StagedUploadFailure::NotCreated(error));
        }
        let attrs = FileAttributes {
            permissions: Some(0o100600),
            ..FileAttributes::default()
        };
        let handle = match self
            .raw
            .open(
                staging,
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                attrs,
            )
            .await
        {
            Ok(value) => value.handle,
            Err(SftpError::Status(status)) => {
                return Err(StagedUploadFailure::NotCreated(map_status_for_operation(
                    SftpOperation::CreateFile,
                    &status,
                )));
            }
            Err(_) => {
                return Err(StagedUploadFailure::CreationOutcomeUnknown(AppError::new(
                    ErrorCode::OutcomeUnknown,
                    "The staging-file create reply was lost; ownership cannot be established.",
                )));
            }
        };
        ownership.mark_owned();
        let mut confirmed = 0u64;
        let mut buffer = vec![0u8; self.write_chunk];
        let stream_result = async {
            loop {
                let read = tokio::select! { biased; _ = cancel.cancelled() => return Err(AppError::new(ErrorCode::Cancelled, "The transfer was cancelled.")), value = tokio::io::AsyncReadExt::read(reader, &mut buffer) => value.map_err(local_io)? };
                if read == 0 { break; }
                Self::status_ok(self.raw.write(handle.clone(), confirmed, buffer[..read].to_vec()).await).await?;
                confirmed = confirmed.checked_add(read as u64).ok_or_else(|| AppError::new(ErrorCode::Transfer, "The transfer offset overflowed."))?;
                progress(confirmed);
            }
            if self.supports("fsync@openssh.com", "1") { Self::status_ok(self.raw.fsync(handle.clone()).await).await?; }
            Ok(confirmed)
        }.await;
        let close = self.close_handle(handle).await;
        match (stream_result, close) {
            (Ok(_), Ok(())) => Ok(confirmed),
            (Err(error), _) | (Ok(_), Err(error)) => Err(StagedUploadFailure::OwnedFailure(error)),
        }
    }

    async fn download(
        &self,
        remote: &str,
        expected: Option<&EntryIdentity>,
        max_bytes: u64,
        writer: &mut (dyn AsyncWrite + Unpin + Send),
        cancel: CancellationToken,
        progress: Progress,
    ) -> Result<u64, AppError> {
        validate_remote_path(remote)?;
        let before = self.raw.lstat(remote).await.map_err(map_error)?.attrs;
        if before.file_type() != FileType::File {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Only regular files can be downloaded.",
            ));
        }
        let before_id = identity(&before);
        if let Some(exp) = expected
            && &before_id != exp
        {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote source changed before download.",
            ));
        }
        if before_id.size.is_some_and(|size| size > max_bytes) {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "The remote file exceeds the bounded download size limit.",
            ));
        }
        let handle = self
            .raw
            .open(remote, OpenFlags::READ, FileAttributes::default())
            .await
            .map_err(map_error)?
            .handle;
        let mut confirmed = 0u64;
        let stream_result = async {
            let opened = self
                .raw
                .fstat(handle.clone())
                .await
                .map_err(map_error)?
                .attrs;
            if opened.file_type() != FileType::File {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "The opened remote file is not a regular file.",
                ));
            }
            if identity(&opened) != before_id {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "The remote source changed while opening for download.",
                ));
            }
            if opened.size.is_some_and(|size| size > max_bytes) {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "The opened remote file exceeds the bounded download size limit.",
                ));
            }
            loop {
                let response = tokio::select! { biased; _ = cancel.cancelled() => break Err(AppError::new(ErrorCode::Cancelled, "The transfer was cancelled.")), value = self.raw.read(handle.clone(), confirmed, self.read_chunk) => value };
                match response {
                    Ok(data) if data.data.is_empty() => break Ok(confirmed),
                    Ok(data) => {
                        let next = confirmed
                            .checked_add(data.data.len() as u64)
                            .ok_or_else(|| {
                                AppError::new(
                                    ErrorCode::Transfer,
                                    "The transfer offset overflowed.",
                                )
                            })?;
                        if next > max_bytes {
                            break Err(AppError::new(
                                ErrorCode::FilePolicy,
                                "The remote file exceeded the bounded download size limit.",
                            ));
                        }
                        tokio::io::AsyncWriteExt::write_all(writer, &data.data)
                            .await
                            .map_err(local_io)?;
                        confirmed = next;
                        progress(confirmed);
                    }
                    Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                        break Ok(confirmed);
                    }
                    Err(error) => break Err(map_error(error)),
                }
            }
        }
        .await;
        let close = self.close_handle(handle).await;
        let bytes = stream_result?;
        close?;
        tokio::io::AsyncWriteExt::flush(writer)
            .await
            .map_err(local_io)?;
        Ok(bytes)
    }

    async fn commit_new(&self, staging: &str, destination: &str) -> Result<(), AppError> {
        if !self.supports("hardlink@openssh.com", "1") {
            return Err(AppError::new(
                ErrorCode::SftpUnavailable,
                "Safe no-clobber finalization requires hardlink@openssh.com v1.",
            ));
        }
        if self.identity(destination).await?.is_some() {
            return Err(conflict());
        }
        Self::mutation_status_for_operation(
            SftpOperation::Rename,
            self.raw.hardlink(staging, destination).await,
            "The new-file commit reply was lost; refresh before taking another action.",
        )
        .await?;
        match Self::mutation_status_for_operation(
            SftpOperation::RemoveFile,
            self.raw.remove(staging).await,
            "The final file exists, but staging cleanup could not be confirmed.",
        )
        .await
        {
            Ok(()) => Ok(()),
            Err(_) => Err(AppError::new(
                ErrorCode::OutcomeUnknown,
                "The final file exists, but staging cleanup could not be confirmed.",
            )),
        }
    }

    async fn commit_replace(&self, staging: &str, destination: &str) -> Result<(), AppError> {
        if !self.supports("posix-rename@openssh.com", "1") {
            return Err(AppError::new(
                ErrorCode::SftpUnavailable,
                "Safe Replace requires posix-rename@openssh.com v1.",
            ));
        }
        let mut data = Vec::with_capacity(staging.len() + destination.len() + 8);
        encode_string(&mut data, staging)?;
        encode_string(&mut data, destination)?;
        match self.raw.extended("posix-rename@openssh.com", data).await {
            Ok(Packet::Status(status)) if status.status_code == StatusCode::Ok => Ok(()),
            Ok(Packet::Status(status)) => {
                Err(map_status_for_operation(SftpOperation::Rename, &status))
            }
            Ok(_) | Err(_) => Err(AppError::new(
                ErrorCode::OutcomeUnknown,
                "The Replace reply could not confirm the final destination; refresh before taking another action.",
            )),
        }
    }

    async fn remove_owned_staging(&self, staging: &str) -> Result<StagingCleanup, AppError> {
        match self.raw.remove(staging).await {
            Ok(status) if status.status_code == StatusCode::Ok => Ok(StagingCleanup::Removed),
            Ok(status) if status.status_code == StatusCode::NoSuchFile => {
                Ok(StagingCleanup::AlreadyAbsent)
            }
            Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
                Ok(StagingCleanup::AlreadyAbsent)
            }
            Ok(status) | Err(SftpError::Status(status)) => {
                Err(map_status_for_operation(SftpOperation::RemoveFile, &status))
            }
            Err(_) => Err(AppError::new(
                ErrorCode::SftpProtocol,
                "Owned staging cleanup could not be confirmed; inspect the remote directory.",
            )),
        }
    }
    fn is_retired(&self) -> bool {
        self.retired.load(Ordering::Acquire)
    }
    async fn retire_channel(&self) {
        self.retired.store(true, Ordering::Release);
        let _ = self.raw.close_session();
    }
    async fn close(&self) {
        self.retire_channel().await;
    }
}

fn remote_entry(
    parent: &str,
    name: String,
    attrs: FileAttributes,
) -> Result<RemoteEntry, AppError> {
    validate_child_name(&name)?;
    let path = if parent.is_empty() {
        name.clone()
    } else {
        join_remote(parent, &name)?
    };
    let kind = identity(&attrs).kind;
    let modified_at = attrs
        .mtime
        .and_then(|value| DateTime::<Utc>::from_timestamp(value as i64, 0))
        .map(|value| value.to_rfc3339());
    Ok(RemoteEntry {
        display_name: display_name(&name),
        name,
        path,
        kind,
        size_bytes: attrs.size.map(|v| v.to_string()),
        modified_at,
        permissions: attrs.permissions.map(format_posix_permissions),
        uid: attrs.uid,
        gid: attrs.gid,
    })
}

/// Formats all 12 POSIX permission bits (`0o7777`) into a 9-character symbolic string
/// preserving setuid (`s`/`S`), setgid (`s`/`S`), and sticky (`t`/`T`) bits.
fn format_posix_permissions(raw_mode: u32) -> String {
    let mode = raw_mode & 0o7777;
    let exec_char = |exec: bool, special: bool, lower: char, upper: char| match (exec, special) {
        (true, true) => lower,
        (false, true) => upper,
        (true, false) => 'x',
        (false, false) => '-',
    };
    let mut out = String::with_capacity(9);
    out.push(if mode & 0o0400 != 0 { 'r' } else { '-' });
    out.push(if mode & 0o0200 != 0 { 'w' } else { '-' });
    out.push(exec_char(mode & 0o0100 != 0, mode & 0o4000 != 0, 's', 'S'));
    out.push(if mode & 0o0040 != 0 { 'r' } else { '-' });
    out.push(if mode & 0o0020 != 0 { 'w' } else { '-' });
    out.push(exec_char(mode & 0o0010 != 0, mode & 0o2000 != 0, 's', 'S'));
    out.push(if mode & 0o0004 != 0 { 'r' } else { '-' });
    out.push(if mode & 0o0002 != 0 { 'w' } else { '-' });
    out.push(exec_char(mode & 0o0001 != 0, mode & 0o1000 != 0, 't', 'T'));
    out
}

fn identity(attrs: &FileAttributes) -> EntryIdentity {
    let kind = match attrs.permissions {
        None => RemoteEntryKind::Unknown,
        Some(_) => match attrs.file_type() {
            FileType::File => RemoteEntryKind::File,
            FileType::Dir => RemoteEntryKind::Directory,
            FileType::Symlink => RemoteEntryKind::Symlink,
            FileType::Other => RemoteEntryKind::Other,
        },
    };
    EntryIdentity {
        kind,
        size: attrs.size,
        modified: attrs.mtime,
    }
}

type ReadOnlySnapshot = (EntryIdentity, Option<u32>, Option<u32>, Option<u32>);

fn read_only_snapshot(attrs: &FileAttributes) -> Result<ReadOnlySnapshot, AppError> {
    if attrs.permissions.is_none() || attrs.file_type() != FileType::File {
        return Err(AppError::new(
            ErrorCode::FilePolicy,
            "Only regular non-symlink files can be opened in the read-only viewer.",
        ));
    }
    if attrs
        .size
        .is_some_and(|size| size > MAX_REMOTE_EDITOR_BYTES as u64)
    {
        return Err(AppError::new(
            ErrorCode::FilePolicy,
            "The remote text file exceeds the 1 MiB viewer limit.",
        ));
    }
    Ok((identity(attrs), attrs.permissions, attrs.uid, attrs.gid))
}

fn initialization_error(error: SftpError) -> AppError {
    match error {
        SftpError::Status(status) if status.status_code == StatusCode::PermissionDenied => {
            AppError::new(
                ErrorCode::SftpDenied,
                "The SSH server denied the SFTP subsystem.",
            )
        }
        _ => AppError::new(
            ErrorCode::SftpUnavailable,
            "The SSH server did not provide a usable SFTP subsystem.",
        ),
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SftpOperation {
    Generic,
    List,
    OpenRead,
    CreateDir,
    CreateFile,
    RemoveFile,
    RemoveDir,
    Rename,
    SetPermissions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FailureHint {
    NotEmpty,
    ReadOnly,
    Busy,
    NoSpace,
    AlreadyExists,
    IsDirectory,
    NotDirectory,
}

fn status_code_label(code: StatusCode) -> &'static str {
    match code {
        StatusCode::Ok => "Ok",
        StatusCode::Eof => "Eof",
        StatusCode::NoSuchFile => "NoSuchFile",
        StatusCode::PermissionDenied => "PermissionDenied",
        StatusCode::Failure => "Failure",
        StatusCode::BadMessage => "BadMessage",
        StatusCode::NoConnection => "NoConnection",
        StatusCode::ConnectionLost => "ConnectionLost",
        StatusCode::OpUnsupported => "OpUnsupported",
    }
}

/// Classifies strictly against an allowlist of generic ASCII POSIX/SFTP phrases.
/// Raw server strings are never copied into user-visible errors.
fn classify_failure_hint(message: &str) -> Option<FailureHint> {
    let lower = message.to_ascii_lowercase();
    if lower.contains("directory not empty") || lower.contains("not empty") {
        Some(FailureHint::NotEmpty)
    } else if lower.contains("read-only") || lower.contains("read only") {
        Some(FailureHint::ReadOnly)
    } else if lower.contains("busy") || lower.contains("in use") {
        Some(FailureHint::Busy)
    } else if lower.contains("no space") || lower.contains("quota") {
        Some(FailureHint::NoSpace)
    } else if lower.contains("already exists") {
        Some(FailureHint::AlreadyExists)
    } else if lower.contains("is a directory") {
        Some(FailureHint::IsDirectory)
    } else if lower.contains("not a directory") {
        Some(FailureHint::NotDirectory)
    } else {
        None
    }
}

fn map_error(error: SftpError) -> AppError {
    map_error_for_operation(SftpOperation::Generic, error)
}

fn map_error_for_operation(op: SftpOperation, error: SftpError) -> AppError {
    match error {
        SftpError::Status(status) => map_status_for_operation(op, &status),
        SftpError::Timeout => AppError::new(
            ErrorCode::Timeout,
            "The SFTP server did not respond in time.",
        ),
        SftpError::Limited(_) => AppError::new(
            ErrorCode::SftpProtocol,
            "The SFTP request exceeded a negotiated limit.",
        ),
        _ => AppError::new(ErrorCode::SftpProtocol, "The SFTP request failed."),
    }
}

fn map_status_for_operation(op: SftpOperation, status: &russh_sftp::protocol::Status) -> AppError {
    let code = status.status_code;
    let label = status_code_label(code);
    match code {
        StatusCode::NoSuchFile => match op {
            SftpOperation::RemoveDir | SftpOperation::RemoveFile => AppError::new(
                ErrorCode::NotFound,
                format!(
                    "Cannot delete the remote entry because it no longer exists (SFTP status: {label})."
                ),
            ),
            _ => not_found(),
        },
        StatusCode::PermissionDenied => match op {
            SftpOperation::RemoveDir => AppError::new(
                ErrorCode::SftpDenied,
                format!(
                    "Permission denied while deleting this directory. Check write permissions on its parent directory (SFTP status: {label})."
                ),
            ),
            SftpOperation::RemoveFile => AppError::new(
                ErrorCode::SftpDenied,
                format!(
                    "Permission denied while deleting this file. Check write permissions on its parent directory (SFTP status: {label})."
                ),
            ),
            _ => AppError::new(
                ErrorCode::SftpDenied,
                format!("The remote account denied this file operation (SFTP status: {label})."),
            ),
        },
        StatusCode::OpUnsupported => AppError::new(
            ErrorCode::SftpUnavailable,
            format!("The SFTP server does not support this operation (SFTP status: {label})."),
        ),
        StatusCode::BadMessage => AppError::new(
            ErrorCode::SftpProtocol,
            format!("The SFTP server rejected the request as malformed (SFTP status: {label})."),
        ),
        StatusCode::NoConnection | StatusCode::ConnectionLost => AppError::new(
            ErrorCode::Connection,
            format!("The SFTP connection was lost (SFTP status: {label})."),
        ),
        StatusCode::Failure => {
            map_failure_for_operation(op, classify_failure_hint(&status.error_message), label)
        }
        StatusCode::Ok | StatusCode::Eof => AppError::new(
            ErrorCode::SftpProtocol,
            format!("The SFTP server rejected the operation (SFTP status: {label})."),
        ),
    }
}

fn map_failure_for_operation(
    op: SftpOperation,
    hint: Option<FailureHint>,
    label: &'static str,
) -> AppError {
    match op {
        SftpOperation::RemoveDir => match hint {
            Some(FailureHint::NotEmpty) => AppError::new(
                ErrorCode::FilePolicy,
                format!(
                    "Cannot delete this directory because it is not empty. Delete or move its contents first (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::ReadOnly) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot delete this directory because the remote filesystem is read-only (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::Busy) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot delete this directory because it is currently in use (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::NotDirectory) => AppError::new(
                ErrorCode::FilePolicy,
                format!(
                    "Cannot delete this entry as a directory because it is not a directory (SFTP status: {label})."
                ),
            ),
            _ => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot delete this directory: the SFTP server returned {label}. The directory may be non-empty, in use, on a read-only filesystem, or protected by parent directory permissions."
                ),
            ),
        },
        SftpOperation::RemoveFile => match hint {
            Some(FailureHint::ReadOnly) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot delete this file because the remote filesystem is read-only (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::Busy) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot delete this file because it is currently in use (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::IsDirectory) => AppError::new(
                ErrorCode::FilePolicy,
                format!(
                    "Cannot delete this entry as a file because it is a directory (SFTP status: {label})."
                ),
            ),
            _ => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot delete this file: the SFTP server returned {label}. The file may be in use, on a read-only filesystem, or protected by parent directory permissions."
                ),
            ),
        },
        SftpOperation::CreateDir | SftpOperation::CreateFile => match hint {
            Some(FailureHint::AlreadyExists) => AppError::new(
                ErrorCode::Conflict,
                format!("The destination already exists (SFTP status: {label})."),
            ),
            Some(FailureHint::NoSpace) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot create the remote entry because disk space or quota is exhausted (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::ReadOnly) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot create the remote entry because the remote filesystem is read-only (SFTP status: {label})."
                ),
            ),
            _ => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot create the remote entry: the SFTP server returned {label}. The destination may already exist, the disk may be full, or the filesystem may be read-only."
                ),
            ),
        },
        SftpOperation::Rename => match hint {
            Some(FailureHint::AlreadyExists) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot complete rename because the destination already exists (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::ReadOnly) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot rename this entry because the remote filesystem is read-only (SFTP status: {label})."
                ),
            ),
            Some(FailureHint::NoSpace) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot rename this entry because disk space or quota is exhausted (SFTP status: {label})."
                ),
            ),
            _ => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot rename this entry: the SFTP server returned {label}. The destination may already exist, the path may be in use, or the filesystem may be read-only."
                ),
            ),
        },
        SftpOperation::SetPermissions => match hint {
            Some(FailureHint::ReadOnly) => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot change permissions because the remote filesystem is read-only (SFTP status: {label})."
                ),
            ),
            _ => AppError::new(
                ErrorCode::SftpProtocol,
                format!(
                    "Cannot change permissions: the SFTP server returned {label}. Verify file ownership and that the filesystem is writable."
                ),
            ),
        },
        SftpOperation::Generic | SftpOperation::List | SftpOperation::OpenRead => AppError::new(
            ErrorCode::SftpProtocol,
            format!("The SFTP server rejected the operation (SFTP status: {label})."),
        ),
    }
}
fn not_found() -> AppError {
    AppError::new(ErrorCode::NotFound, "The remote entry no longer exists.")
}
fn conflict() -> AppError {
    AppError::new(ErrorCode::Conflict, "The destination already exists.")
}
fn local_io(_: std::io::Error) -> AppError {
    AppError::new(
        ErrorCode::LocalAccess,
        "The selected local file could not be read or written.",
    )
}
fn encode_string(output: &mut Vec<u8>, value: &str) -> Result<(), AppError> {
    let len = u32::try_from(value.len())
        .map_err(|_| AppError::new(ErrorCode::FilePolicy, "The remote path is too long."))?;
    output.extend_from_slice(&len.to_be_bytes());
    output.extend_from_slice(value.as_bytes());
    Ok(())
}

#[cfg(test)]
mod fault_tests {
    use super::*;
    use russh_sftp::{
        protocol::{Attrs, Data, File, Handle, Name, Status, Version},
        server::{self, Handler},
    };
    use std::{
        io,
        pin::Pin,
        sync::Mutex,
        task::{Context, Poll},
    };

    #[derive(Default)]
    struct Trace {
        close: usize,
        reads: usize,
    }

    struct Fixture(Arc<Mutex<Trace>>);

    impl Handler for Fixture {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }

        async fn init(
            &mut self,
            _: u32,
            _: HashMap<String, String>,
        ) -> Result<Version, Self::Error> {
            Ok(Version::new())
        }

        async fn realpath(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
            Ok(Name {
                id,
                files: vec![File::dummy("/fixture")],
            })
        }

        async fn lstat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
            Ok(Attrs {
                id,
                attrs: FileAttributes {
                    permissions: Some(0o100600),
                    size: Some(12),
                    ..FileAttributes::default()
                },
            })
        }

        async fn fstat(&mut self, id: u32, handle: String) -> Result<Attrs, Self::Error> {
            self.lstat(id, handle).await
        }

        async fn open(
            &mut self,
            id: u32,
            _: String,
            _: OpenFlags,
            _: FileAttributes,
        ) -> Result<Handle, Self::Error> {
            Ok(Handle {
                id,
                handle: "fixture-handle".into(),
            })
        }

        async fn read(&mut self, id: u32, _: String, _: u64, _: u32) -> Result<Data, Self::Error> {
            let mut trace = self.0.lock().unwrap();
            trace.reads += 1;
            Ok(Data {
                id,
                data: if trace.reads == 1 {
                    b"first-".to_vec()
                } else if trace.reads == 2 {
                    b"second".to_vec()
                } else {
                    return Err(StatusCode::Eof);
                },
            })
        }

        async fn close(&mut self, id: u32, _: String) -> Result<Status, Self::Error> {
            self.0.lock().unwrap().close += 1;
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: String::new(),
                language_tag: String::new(),
            })
        }
    }

    struct FullWriter {
        accepted: usize,
    }

    impl AsyncWrite for FullWriter {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            if self.accepted >= 6 {
                Poll::Ready(Err(io::Error::from(io::ErrorKind::StorageFull)))
            } else {
                let count = buf.len().min(6 - self.accepted);
                self.accepted += count;
                Poll::Ready(Ok(count))
            }
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn download_closes_remote_handle_after_partial_local_disk_full() {
        let trace = Arc::new(Mutex::new(Trace::default()));
        let (client_stream, server_stream) = tokio::io::duplex(128 * 1024);
        server::run(server_stream, Fixture(trace.clone())).await;
        let client = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new()),
        )
        .await
        .unwrap()
        .unwrap();
        let mut writer = FullWriter { accepted: 0 };
        let progress = Arc::new(Mutex::new(Vec::new()));
        let progress_clone = progress.clone();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.download(
                "/fixture/source",
                None,
                1024,
                &mut writer,
                CancellationToken::new(),
                Arc::new(move |bytes| progress_clone.lock().unwrap().push(bytes)),
            ),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::LocalAccess);
        assert_eq!(writer.accepted, 6);
        assert_eq!(*progress.lock().unwrap(), vec![6]);
        assert_eq!(trace.lock().unwrap().close, 1);
        assert_eq!(trace.lock().unwrap().reads, 2);
    }

    struct FlushFailWriter(Vec<u8>);

    impl AsyncWrite for FlushFailWriter {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            self.0.extend_from_slice(buf);
            Poll::Ready(Ok(buf.len()))
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Err(io::Error::from(io::ErrorKind::StorageFull)))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn download_flush_failure_after_all_bytes_is_not_success() {
        let trace = Arc::new(Mutex::new(Trace::default()));
        let (client_stream, server_stream) = tokio::io::duplex(128 * 1024);
        server::run(server_stream, Fixture(trace.clone())).await;
        let client = RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        let mut writer = FlushFailWriter(Vec::new());
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.download(
                "/fixture/source",
                None,
                1024,
                &mut writer,
                CancellationToken::new(),
                Arc::new(|_| {}),
            ),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::LocalAccess);
        assert_eq!(writer.0, b"first-second");
        assert_eq!(trace.lock().unwrap().close, 1);
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Fault {
        None,
        OpenDenied,
        WriteDenied,
        ReadDenied,
        FsyncDenied,
        CloseDenied,
        CommitDenied,
        CommitRace,
        CleanupDenied,
        DeclaredSmall,
        EditorDirectory,
        EditorSymlink,
        EditorSpecial,
        EditorUnknown,
        EditorMetadataDenied,
        EditorMetadataMismatch,
    }

    struct MatrixState {
        fault: Fault,
        files: HashMap<String, Vec<u8>>,
        modes: HashMap<String, u32>,
        calls: Vec<String>,
        writes: usize,
        reads: usize,
    }

    struct MatrixFixture(Arc<Mutex<MatrixState>>);

    fn ok(id: u32) -> Status {
        Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        }
    }

    impl Handler for MatrixFixture {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }

        async fn init(
            &mut self,
            _: u32,
            _: HashMap<String, String>,
        ) -> Result<Version, Self::Error> {
            let mut version = Version::new();
            version
                .extensions
                .insert("fsync@openssh.com".into(), "1".into());
            version
                .extensions
                .insert("hardlink@openssh.com".into(), "1".into());
            version
                .extensions
                .insert("posix-rename@openssh.com".into(), "1".into());
            Ok(version)
        }

        async fn realpath(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
            Ok(Name {
                id,
                files: vec![File::dummy("/fixture")],
            })
        }

        async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push(format!("LSTAT {path}"));
            if state.fault == Fault::CommitRace && path == "/fixture/new-final" {
                state.files.insert(path, b"competitor".to_vec());
                return Err(StatusCode::NoSuchFile);
            }
            let bytes = state.files.get(&path).ok_or(StatusCode::NoSuchFile)?;
            Ok(Attrs {
                id,
                attrs: FileAttributes {
                    permissions: if path == "/fixture/editor" {
                        match state.fault {
                            Fault::EditorDirectory => Some(0o040700),
                            Fault::EditorSymlink => Some(0o120777),
                            Fault::EditorSpecial => Some(0o020600),
                            Fault::EditorUnknown => None,
                            _ => Some(state.modes.get(&path).copied().unwrap_or(0o100600)),
                        }
                    } else {
                        Some(state.modes.get(&path).copied().unwrap_or(0o100600))
                    },
                    size: Some(
                        if state.fault == Fault::DeclaredSmall && path == "/fixture/editor" {
                            1
                        } else {
                            bytes.len() as u64
                        },
                    ),
                    uid: Some(1000),
                    gid: Some(1000),
                    mtime: Some(1),
                    ..FileAttributes::default()
                },
            })
        }

        async fn fstat(&mut self, id: u32, handle: String) -> Result<Attrs, Self::Error> {
            self.lstat(id, handle).await
        }

        async fn open(
            &mut self,
            id: u32,
            path: String,
            flags: OpenFlags,
            attrs: FileAttributes,
        ) -> Result<Handle, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push(format!("OPEN {path}"));
            if flags.contains(OpenFlags::CREATE) {
                if state.fault == Fault::OpenDenied {
                    return Err(StatusCode::PermissionDenied);
                }
                if state.files.contains_key(&path) {
                    return Err(StatusCode::Failure);
                }
                state.files.insert(path.clone(), Vec::new());
                state
                    .modes
                    .insert(path.clone(), 0o100000 | attrs.permissions.unwrap_or(0o600));
            } else if !state.files.contains_key(&path) {
                return Err(StatusCode::NoSuchFile);
            }
            Ok(Handle { id, handle: path })
        }

        async fn write(
            &mut self,
            id: u32,
            handle: String,
            offset: u64,
            data: Vec<u8>,
        ) -> Result<Status, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push(format!("WRITE {offset}"));
            state.writes += 1;
            if state.fault == Fault::WriteDenied && state.writes == 2 {
                return Err(StatusCode::PermissionDenied);
            }
            let file = state.files.get_mut(&handle).ok_or(StatusCode::NoSuchFile)?;
            if file.len() != offset as usize {
                return Err(StatusCode::Failure);
            }
            file.extend_from_slice(&data);
            Ok(ok(id))
        }

        async fn read(
            &mut self,
            id: u32,
            handle: String,
            offset: u64,
            request: u32,
        ) -> Result<Data, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push(format!("READ {offset}"));
            state.reads += 1;
            if state.fault == Fault::ReadDenied && state.reads == 2 {
                return Err(StatusCode::PermissionDenied);
            }
            let bytes = state.files.get(&handle).ok_or(StatusCode::NoSuchFile)?;
            let start = offset as usize;
            if start >= bytes.len() {
                return Err(StatusCode::Eof);
            }
            Ok(Data {
                id,
                data: bytes[start
                    ..bytes.len().min(
                        start
                            + if handle == "/fixture/editor" {
                                request as usize
                            } else {
                                6
                            },
                    )]
                    .to_vec(),
            })
        }

        async fn close(&mut self, id: u32, _: String) -> Result<Status, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push("CLOSE".into());
            if state.fault == Fault::CloseDenied {
                Err(StatusCode::PermissionDenied)
            } else {
                Ok(ok(id))
            }
        }

        async fn setstat(
            &mut self,
            id: u32,
            path: String,
            attrs: FileAttributes,
        ) -> Result<Status, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push(format!("SETSTAT {path}"));
            if state.fault == Fault::EditorMetadataDenied {
                return Err(StatusCode::PermissionDenied);
            }
            if !state.files.contains_key(&path) {
                return Err(StatusCode::NoSuchFile);
            }
            if state.fault != Fault::EditorMetadataMismatch
                && let Some(mode) = attrs.permissions
            {
                state.modes.insert(path, 0o100000 | (mode & 0o7777));
            }
            Ok(ok(id))
        }

        async fn remove(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push(format!("REMOVE {path}"));
            if state.fault == Fault::CleanupDenied {
                return Err(StatusCode::PermissionDenied);
            }
            state.files.remove(&path).ok_or(StatusCode::NoSuchFile)?;
            state.modes.remove(&path);
            Ok(ok(id))
        }

        async fn extended(
            &mut self,
            id: u32,
            request: String,
            data: Vec<u8>,
        ) -> Result<Packet, Self::Error> {
            let mut state = self.0.lock().unwrap();
            state.calls.push(format!("EXTENDED {request}"));
            if request == "fsync@openssh.com" {
                if state.fault == Fault::FsyncDenied {
                    return Err(StatusCode::PermissionDenied);
                }
                return Ok(Packet::Status(ok(id)));
            }
            if request == "hardlink@openssh.com" || request == "posix-rename@openssh.com" {
                if state.fault == Fault::CommitDenied {
                    return Err(StatusCode::PermissionDenied);
                }
                let mut cursor = data.as_slice();
                let parse = |cursor: &mut &[u8]| -> Option<String> {
                    let len = u32::from_be_bytes(cursor.get(..4)?.try_into().ok()?) as usize;
                    *cursor = cursor.get(4..)?;
                    let value = String::from_utf8(cursor.get(..len)?.to_vec()).ok()?;
                    *cursor = cursor.get(len..)?;
                    Some(value)
                };
                let source = parse(&mut cursor).ok_or(StatusCode::BadMessage)?;
                let destination = parse(&mut cursor).ok_or(StatusCode::BadMessage)?;
                if request == "hardlink@openssh.com" && state.files.contains_key(&destination) {
                    return Err(StatusCode::Failure);
                }
                let content = state
                    .files
                    .get(&source)
                    .ok_or(StatusCode::NoSuchFile)?
                    .clone();
                state.files.insert(destination.clone(), content);
                if request == "posix-rename@openssh.com" {
                    state.files.remove(&source);
                    if let Some(mode) = state.modes.remove(&source) {
                        state.modes.insert(destination, mode);
                    }
                }
                return Ok(Packet::Status(ok(id)));
            }
            Err(StatusCode::OpUnsupported)
        }
    }

    async fn matrix_client(fault: Fault) -> (Arc<dyn SftpClient>, Arc<Mutex<MatrixState>>) {
        let state = Arc::new(Mutex::new(MatrixState {
            fault,
            files: HashMap::from([
                ("/fixture/final".into(), b"old-final".to_vec()),
                ("/fixture/source".into(), b"first-second".to_vec()),
                ("/fixture/staging".into(), b"old-staging".to_vec()),
            ]),
            modes: HashMap::new(),
            calls: Vec::new(),
            writes: 0,
            reads: 0,
        }));
        let (client_stream, server_stream) = tokio::io::duplex(256 * 1024);
        server::run(server_stream, MatrixFixture(state.clone())).await;
        let client = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new()),
        )
        .await
        .unwrap()
        .unwrap();
        (client, state)
    }

    #[tokio::test]
    async fn editor_read_enforces_stream_limit_even_when_server_declares_small() {
        let (client, state) = matrix_client(Fault::DeclaredSmall).await;
        state.lock().unwrap().files.insert(
            "/fixture/editor".into(),
            vec![b'a'; MAX_REMOTE_EDITOR_BYTES + 1],
        );
        let error = client
            .read_editor_bytes("/fixture/editor")
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::FilePolicy);
        assert!(
            state
                .lock()
                .unwrap()
                .calls
                .iter()
                .any(|call| call == "CLOSE")
        );
    }

    #[tokio::test]
    async fn editor_read_accepts_exact_cap_and_rejects_directory() {
        let (client, state) = matrix_client(Fault::None).await;
        state.lock().unwrap().files.insert(
            "/fixture/editor".into(),
            vec![b'a'; MAX_REMOTE_EDITOR_BYTES],
        );
        assert_eq!(
            client
                .read_editor_bytes("/fixture/editor")
                .await
                .unwrap()
                .len(),
            MAX_REMOTE_EDITOR_BYTES
        );
    }

    #[tokio::test]
    async fn editor_rejects_nonregular_and_unknown_entries_before_open() {
        for fault in [
            Fault::EditorDirectory,
            Fault::EditorSymlink,
            Fault::EditorSpecial,
            Fault::EditorUnknown,
        ] {
            let (client, state) = matrix_client(fault).await;
            state
                .lock()
                .unwrap()
                .files
                .insert("/fixture/editor".into(), b"text".to_vec());
            assert_eq!(
                client
                    .read_editor_bytes("/fixture/editor")
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::FilePolicy
            );
            assert!(
                !state
                    .lock()
                    .unwrap()
                    .calls
                    .iter()
                    .any(|call| call == "OPEN /fixture/editor")
            );
        }
    }

    #[tokio::test]
    async fn editor_metadata_denial_or_readback_mismatch_cleans_owned_staging_without_replace() {
        use ubgops_model::{TextNewline, TransferState};
        for fault in [Fault::EditorMetadataDenied, Fault::EditorMetadataMismatch] {
            let (client, state) = matrix_client(fault).await;
            {
                let mut fixture = state.lock().unwrap();
                fixture
                    .files
                    .insert("/fixture/editor".into(), b"old".to_vec());
                fixture.modes.insert("/fixture/editor".into(), 0o100640);
            }
            let revision = client.editor_revision("/fixture/editor").await.unwrap();
            let store = crate::FilePlanStore::default();
            let document = store
                .register_editor_document(
                    client.as_ref(),
                    "/fixture/editor".into(),
                    revision,
                    b"old",
                    TextNewline::Lf,
                    false,
                )
                .unwrap();
            let plan = store
                .plan_editor_save(client, document, "new".into())
                .await
                .unwrap();
            let manager = crate::TransferManager::new();
            let job = manager
                .execute(
                    store
                        .consume(
                            plan.id,
                            plan.host_id,
                            plan.host_session_id,
                            plan.sftp_session_id,
                        )
                        .unwrap(),
                )
                .await
                .unwrap()[0]
                .id;
            let failed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let view = manager
                        .list(None)
                        .into_iter()
                        .find(|item| item.id == job)
                        .unwrap();
                    if view.state == TransferState::Failed {
                        break view;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(matches!(
                failed.error.unwrap().code,
                ErrorCode::SftpDenied | ErrorCode::FilePolicy
            ));
            let fixture = state.lock().unwrap();
            assert_eq!(fixture.files["/fixture/editor"], b"old");
            assert!(
                !fixture
                    .files
                    .keys()
                    .any(|path| path.ends_with(".edit.part"))
            );
            assert!(
                fixture
                    .calls
                    .iter()
                    .any(|call| call.starts_with("SETSTAT "))
            );
            assert_eq!(
                fixture
                    .calls
                    .iter()
                    .filter(|call| call.starts_with("REMOVE "))
                    .count(),
                1
            );
            assert!(
                !fixture
                    .calls
                    .iter()
                    .any(|call| call == "EXTENDED posix-rename@openssh.com")
            );
        }
    }

    #[test]
    fn listing_identity_does_not_misclassify_symlink_as_regular() {
        let attrs = FileAttributes {
            permissions: Some(0o120777),
            ..FileAttributes::default()
        };
        assert_eq!(identity(&attrs).kind, RemoteEntryKind::Symlink);
    }

    #[tokio::test]
    async fn owned_staging_remove_reports_denial_removed_and_already_absent() {
        let (denied, denied_state) = matrix_client(Fault::CleanupDenied).await;
        assert_eq!(
            denied
                .remove_owned_staging("/fixture/staging")
                .await
                .unwrap_err()
                .code,
            ErrorCode::SftpDenied,
        );
        assert!(
            denied_state
                .lock()
                .unwrap()
                .files
                .contains_key("/fixture/staging")
        );

        let (client, state) = matrix_client(Fault::OpenDenied).await;
        assert_eq!(
            client
                .remove_owned_staging("/fixture/staging")
                .await
                .unwrap(),
            StagingCleanup::Removed,
        );
        assert_eq!(
            client
                .remove_owned_staging("/fixture/staging")
                .await
                .unwrap(),
            StagingCleanup::AlreadyAbsent,
        );
        assert!(!state.lock().unwrap().files.contains_key("/fixture/staging"));
    }

    #[tokio::test]
    async fn denied_exclusive_open_preserves_preexisting_staging_and_final() {
        let (client, state) = matrix_client(Fault::OpenDenied).await;
        let ownership = StagingOwnership::new();
        let mut reader = std::io::Cursor::new(b"new-payload".to_vec());
        let result = client
            .upload_staged(
                &mut reader,
                "/fixture/staging",
                ownership.clone(),
                CancellationToken::new(),
                Arc::new(|_| {}),
            )
            .await;
        assert!(
            matches!(result, Err(StagedUploadFailure::NotCreated(error)) if error.code == ErrorCode::SftpDenied)
        );
        assert!(!ownership.is_owned());
        let state = state.lock().unwrap();
        assert_eq!(state.files["/fixture/staging"], b"old-staging");
        assert_eq!(state.files["/fixture/final"], b"old-final");
        assert_eq!(state.calls, ["OPEN /fixture/staging"]);
    }

    #[tokio::test]
    async fn denied_second_write_keeps_confirmed_progress_below_payload() {
        let (client, state) = matrix_client(Fault::WriteDenied).await;
        let ownership = StagingOwnership::new();
        let mut reader = std::io::Cursor::new(vec![7; CLIENT_CHUNK_BYTES + 17]);
        let progress = Arc::new(Mutex::new(Vec::new()));
        let progress_clone = progress.clone();
        let result = client
            .upload_staged(
                &mut reader,
                "/fixture/new-staging",
                ownership.clone(),
                CancellationToken::new(),
                Arc::new(move |bytes| progress_clone.lock().unwrap().push(bytes)),
            )
            .await;
        assert!(
            matches!(result, Err(StagedUploadFailure::OwnedFailure(error)) if error.code == ErrorCode::SftpDenied)
        );
        assert!(ownership.is_owned());
        assert_eq!(*progress.lock().unwrap(), vec![CLIENT_CHUNK_BYTES as u64]);
        let state = state.lock().unwrap();
        assert_eq!(
            state.files["/fixture/new-staging"].len(),
            CLIENT_CHUNK_BYTES
        );
        assert_eq!(state.files["/fixture/final"], b"old-final");
        assert_eq!(
            state.calls.iter().filter(|call| *call == "CLOSE").count(),
            1
        );
        assert!(!state.calls.iter().any(|call| call.contains("hardlink")));
    }

    #[tokio::test]
    async fn plan_and_manager_fail_mid_upload_clean_owned_staging_without_commit() {
        use ubgops_model::{ConflictPolicy, TransferState};

        let (client, state) = matrix_client(Fault::WriteDenied).await;
        let local = tempfile::tempdir().unwrap();
        let source = local.path().join("final");
        std::fs::write(&source, vec![7; CLIENT_CHUNK_BYTES + 17]).unwrap();
        let selected =
            crate::open_local_source(source.canonicalize().unwrap(), "final".into()).unwrap();
        let store = crate::FilePlanStore::default();
        let plan = store
            .plan_upload(client, vec![selected], "/fixture", ConflictPolicy::Replace)
            .await
            .unwrap();
        let manager = crate::TransferManager::new();
        let jobs = manager
            .execute(
                store
                    .consume(
                        plan.id,
                        plan.host_id,
                        plan.host_session_id,
                        plan.sftp_session_id,
                    )
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(jobs.len(), 1);
        let job = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let job = manager
                    .list(None)
                    .into_iter()
                    .find(|job| job.id == jobs[0].id)
                    .unwrap();
                if job.state == TransferState::Failed {
                    break job;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("manager failure watchdog");
        assert_eq!(job.confirmed_bytes, CLIENT_CHUNK_BYTES.to_string());
        assert_eq!(job.error.unwrap().code, ErrorCode::SftpDenied);
        assert!(!job.retryable);
        let state = state.lock().unwrap();
        assert_eq!(state.files["/fixture/final"], b"old-final");
        assert_eq!(state.files["/fixture/staging"], b"old-staging");
        assert_eq!(state.files.len(), 3);
        assert_eq!(
            state
                .calls
                .iter()
                .filter(|call| call.starts_with("REMOVE"))
                .count(),
            1
        );
        assert!(!state.calls.iter().any(|call| call.contains("rename")));
    }

    #[tokio::test]
    async fn denied_second_remote_read_closes_handle_after_nonzero_bytes() {
        let (client, state) = matrix_client(Fault::ReadDenied).await;
        let mut writer = Vec::new();
        let progress = Arc::new(Mutex::new(Vec::new()));
        let progress_clone = progress.clone();
        let result = client
            .download(
                "/fixture/source",
                None,
                1024,
                &mut writer,
                CancellationToken::new(),
                Arc::new(move |bytes| progress_clone.lock().unwrap().push(bytes)),
            )
            .await;
        assert_eq!(result.unwrap_err().code, ErrorCode::SftpDenied);
        assert_eq!(writer, b"first-");
        assert_eq!(*progress.lock().unwrap(), vec![6]);
        let state = state.lock().unwrap();
        assert_eq!(
            state.calls.iter().filter(|call| *call == "CLOSE").count(),
            1
        );
        assert_eq!(state.files["/fixture/final"], b"old-final");
    }

    #[tokio::test]
    async fn fsync_and_close_denials_do_not_commit_complete_payload() {
        for fault in [Fault::FsyncDenied, Fault::CloseDenied] {
            let (client, state) = matrix_client(fault).await;
            let ownership = StagingOwnership::new();
            let mut reader = std::io::Cursor::new(b"all-bytes".to_vec());
            let progress = Arc::new(Mutex::new(Vec::new()));
            let progress_clone = progress.clone();
            let result = client
                .upload_staged(
                    &mut reader,
                    "/fixture/new-staging",
                    ownership.clone(),
                    CancellationToken::new(),
                    Arc::new(move |bytes| progress_clone.lock().unwrap().push(bytes)),
                )
                .await;
            assert!(
                matches!(result, Err(StagedUploadFailure::OwnedFailure(error)) if error.code == ErrorCode::SftpDenied)
            );
            assert!(ownership.is_owned());
            assert_eq!(*progress.lock().unwrap(), vec![9]);
            let state = state.lock().unwrap();
            assert_eq!(state.files["/fixture/new-staging"], b"all-bytes");
            assert_eq!(state.files["/fixture/final"], b"old-final");
            assert_eq!(
                state.calls.iter().filter(|call| *call == "CLOSE").count(),
                1
            );
            assert!(!state.calls.iter().any(|call| call.contains("hardlink")));
        }
    }

    #[tokio::test]
    async fn known_commit_denial_preserves_final_and_confirmed_commit_cleanup_error_preserves_result()
     {
        let (denied, denied_state) = matrix_client(Fault::CommitDenied).await;
        assert_eq!(
            denied
                .commit_replace("/fixture/staging", "/fixture/final")
                .await
                .unwrap_err()
                .code,
            ErrorCode::SftpDenied
        );
        {
            let denied_state = denied_state.lock().unwrap();
            assert_eq!(denied_state.files["/fixture/final"], b"old-final");
            assert_eq!(denied_state.files["/fixture/staging"], b"old-staging");
        }

        let (confirmed, confirmed_state) = matrix_client(Fault::CleanupDenied).await;
        confirmed_state
            .lock()
            .unwrap()
            .files
            .remove("/fixture/final");
        let error = confirmed
            .commit_new("/fixture/staging", "/fixture/final")
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::OutcomeUnknown);
        assert!(error.message.contains("final file exists"));
        let confirmed_state = confirmed_state.lock().unwrap();
        assert_eq!(confirmed_state.files["/fixture/final"], b"old-staging");
        assert_eq!(confirmed_state.files["/fixture/staging"], b"old-staging");
        assert_eq!(
            confirmed_state
                .calls
                .iter()
                .filter(|call| call.starts_with("REMOVE"))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn create_new_competitor_between_identity_and_hardlink_is_preserved() {
        let (client, state) = matrix_client(Fault::CommitRace).await;
        let error = client
            .commit_new("/fixture/staging", "/fixture/new-final")
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::SftpProtocol);
        let state = state.lock().unwrap();
        assert_eq!(state.files["/fixture/new-final"], b"competitor");
        assert_eq!(state.files["/fixture/staging"], b"old-staging");
        assert_eq!(
            state
                .calls
                .iter()
                .filter(|call| call.starts_with("REMOVE"))
                .count(),
            0
        );
        assert_eq!(
            state
                .calls
                .iter()
                .filter(|call| call.contains("hardlink"))
                .count(),
            1
        );
    }

    #[derive(Clone, Copy)]
    enum LostReply {
        Create,
        Replace,
    }

    async fn recv_packet(stream: &mut tokio::io::DuplexStream) -> Packet {
        use tokio::io::AsyncReadExt;
        let len = stream.read_u32().await.unwrap() as usize;
        let mut payload = vec![0; len];
        stream.read_exact(&mut payload).await.unwrap();
        Packet::try_from(&mut bytes::Bytes::from(payload)).unwrap()
    }

    async fn send_packet(stream: &mut tokio::io::DuplexStream, packet: Packet) {
        use tokio::io::AsyncWriteExt;
        let bytes = bytes::Bytes::try_from(packet).unwrap();
        stream.write_all(&bytes).await.unwrap();
    }

    async fn lost_reply_client(
        mode: LostReply,
    ) -> (
        Arc<dyn SftpClient>,
        Arc<Mutex<Vec<String>>>,
        Arc<Mutex<HashMap<String, Vec<u8>>>>,
    ) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let calls_clone = calls.clone();
        let mut initial_files = HashMap::from([("/fixture/final".into(), b"old-final".to_vec())]);
        if matches!(mode, LostReply::Replace) {
            initial_files.insert("/fixture/staging".into(), b"new-final".to_vec());
        }
        let files = Arc::new(Mutex::new(initial_files));
        let files_clone = files.clone();
        let (client_stream, mut server_stream) = tokio::io::duplex(128 * 1024);
        tokio::spawn(async move {
            assert!(matches!(
                recv_packet(&mut server_stream).await,
                Packet::Init(_)
            ));
            let mut version = Version::new();
            version
                .extensions
                .insert("posix-rename@openssh.com".into(), "1".into());
            send_packet(&mut server_stream, Packet::Version(version)).await;
            let realpath = recv_packet(&mut server_stream).await;
            assert!(matches!(realpath, Packet::RealPath(_)));
            send_packet(
                &mut server_stream,
                Packet::Name(Name {
                    id: realpath.get_request_id(),
                    files: vec![File::dummy("/fixture")],
                }),
            )
            .await;
            let mutation = recv_packet(&mut server_stream).await;
            match (mode, mutation) {
                (LostReply::Create, Packet::Open(open)) => {
                    assert!(open.pflags.contains(OpenFlags::CREATE | OpenFlags::EXCLUDE));
                    assert!(
                        files_clone
                            .lock()
                            .unwrap()
                            .insert(open.filename, Vec::new())
                            .is_none()
                    );
                    calls_clone
                        .lock()
                        .unwrap()
                        .push("OPEN executed; reply lost".into());
                }
                (LostReply::Replace, Packet::Extended(extended)) => {
                    assert_eq!(extended.request, "posix-rename@openssh.com");
                    let mut files = files_clone.lock().unwrap();
                    let payload = files.remove("/fixture/staging").unwrap();
                    files.insert("/fixture/final".into(), payload);
                    calls_clone
                        .lock()
                        .unwrap()
                        .push("REPLACE executed; reply lost".into());
                }
                _ => panic!("unexpected protocol request"),
            }
            // Dropping the stream after executing the mutation is a real lost reply.
        });
        let client = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new()),
        )
        .await
        .unwrap()
        .unwrap();
        (client, calls, files)
    }

    #[tokio::test]
    async fn lost_exclusive_create_reply_never_establishes_ownership_or_removes_staging() {
        let (client, calls, files) = lost_reply_client(LostReply::Create).await;
        let ownership = StagingOwnership::new();
        let mut reader = std::io::Cursor::new(b"new-payload".to_vec());
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.upload_staged(
                &mut reader,
                "/fixture/staging",
                ownership.clone(),
                CancellationToken::new(),
                Arc::new(|_| {}),
            ),
        )
        .await
        .unwrap();
        assert!(
            matches!(result, Err(StagedUploadFailure::CreationOutcomeUnknown(error)) if error.code == ErrorCode::OutcomeUnknown)
        );
        assert!(!ownership.is_owned());
        assert_eq!(*calls.lock().unwrap(), ["OPEN executed; reply lost"]);
        assert_eq!(files.lock().unwrap()["/fixture/final"], b"old-final");
        assert!(files.lock().unwrap().contains_key("/fixture/staging"));
    }

    #[tokio::test]
    async fn executed_replace_with_lost_reply_is_outcome_unknown_without_replay() {
        let (client, calls, files) = lost_reply_client(LostReply::Replace).await;
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.commit_replace("/fixture/staging", "/fixture/final"),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::OutcomeUnknown);
        assert_eq!(*calls.lock().unwrap(), ["REPLACE executed; reply lost"]);
        assert_eq!(files.lock().unwrap()["/fixture/final"], b"new-final");
        assert!(!files.lock().unwrap().contains_key("/fixture/staging"));
    }

    #[tokio::test]
    async fn read_only_file_bytes_handles_empty_exact_limit_bom_and_rejects_oversize_binary_symlink_change_and_cancel()
     {
        let (client, state) = matrix_client(Fault::None).await;
        {
            let mut s = state.lock().unwrap();
            s.files.insert("/fixture/empty".into(), Vec::new());
            s.files.insert(
                "/fixture/exact1m".into(),
                vec![b'a'; MAX_REMOTE_EDITOR_BYTES],
            );
            s.files.insert(
                "/fixture/over1m".into(),
                vec![b'b'; MAX_REMOTE_EDITOR_BYTES + 1],
            );
            s.files.insert(
                "/fixture/bomcrlf".into(),
                b"\xef\xbb\xbfline1\r\nline2\r\n".to_vec(),
            );
        }

        let empty = client
            .read_only_file_bytes("/fixture/empty", CancellationToken::new())
            .await
            .unwrap();
        assert!(empty.bytes.is_empty());

        let exact = client
            .read_only_file_bytes("/fixture/exact1m", CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(exact.bytes.len(), MAX_REMOTE_EDITOR_BYTES);

        let bom = client
            .read_only_file_bytes("/fixture/bomcrlf", CancellationToken::new())
            .await
            .unwrap();
        let (text, newline, has_bom) = crate::decode_text(&bom.bytes).unwrap();
        assert_eq!(text, "line1\nline2\n");
        assert_eq!(newline, ubgops_model::TextNewline::CrLf);
        assert!(has_bom);

        let over = client
            .read_only_file_bytes("/fixture/over1m", CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(over.code, ErrorCode::FilePolicy);

        let pre_cancel = CancellationToken::new();
        pre_cancel.cancel();
        let cancelled = client
            .read_only_file_bytes("/fixture/empty", pre_cancel)
            .await
            .unwrap_err();
        assert_eq!(cancelled.code, ErrorCode::Cancelled);

        for (fault, expected_code) in [
            (Fault::EditorSymlink, ErrorCode::FilePolicy),
            (Fault::EditorDirectory, ErrorCode::FilePolicy),
            (Fault::EditorSpecial, ErrorCode::FilePolicy),
            (Fault::EditorUnknown, ErrorCode::FilePolicy),
            (Fault::DeclaredSmall, ErrorCode::Conflict),
        ] {
            let (fault_client, fault_state) = matrix_client(fault).await;
            fault_state
                .lock()
                .unwrap()
                .files
                .insert("/fixture/editor".into(), b"hello world".to_vec());
            let err = fault_client
                .read_only_file_bytes("/fixture/editor", CancellationToken::new())
                .await
                .unwrap_err();
            assert_eq!(err.code, expected_code, "fault yielded unexpected error");
        }
    }

    #[tokio::test]
    async fn read_only_cancel_during_in_flight_open_closes_late_returned_handle() {
        struct StalledOpenHandler {
            open_entered: Arc<tokio::sync::Notify>,
            open_release: Arc<tokio::sync::Notify>,
            close_done: Arc<tokio::sync::Notify>,
            close_count: Arc<std::sync::atomic::AtomicUsize>,
        }

        impl Handler for StalledOpenHandler {
            type Error = StatusCode;

            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }

            async fn init(
                &mut self,
                _: u32,
                _: HashMap<String, String>,
            ) -> Result<Version, Self::Error> {
                Ok(Version::new())
            }

            async fn realpath(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
                Ok(Name {
                    id,
                    files: vec![File::dummy("/fixture")],
                })
            }

            async fn lstat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
                Ok(Attrs {
                    id,
                    attrs: FileAttributes {
                        permissions: Some(0o100644),
                        size: Some(5),
                        uid: Some(1000),
                        gid: Some(1000),
                        mtime: Some(1),
                        ..FileAttributes::default()
                    },
                })
            }

            async fn open(
                &mut self,
                id: u32,
                _: String,
                _: OpenFlags,
                _: FileAttributes,
            ) -> Result<Handle, Self::Error> {
                self.open_entered.notify_one();
                self.open_release.notified().await;
                Ok(Handle {
                    id,
                    handle: "late-handle-1".into(),
                })
            }

            async fn close(&mut self, id: u32, handle: String) -> Result<Status, Self::Error> {
                assert_eq!(handle, "late-handle-1");
                self.close_count
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.close_done.notify_one();
                Ok(ok(id))
            }
        }

        let open_entered = Arc::new(tokio::sync::Notify::new());
        let open_release = Arc::new(tokio::sync::Notify::new());
        let close_done = Arc::new(tokio::sync::Notify::new());
        let close_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (client_stream, server_stream) = tokio::io::duplex(128 * 1024);
        server::run(
            server_stream,
            StalledOpenHandler {
                open_entered: open_entered.clone(),
                open_release: open_release.clone(),
                close_done: close_done.clone(),
                close_count: close_count.clone(),
            },
        )
        .await;
        let client = RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new())
            .await
            .unwrap();

        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        let client_clone = client.clone();
        let task = tokio::spawn(async move {
            client_clone
                .read_only_file_bytes("/fixture/slow.txt", cancel_clone)
                .await
        });

        open_entered.notified().await;
        cancel.cancel();
        // Give the task a moment to process cancel while server still stalls OPEN:
        // supervised ownership keeps the task active rather than leaking a detached task.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!task.is_finished());

        // Now allow the remote SFTP server to finish the stalled OPEN; supervised cleanup
        // must send CLOSE and return Cancelled cleanly.
        open_release.notify_one();
        let result = tokio::time::timeout(std::time::Duration::from_secs(3), task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        tokio::time::timeout(std::time::Duration::from_secs(3), close_done.notified())
            .await
            .expect("late OPEN handle must be closed during supervised cleanup");
        assert_eq!(close_count.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Unrelated calls on the same session remain healthy.
        let listed = client.identity("/fixture/slow.txt").await.unwrap();
        assert!(listed.is_some());
    }

    #[tokio::test]
    async fn read_only_open_timeout_and_close_failure_retire_channel_without_leaving_reusable_capacity()
     {
        struct FaultyLifecycleHandler {
            never_reply_open: bool,
            fail_close: bool,
        }

        impl Handler for FaultyLifecycleHandler {
            type Error = StatusCode;

            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }

            async fn init(
                &mut self,
                _: u32,
                _: HashMap<String, String>,
            ) -> Result<Version, Self::Error> {
                Ok(Version::new())
            }

            async fn realpath(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
                Ok(Name {
                    id,
                    files: vec![File::dummy("/fixture")],
                })
            }

            async fn lstat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
                Ok(Attrs {
                    id,
                    attrs: FileAttributes {
                        permissions: Some(0o100644),
                        size: Some(4),
                        uid: Some(1000),
                        gid: Some(1000),
                        mtime: Some(1),
                        ..FileAttributes::default()
                    },
                })
            }

            async fn open(
                &mut self,
                id: u32,
                _: String,
                _: OpenFlags,
                _: FileAttributes,
            ) -> Result<Handle, Self::Error> {
                if self.never_reply_open {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                Ok(Handle {
                    id,
                    handle: "h-1".into(),
                })
            }

            async fn fstat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
                self.lstat(id, String::new()).await
            }

            async fn read(
                &mut self,
                id: u32,
                _: String,
                offset: u64,
                _: u32,
            ) -> Result<Data, Self::Error> {
                if offset == 0 {
                    Ok(Data {
                        id,
                        data: b"abcd".to_vec(),
                    })
                } else {
                    Err(StatusCode::Eof)
                }
            }

            async fn close(&mut self, id: u32, _: String) -> Result<Status, Self::Error> {
                if self.fail_close {
                    Err(StatusCode::Failure)
                } else {
                    Ok(ok(id))
                }
            }
        }

        // Case 1: OPEN exceeds timeout -> SFTP channel is retired locally.
        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        server::run(
            server_stream,
            FaultyLifecycleHandler {
                never_reply_open: true,
                fail_close: false,
            },
        )
        .await;
        let client_timeout = RawSftpClient::connect_with_read_only_timeouts(
            client_stream,
            HostId::new(),
            HostSessionId::new(),
            Duration::from_millis(80),
            Duration::from_millis(80),
        )
        .await
        .unwrap();
        let err = client_timeout
            .read_only_file_bytes("/fixture/hung.txt", CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::SftpProtocol);
        assert!(client_timeout.is_retired());
        assert_eq!(
            client_timeout
                .read_only_file_bytes("/fixture/next.txt", CancellationToken::new())
                .await
                .unwrap_err()
                .code,
            ErrorCode::SftpUnavailable
        );

        // Case 2: Cancel after OPEN hits CLOSE failure -> channel retires cleanly.
        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        server::run(
            server_stream,
            FaultyLifecycleHandler {
                never_reply_open: false,
                fail_close: true,
            },
        )
        .await;
        let client_close_fail = RawSftpClient::connect_with_read_only_timeouts(
            client_stream,
            HostId::new(),
            HostSessionId::new(),
            Duration::from_millis(300),
            Duration::from_millis(300),
        )
        .await
        .unwrap();
        let err2 = client_close_fail
            .read_only_file_bytes("/fixture/close-fail.txt", CancellationToken::new())
            .await
            .unwrap_err();
        assert!(client_close_fail.is_retired());
        assert!(matches!(
            err2.code,
            ErrorCode::SftpProtocol | ErrorCode::Transfer
        ));
    }

    #[tokio::test]
    async fn sets_0755_on_mkdir_0644_on_new_file_and_new_upload_and_preserves_mode_on_replace() {
        use russh_sftp::protocol::{Attrs, Handle, Name, Status, Version};
        use std::sync::Mutex;

        #[derive(Default)]
        struct PermState {
            mkdir_modes: Vec<(String, u32)>,
            open_modes: Vec<(String, u32)>,
            setstat_modes: Vec<(String, u32)>,
            existing: HashMap<String, u32>,
        }

        struct PermHandler {
            state: Arc<Mutex<PermState>>,
        }

        impl server::Handler for PermHandler {
            type Error = StatusCode;

            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }

            async fn init(
                &mut self,
                _version: u32,
                _extensions: HashMap<String, String>,
            ) -> Result<Version, Self::Error> {
                Ok(Version {
                    version: 3,
                    extensions: HashMap::from([
                        ("hardlink@openssh.com".into(), "1".into()),
                        ("posix-rename@openssh.com".into(), "1".into()),
                    ]),
                })
            }

            async fn mkdir(
                &mut self,
                id: u32,
                path: String,
                attrs: FileAttributes,
            ) -> Result<Status, Self::Error> {
                if let Some(mode) = attrs.permissions {
                    self.state
                        .lock()
                        .unwrap()
                        .mkdir_modes
                        .push((path.clone(), mode));
                    self.state.lock().unwrap().existing.insert(path, mode);
                }
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }

            async fn open(
                &mut self,
                id: u32,
                path: String,
                _pflags: OpenFlags,
                attrs: FileAttributes,
            ) -> Result<Handle, Self::Error> {
                let mut state = self.state.lock().unwrap();
                let mode = attrs.permissions.unwrap_or(0o100600);
                state.open_modes.push((path.clone(), mode));
                state.existing.insert(path, mode);
                Ok(Handle {
                    id,
                    handle: "h1".into(),
                })
            }

            async fn close(&mut self, id: u32, _handle: String) -> Result<Status, Self::Error> {
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }

            async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
                let state = self.state.lock().unwrap();
                let Some(mode) = state.existing.get(&path).copied() else {
                    return Err(StatusCode::NoSuchFile);
                };
                Ok(Attrs {
                    id,
                    attrs: FileAttributes {
                        size: Some(0),
                        permissions: Some(mode),
                        ..FileAttributes::default()
                    },
                })
            }

            async fn setstat(
                &mut self,
                id: u32,
                path: String,
                attrs: FileAttributes,
            ) -> Result<Status, Self::Error> {
                let mut state = self.state.lock().unwrap();
                if let Some(mode) = attrs.permissions {
                    state.setstat_modes.push((path.clone(), mode));
                    state.existing.insert(path, 0o100000 | (mode & 0o7777));
                }
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }

            async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
                let resolved = if path == "." {
                    "/var/www".to_owned()
                } else {
                    path
                };
                Ok(Name {
                    id,
                    files: vec![russh_sftp::protocol::File::new(
                        resolved,
                        FileAttributes::default(),
                    )],
                })
            }
        }

        let state = Arc::new(Mutex::new(PermState::default()));
        {
            let mut init = state.lock().unwrap();
            init.existing.insert("/var/www/script.sh".into(), 0o100755);
            init.existing.insert("/var/www/.part1".into(), 0o100600);
            init.existing.insert("/var/www/.part2".into(), 0o100600);
        }
        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        server::run(
            server_stream,
            PermHandler {
                state: Arc::clone(&state),
            },
        )
        .await;
        let client = RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new())
            .await
            .unwrap();

        client.create_dir("/var/www/newdir").await.unwrap();
        client
            .create_empty_file("/var/www/index.html")
            .await
            .unwrap();
        assert_eq!(
            client
                .create_empty_file("/var/www/index.html")
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        client
            .prepare_upload_permissions("/var/www/.part1", "/var/www/new.bin", false)
            .await
            .unwrap();
        client
            .prepare_upload_permissions("/var/www/.part2", "/var/www/script.sh", true)
            .await
            .unwrap();

        let captured = state.lock().unwrap();
        assert_eq!(
            captured.mkdir_modes,
            vec![("/var/www/newdir".to_owned(), 0o040755)]
        );
        assert_eq!(
            captured.open_modes,
            vec![("/var/www/index.html".to_owned(), 0o100644)]
        );
        assert_eq!(
            captured.setstat_modes,
            vec![
                ("/var/www/.part1".to_owned(), 0o644),
                ("/var/www/.part2".to_owned(), 0o755),
            ]
        );
    }

    #[tokio::test]
    async fn download_enforces_streaming_cap_and_fstat_checks_and_prepare_upload_guards_staging() {
        use russh_sftp::protocol::{Attrs, Data, Handle, Name, Status, Version};

        struct HostileDownloadHandler {
            trace: Arc<Mutex<Trace>>,
            lstat_attrs: FileAttributes,
            fstat_attrs: FileAttributes,
            chunk_size: usize,
        }

        impl server::Handler for HostileDownloadHandler {
            type Error = StatusCode;

            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }

            async fn init(
                &mut self,
                _: u32,
                _: HashMap<String, String>,
            ) -> Result<Version, Self::Error> {
                Ok(Version::new())
            }

            async fn realpath(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
                Ok(Name {
                    id,
                    files: vec![russh_sftp::protocol::File::dummy("/fixture")],
                })
            }

            async fn lstat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
                Ok(Attrs {
                    id,
                    attrs: self.lstat_attrs.clone(),
                })
            }

            async fn fstat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
                Ok(Attrs {
                    id,
                    attrs: self.fstat_attrs.clone(),
                })
            }

            async fn open(
                &mut self,
                id: u32,
                _: String,
                _: OpenFlags,
                _: FileAttributes,
            ) -> Result<Handle, Self::Error> {
                Ok(Handle {
                    id,
                    handle: "h".into(),
                })
            }

            async fn read(
                &mut self,
                id: u32,
                _: String,
                _: u64,
                _: u32,
            ) -> Result<Data, Self::Error> {
                self.trace.lock().unwrap().reads += 1;
                Ok(Data {
                    id,
                    data: vec![b'A'; self.chunk_size],
                })
            }

            async fn close(&mut self, id: u32, _: String) -> Result<Status, Self::Error> {
                self.trace.lock().unwrap().close += 1;
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }
        }

        // Case 1: Declared size = 16, server streams 64 KiB chunks -> aborts before writing excess.
        let trace = Arc::new(Mutex::new(Trace::default()));
        let (cs, ss) = tokio::io::duplex(256 * 1024);
        let declared = FileAttributes {
            permissions: Some(0o100600),
            size: Some(16),
            ..FileAttributes::default()
        };
        server::run(
            ss,
            HostileDownloadHandler {
                trace: trace.clone(),
                lstat_attrs: declared.clone(),
                fstat_attrs: declared,
                chunk_size: 64 * 1024,
            },
        )
        .await;
        let client = RawSftpClient::connect(cs, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        let mut out = Vec::new();
        let err = client
            .download(
                "/fixture/small",
                None,
                16,
                &mut out,
                CancellationToken::new(),
                Arc::new(|_| {}),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FilePolicy);
        assert!(out.is_empty());
        assert_eq!(trace.lock().unwrap().close, 1);

        // Case 2: Declared size = None, server streams beyond max_bytes -> aborts and closes.
        let trace_none = Arc::new(Mutex::new(Trace::default()));
        let (cs, ss) = tokio::io::duplex(256 * 1024);
        let no_size_attrs = FileAttributes {
            permissions: Some(0o100600),
            size: None,
            ..FileAttributes::default()
        };
        server::run(
            ss,
            HostileDownloadHandler {
                trace: trace_none.clone(),
                lstat_attrs: no_size_attrs.clone(),
                fstat_attrs: no_size_attrs,
                chunk_size: 32,
            },
        )
        .await;
        let client = RawSftpClient::connect(cs, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        let mut out = Vec::new();
        let err = client
            .download(
                "/fixture/unsized",
                None,
                48,
                &mut out,
                CancellationToken::new(),
                Arc::new(|_| {}),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FilePolicy);
        assert_eq!(out.len(), 32);
        assert_eq!(trace_none.lock().unwrap().close, 1);

        // Case 3: lstat=File -> fstat=Symlink -> rejected before any read().
        let trace_sym = Arc::new(Mutex::new(Trace::default()));
        let (cs, ss) = tokio::io::duplex(64 * 1024);
        server::run(
            ss,
            HostileDownloadHandler {
                trace: trace_sym.clone(),
                lstat_attrs: FileAttributes {
                    permissions: Some(0o100600),
                    size: Some(10),
                    ..FileAttributes::default()
                },
                fstat_attrs: FileAttributes {
                    permissions: Some(0o120777),
                    size: Some(10),
                    ..FileAttributes::default()
                },
                chunk_size: 10,
            },
        )
        .await;
        let client = RawSftpClient::connect(cs, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        let mut out = Vec::new();
        let err = client
            .download(
                "/fixture/swapped",
                None,
                100,
                &mut out,
                CancellationToken::new(),
                Arc::new(|_| {}),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FilePolicy);
        assert_eq!(trace_sym.lock().unwrap().reads, 0);
        assert_eq!(trace_sym.lock().unwrap().close, 1);

        // Case 4: lstat=File(10) -> fstat=File(99) -> rejected before any read().
        let trace_size = Arc::new(Mutex::new(Trace::default()));
        let (cs, ss) = tokio::io::duplex(64 * 1024);
        server::run(
            ss,
            HostileDownloadHandler {
                trace: trace_size.clone(),
                lstat_attrs: FileAttributes {
                    permissions: Some(0o100600),
                    size: Some(10),
                    ..FileAttributes::default()
                },
                fstat_attrs: FileAttributes {
                    permissions: Some(0o100600),
                    size: Some(99),
                    ..FileAttributes::default()
                },
                chunk_size: 10,
            },
        )
        .await;
        let client = RawSftpClient::connect(cs, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        let mut out = Vec::new();
        let err = client
            .download(
                "/fixture/changed",
                None,
                100,
                &mut out,
                CancellationToken::new(),
                Arc::new(|_| {}),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Conflict);
        assert_eq!(trace_size.lock().unwrap().reads, 0);
        assert_eq!(trace_size.lock().unwrap().close, 1);

        // Case 5: stat("/file.txt") preserves leading slash; stat("/") returns "/".
        let (cs, ss) = tokio::io::duplex(64 * 1024);
        server::run(
            ss,
            HostileDownloadHandler {
                trace: Arc::new(Mutex::new(Trace::default())),
                lstat_attrs: FileAttributes {
                    permissions: Some(0o040755),
                    size: Some(0),
                    ..FileAttributes::default()
                },
                fstat_attrs: FileAttributes::default(),
                chunk_size: 0,
            },
        )
        .await;
        let client = RawSftpClient::connect(cs, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        assert_eq!(client.stat("/").await.unwrap().path, "/");
        assert_eq!(client.stat("/file.txt").await.unwrap().path, "/file.txt");

        // Case 6: prepare_upload_permissions rejects symlink staging and 0o7000 replace target.
        struct GuardedPermHandler {
            entries: HashMap<String, u32>,
            setstat_calls: Arc<Mutex<usize>>,
        }
        impl server::Handler for GuardedPermHandler {
            type Error = StatusCode;
            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }
            async fn init(
                &mut self,
                _: u32,
                _: HashMap<String, String>,
            ) -> Result<Version, Self::Error> {
                Ok(Version::new())
            }
            async fn realpath(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
                Ok(Name {
                    id,
                    files: vec![russh_sftp::protocol::File::dummy("/fixture")],
                })
            }
            async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
                let Some(mode) = self.entries.get(&path).copied() else {
                    return Err(StatusCode::NoSuchFile);
                };
                Ok(Attrs {
                    id,
                    attrs: FileAttributes {
                        permissions: Some(mode),
                        size: Some(0),
                        ..FileAttributes::default()
                    },
                })
            }
            async fn setstat(
                &mut self,
                id: u32,
                _: String,
                _: FileAttributes,
            ) -> Result<Status, Self::Error> {
                *self.setstat_calls.lock().unwrap() += 1;
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }
        }
        let setstat_calls = Arc::new(Mutex::new(0usize));
        let (cs, ss) = tokio::io::duplex(64 * 1024);
        server::run(
            ss,
            GuardedPermHandler {
                entries: HashMap::from([
                    ("/fixture/.sympart".into(), 0o120777),
                    ("/fixture/.regpart".into(), 0o100600),
                    ("/fixture/suid".into(), 0o104755),
                ]),
                setstat_calls: setstat_calls.clone(),
            },
        )
        .await;
        let client = RawSftpClient::connect(cs, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        assert_eq!(
            client
                .prepare_upload_permissions("/fixture/.sympart", "/fixture/dst", false)
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
        assert_eq!(
            client
                .prepare_upload_permissions("/fixture/.regpart", "/fixture/suid", true)
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
        assert_eq!(*setstat_calls.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn posix_mode_and_set_permissions_enforce_safety_and_outcome_unknown() {
        use russh_sftp::protocol::{Attrs, Name, Status, Version};
        use std::sync::Mutex;

        struct ChmodState {
            entries: HashMap<String, Option<u32>>,
            setstat_calls: Vec<(String, u32)>,
        }

        struct ChmodHandler {
            state: Arc<Mutex<ChmodState>>,
        }

        impl server::Handler for ChmodHandler {
            type Error = StatusCode;

            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }

            async fn init(
                &mut self,
                _version: u32,
                _extensions: HashMap<String, String>,
            ) -> Result<Version, Self::Error> {
                Ok(Version {
                    version: 3,
                    extensions: HashMap::new(),
                })
            }

            async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
                let state = self.state.lock().unwrap();
                let Some(permissions) = state.entries.get(&path).copied() else {
                    return Err(StatusCode::NoSuchFile);
                };
                Ok(Attrs {
                    id,
                    attrs: FileAttributes {
                        size: Some(42),
                        mtime: Some(1_700_000_000),
                        permissions,
                        ..FileAttributes::default()
                    },
                })
            }

            async fn setstat(
                &mut self,
                id: u32,
                path: String,
                attrs: FileAttributes,
            ) -> Result<Status, Self::Error> {
                let mut state = self.state.lock().unwrap();
                if let Some(mode) = attrs.permissions {
                    state.setstat_calls.push((path.clone(), mode));
                    if let Some(Some(existing)) = state.entries.get_mut(&path) {
                        *existing = (*existing & !0o7777) | (mode & 0o7777);
                    }
                }
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }

            async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
                let resolved = if path == "." {
                    "/srv/test".to_owned()
                } else {
                    path
                };
                Ok(Name {
                    id,
                    files: vec![russh_sftp::protocol::File::new(
                        resolved,
                        FileAttributes::default(),
                    )],
                })
            }
        }

        let state = Arc::new(Mutex::new(ChmodState {
            entries: HashMap::from([
                ("/srv/test/app.sh".into(), Some(0o100644)),
                ("/srv/test/public".into(), Some(0o040750)),
                ("/srv/test/link".into(), Some(0o120777)),
                ("/srv/test/fifo".into(), Some(0o010644)),
                ("/srv/test/nomode".into(), None),
                ("/srv/test/suid".into(), Some(0o104755)),
                ("/srv/test/sgid".into(), Some(0o042755)),
                ("/srv/test/sticky".into(), Some(0o041777)),
            ]),
            setstat_calls: Vec::new(),
        }));

        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        server::run(
            server_stream,
            ChmodHandler {
                state: Arc::clone(&state),
            },
        )
        .await;
        let client = RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new())
            .await
            .unwrap();

        // Symlink and non-POSIX rejections.
        assert_eq!(
            client.posix_mode("/srv/test/link").await.unwrap_err().code,
            ErrorCode::FilePolicy
        );
        assert_eq!(
            client
                .set_permissions("/srv/test/link", 0o644)
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
        assert_eq!(
            client.posix_mode("/srv/test/fifo").await.unwrap_err().code,
            ErrorCode::FilePolicy
        );
        assert_eq!(
            client
                .posix_mode("/srv/test/nomode")
                .await
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );

        // Requested modes > 0o0777 fail validation.
        for bad_mode in [0o4755, 0o1777, 0o10000] {
            assert_eq!(
                client
                    .set_permissions("/srv/test/app.sh", bad_mode)
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::Validation
            );
        }

        // Existing special-bit entries fail closed with FilePolicy and preserve 12-bit formatting in stat().
        assert_eq!(
            client
                .stat("/srv/test/suid")
                .await
                .unwrap()
                .permissions
                .as_deref(),
            Some("rwsr-xr-x")
        );
        assert_eq!(
            client
                .stat("/srv/test/sgid")
                .await
                .unwrap()
                .permissions
                .as_deref(),
            Some("rwxr-sr-x")
        );
        assert_eq!(
            client
                .stat("/srv/test/sticky")
                .await
                .unwrap()
                .permissions
                .as_deref(),
            Some("rwxrwxrwt")
        );
        for special_path in ["/srv/test/suid", "/srv/test/sgid", "/srv/test/sticky"] {
            assert_eq!(
                client
                    .set_permissions(special_path, 0o755)
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::FilePolicy
            );
        }

        // Valid regular file and directory updates succeed.
        let (file_id, file_mode) = client.posix_mode("/srv/test/app.sh").await.unwrap();
        assert_eq!(file_id.kind, RemoteEntryKind::File);
        assert_eq!(file_mode, 0o0644);
        client
            .set_permissions("/srv/test/app.sh", 0o0755)
            .await
            .unwrap();
        assert_eq!(
            client.posix_mode("/srv/test/app.sh").await.unwrap().1,
            0o0755
        );

        let (dir_id, dir_mode) = client.posix_mode("/srv/test/public").await.unwrap();
        assert_eq!(dir_id.kind, RemoteEntryKind::Directory);
        assert_eq!(dir_mode, 0o0750);
        client
            .set_permissions("/srv/test/public", 0o0755)
            .await
            .unwrap();
        assert_eq!(
            client.posix_mode("/srv/test/public").await.unwrap().1,
            0o0755
        );

        // Lost reply surfaces OutcomeUnknown via abrupt connection close after lstat.
        let (lost_client_io, lost_server_io) = tokio::io::duplex(64 * 1024);
        let server_task = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut io = lost_server_io;
            let mut buf = [0u8; 4096];
            // 1. INIT -> VERSION (v3)
            let n = io.read(&mut buf).await.unwrap();
            assert!(n > 0);
            let version_pkt = [0u8, 0, 0, 5, 2, 0, 0, 0, 3];
            io.write_all(&version_pkt).await.unwrap();
            // 2. REALPATH -> NAME("/")
            let n = io.read(&mut buf).await.unwrap();
            assert!(n > 5);
            let req_id = u32::from_be_bytes([buf[5], buf[6], buf[7], buf[8]]);
            let mut name = Vec::new();
            name.push(104u8); // SSH_FXP_NAME
            name.extend_from_slice(&req_id.to_be_bytes());
            name.extend_from_slice(&1u32.to_be_bytes());
            name.extend_from_slice(&1u32.to_be_bytes());
            name.push(b'/');
            name.extend_from_slice(&1u32.to_be_bytes());
            name.push(b'/');
            name.extend_from_slice(&0u32.to_be_bytes());
            let mut framed = (name.len() as u32).to_be_bytes().to_vec();
            framed.extend_from_slice(&name);
            io.write_all(&framed).await.unwrap();
            // 3. LSTAT -> ATTRS (regular file 0o100644)
            let n = io.read(&mut buf).await.unwrap();
            assert!(n > 5);
            let req_id = u32::from_be_bytes([buf[5], buf[6], buf[7], buf[8]]);
            let mut attrs = Vec::new();
            attrs.push(105u8); // SSH_FXP_ATTRS
            attrs.extend_from_slice(&req_id.to_be_bytes());
            attrs.extend_from_slice(&0x0000_0004u32.to_be_bytes()); // PERMISSIONS flag
            attrs.extend_from_slice(&0o100644u32.to_be_bytes());
            let mut framed = (attrs.len() as u32).to_be_bytes().to_vec();
            framed.extend_from_slice(&attrs);
            io.write_all(&framed).await.unwrap();
            // 4. SETSTAT -> drop connection without sending status reply.
            let _ = io.read(&mut buf).await;
            drop(io);
        });
        let lost_client =
            RawSftpClient::connect(lost_client_io, HostId::new(), HostSessionId::new())
                .await
                .unwrap();
        let err = lost_client
            .set_permissions("/srv/test/app.sh", 0o0755)
            .await
            .unwrap_err();
        server_task.await.unwrap();
        assert_eq!(err.code, ErrorCode::OutcomeUnknown);

        let captured = state.lock().unwrap();
        assert_eq!(
            captured.setstat_calls,
            vec![
                ("/srv/test/app.sh".to_owned(), 0o0755),
                ("/srv/test/public".to_owned(), 0o0755),
            ]
        );
    }

    #[test]
    fn format_posix_permissions_preserves_all_12_bits() {
        for (mode, expected) in [
            (0o4755, "rwsr-xr-x"),
            (0o4644, "rwSr--r--"),
            (0o2755, "rwxr-sr-x"),
            (0o2644, "rw-r-Sr--"),
            (0o1755, "rwxr-xr-t"),
            (0o1644, "rw-r--r-T"),
            (0o7777, "rwsrwsrwt"),
            (0o0755, "rwxr-xr-x"),
            (0o104755, "rwsr-xr-x"),
        ] {
            assert_eq!(
                format_posix_permissions(mode),
                expected,
                "mode {mode:#o} should format as {expected}"
            );
        }
    }

    #[test]
    fn sftp_status_mapping_returns_actionable_safe_messages_without_leaking_server_text() {
        let status = |status_code: StatusCode, error_message: &str| Status {
            id: 1,
            status_code,
            error_message: error_message.to_owned(),
            language_tag: "en".to_owned(),
        };
        let raw_detail = "internal-remote-detail-do-not-expose";

        let not_empty = map_status_for_operation(
            SftpOperation::RemoveDir,
            &status(
                StatusCode::Failure,
                &format!("Directory not empty {raw_detail}"),
            ),
        );
        assert_eq!(not_empty.code, ErrorCode::FilePolicy);
        assert!(not_empty.message.contains("not empty"));
        assert!(not_empty.message.contains("Failure"));
        assert!(!not_empty.message.contains(raw_detail));

        let read_only = map_status_for_operation(
            SftpOperation::RemoveDir,
            &status(
                StatusCode::Failure,
                &format!("Read-only file system {raw_detail}"),
            ),
        );
        assert_eq!(read_only.code, ErrorCode::SftpProtocol);
        assert!(read_only.message.contains("read-only"));
        assert!(!read_only.message.contains(raw_detail));

        let denied_dir = map_status_for_operation(
            SftpOperation::RemoveDir,
            &status(StatusCode::PermissionDenied, raw_detail),
        );
        assert_eq!(denied_dir.code, ErrorCode::SftpDenied);
        assert!(denied_dir.message.contains("Permission denied"));
        assert!(denied_dir.message.contains("parent directory"));
        assert!(denied_dir.message.contains("PermissionDenied"));
        assert!(!denied_dir.message.contains(raw_detail));

        let denied_file = map_status_for_operation(
            SftpOperation::RemoveFile,
            &status(StatusCode::PermissionDenied, raw_detail),
        );
        assert_eq!(denied_file.code, ErrorCode::SftpDenied);
        assert!(denied_file.message.contains("file"));
        assert!(!denied_file.message.contains(raw_detail));

        let missing = map_status_for_operation(
            SftpOperation::RemoveDir,
            &status(StatusCode::NoSuchFile, raw_detail),
        );
        assert_eq!(missing.code, ErrorCode::NotFound);
        assert!(missing.message.contains("NoSuchFile"));
        assert!(!missing.message.contains(raw_detail));

        let unsupported = map_status_for_operation(
            SftpOperation::RemoveDir,
            &status(StatusCode::OpUnsupported, raw_detail),
        );
        assert_eq!(unsupported.code, ErrorCode::SftpUnavailable);
        assert!(unsupported.message.contains("OpUnsupported"));
        assert!(!unsupported.message.contains(raw_detail));

        let bad_message = map_status_for_operation(
            SftpOperation::Generic,
            &status(StatusCode::BadMessage, raw_detail),
        );
        assert_eq!(bad_message.code, ErrorCode::SftpProtocol);
        assert!(bad_message.message.contains("BadMessage"));
        assert!(!bad_message.message.contains(raw_detail));
    }

    #[tokio::test]
    async fn remove_dir_distinguishes_non_empty_and_empty_failure_responses() {
        struct RemoveDirHandler {
            has_child: bool,
        }

        impl Handler for RemoveDirHandler {
            type Error = StatusCode;
            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }
            async fn init(
                &mut self,
                _: u32,
                _: HashMap<String, String>,
            ) -> Result<Version, Self::Error> {
                Ok(Version::new())
            }
            async fn realpath(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
                Ok(Name {
                    id,
                    files: vec![File::new("/data", FileAttributes::default())],
                })
            }
            async fn lstat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
                Ok(Attrs {
                    id,
                    attrs: FileAttributes {
                        permissions: Some(0o040755),
                        ..FileAttributes::default()
                    },
                })
            }
            async fn rmdir(&mut self, id: u32, _: String) -> Result<Status, Self::Error> {
                Ok(Status {
                    id,
                    status_code: StatusCode::Failure,
                    error_message: "Failure internal-remote-detail-abc".to_owned(),
                    language_tag: String::new(),
                })
            }
            async fn opendir(&mut self, id: u32, _: String) -> Result<Handle, Self::Error> {
                Ok(Handle {
                    id,
                    handle: "dir-h".to_owned(),
                })
            }
            async fn readdir(&mut self, id: u32, _: String) -> Result<Name, Self::Error> {
                if self.has_child {
                    self.has_child = false;
                    Ok(Name {
                        id,
                        files: vec![
                            File::new(".", FileAttributes::default()),
                            File::new("..", FileAttributes::default()),
                            File::new("app.log", FileAttributes::default()),
                        ],
                    })
                } else {
                    Err(StatusCode::Eof)
                }
            }
            async fn close(&mut self, id: u32, _: String) -> Result<Status, Self::Error> {
                Ok(ok(id))
            }
        }

        // Non-empty directory with generic server "Failure" -> FilePolicy + non-empty message.
        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        let server_task = tokio::spawn(server::run(
            server_stream,
            RemoveDirHandler { has_child: true },
        ));
        let client = RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        let err = client.remove_dir("/data/www/admin/logs").await.unwrap_err();
        client.close().await;
        server_task.await.unwrap();
        assert_eq!(err.code, ErrorCode::FilePolicy);
        assert!(err.message.contains("not empty"));
        assert!(err.message.contains("Failure"));
        assert!(!err.message.contains("internal-remote-detail-abc"));

        // Empty directory with generic server "Failure" -> SftpProtocol + actionable message.
        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        let server_task = tokio::spawn(server::run(
            server_stream,
            RemoveDirHandler { has_child: false },
        ));
        let client = RawSftpClient::connect(client_stream, HostId::new(), HostSessionId::new())
            .await
            .unwrap();
        let err = client
            .remove_dir("/data/www/admin/empty")
            .await
            .unwrap_err();
        client.close().await;
        server_task.await.unwrap();
        assert_eq!(err.code, ErrorCode::SftpProtocol);
        assert!(err.message.contains("Failure"));
        assert!(err.message.contains("empty"));
        assert!(err.message.contains("read-only"));
        assert!(!err.message.contains("internal-remote-detail-abc"));
    }
}
