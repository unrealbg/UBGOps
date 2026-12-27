use super::*;
use std::sync::Arc;
use ubgops_sftp::{LocalDirectory, LocalItem, MutationSpec, SftpClient};

pub(crate) fn file_operation_audit_kind(kind: FileOperationKind) -> &'static str {
    match kind {
        FileOperationKind::EditText => "file.editor_save.accepted",
        FileOperationKind::CreateDirectory => "file.create_directory",
        FileOperationKind::CreateFile => "file.create_file",
        FileOperationKind::Upload | FileOperationKind::Download => "file.transfer.accepted",
        FileOperationKind::UploadTree => "file.upload_tree",
        FileOperationKind::DownloadTree => "file.download_tree",
        FileOperationKind::Rename => "file.rename",
        FileOperationKind::Delete => "file.delete",
        FileOperationKind::SetPermissions => "file.set_permissions",
    }
}

impl Application {
    pub async fn open_sftp(&self, host_id: HostId) -> Result<SftpSessionInfo, AppError> {
        self.repository.get(host_id)?;
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let slot = self.slot(host_id).await;
        let (transport, connection_id, generation) = {
            let data = slot.data.lock().await;
            if data.view.state != ConnectionState::Connected {
                return Err(AppError::new(
                    ErrorCode::SftpUnavailable,
                    "Connect this host before opening Files.",
                ));
            }
            (
                data.transport.clone().ok_or_else(|| {
                    AppError::new(ErrorCode::Connection, "The SSH session is unavailable.")
                })?,
                data.connection_id.ok_or_else(|| {
                    AppError::new(
                        ErrorCode::Connection,
                        "The SSH session identity is unavailable.",
                    )
                })?,
                data.generation,
            )
        };
        {
            let mut data = slot.data.lock().await;
            let sessions = self.sftp_sessions.lock().await;
            if let Some(existing) = sessions.get(&host_id).cloned()
                && existing.info().host_session_id == connection_id
                && !existing.is_retired()
                && data.view.state == ConnectionState::Connected
                && data.connection_id == Some(connection_id)
            {
                let mut info = existing.info();
                let desired = SftpChannelObservation::active(info.id);
                if data.view.sftp_channel != desired || data.view.observation_revision == 0 {
                    data.view.sftp_channel = desired;
                    data.view.observation_revision = self.next_observation_revision()?;
                }
                info.observation_revision = data.view.observation_revision;
                return Ok(info);
            }
        }
        let client = transport.open_sftp(host_id, connection_id).await?;
        let (old, old_receivers, rev) = {
            let mut data = slot.data.lock().await;
            if data.generation != generation
                || data.connection_id != Some(connection_id)
                || data.view.state != ConnectionState::Connected
            {
                drop(data);
                client.close().await;
                return Err(cancelled());
            }
            let mut sessions = self.sftp_sessions.lock().await;
            let old = sessions.insert(host_id, client.clone());
            let receivers = old
                .as_ref()
                .map(|prev| self.read_only_ops.cancel_sftp_channel(prev.info().id))
                .unwrap_or_default();
            let rev = self.next_observation_revision()?;
            data.view.observation_revision = rev;
            data.view.sftp_channel = SftpChannelObservation::active(client.info().id);
            (old, receivers, rev)
        };
        if let Some(old) = old {
            old.close().await;
            let _ = crate::application::readonly_ops::ReadOnlyOpenSupervisor::quiesce(
                old_receivers,
                std::time::Duration::from_secs(5),
            )
            .await;
        }
        let mut info = client.info();
        info.observation_revision = rev;
        Ok(info)
    }

    pub async fn list_remote_directory(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        path: String,
    ) -> Result<DirectoryListing, AppError> {
        self.owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?
            .list(&path, CancellationToken::new())
            .await
    }

    pub async fn remote_properties(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        path: String,
    ) -> Result<RemoteEntry, AppError> {
        self.owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?
            .stat(&path)
            .await
    }

    pub async fn open_remote_text_file(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        path: String,
    ) -> Result<ubgops_model::RemoteTextDocument, AppError> {
        let gate = self.sftp_lifecycle_gate(host_id).await;
        let _guard = gate.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        if self.file_plans.has_active_editor_document(
            host_id,
            host_session_id,
            sftp_session_id,
            &path,
        )? || self.transfers.has_active_editor_save(
            host_id,
            host_session_id,
            sftp_session_id,
            &path,
        ) {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "An active editor authority or in-flight save already exists for this file in this SFTP session.",
            ));
        }
        let before = client.editor_revision(&path).await?;
        let bytes = client.read_editor_bytes(&path).await?;
        let after = client.editor_revision(&path).await?;
        if before != after || before.identity.size != Some(bytes.len() as u64) {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote text file changed while opening.",
            ));
        }
        let (text, newline, bom) = ubgops_sftp::decode_text(&bytes)?;
        let content_sha256 = ubgops_sftp::content_sha256_hex(&bytes);
        let id = self.file_plans.register_editor_document(
            client.as_ref(),
            path.clone(),
            before,
            &bytes,
            newline,
            bom,
        )?;
        Ok(ubgops_model::RemoteTextDocument {
            id,
            host_id,
            host_session_id,
            sftp_session_id,
            path,
            text,
            original_bytes: bytes.len() as u32,
            newline,
            bom,
            max_bytes: ubgops_model::MAX_REMOTE_EDITOR_BYTES as u32,
            content_sha256: Some(content_sha256),
        })
    }

    pub fn read_only_open_metrics(&self) -> crate::application::ReadOnlyOpenMetrics {
        self.read_only_ops.metrics()
    }

    pub async fn open_remote_readonly_document(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        request_id: ReadOnlyDocumentId,
        path: String,
    ) -> Result<RemoteReadOnlyDocument, AppError> {
        #[cfg(test)]
        self.read_only_ops.wait_before_register().await;

        let cancel = CancellationToken::new();
        let key = (host_id, host_session_id, sftp_session_id, request_id);
        let (done_tx, done_rx) = tokio::sync::watch::channel(false);

        // Linearizable critical section (strict lock order: slot.data -> sftp_sessions -> read_only_ops):
        // validates live session & non-retired SFTP channel, acquires global permit, and registers op_id
        // atomically without any FIFO tombstone race or permit leak.
        let (client, op_id, permit) = {
            if self.read_only_ops.is_shutdown() {
                return Err(AppError::new(
                    ErrorCode::Cancelled,
                    "UBGOps is shutting down.",
                ));
            }
            let slot = self.slot(host_id).await;
            let mut data = slot.data.lock().await;
            if data.view.state != ConnectionState::Connected {
                return Err(AppError::new(
                    ErrorCode::Cancelled,
                    "The SSH connection for this file operation has disconnected.",
                ));
            }
            if data.connection_id != Some(host_session_id) {
                return Err(AppError::new(
                    ErrorCode::Connection,
                    "This file operation belongs to an old SSH connection.",
                ));
            }
            let mut sessions = self.sftp_sessions.lock().await;
            let Some(client) = sessions.get(&host_id).cloned() else {
                if self.read_only_ops.is_sftp_sealed_channel(sftp_session_id) {
                    return Err(AppError::new(
                        ErrorCode::SftpUnavailable,
                        "The SFTP channel was retired after an unresolved operation; reopen Files to start a fresh SFTP session.",
                    ));
                }
                return Err(AppError::new(
                    ErrorCode::SftpUnavailable,
                    "Open the Files workspace again to start SFTP.",
                ));
            };
            if client.info().id != sftp_session_id
                || client.info().host_session_id != host_session_id
            {
                if self.read_only_ops.is_sftp_sealed_channel(sftp_session_id) {
                    return Err(AppError::new(
                        ErrorCode::SftpUnavailable,
                        "The SFTP channel was retired after an unresolved operation; reopen Files to start a fresh SFTP session.",
                    ));
                }
                return Err(AppError::new(
                    ErrorCode::Policy,
                    "This file operation belongs to an old SFTP session.",
                ));
            }
            if client.is_retired() {
                self.read_only_ops.cancel_sftp_channel(sftp_session_id);
                if sessions
                    .get(&host_id)
                    .is_some_and(|session| session.info().id == sftp_session_id)
                {
                    sessions.remove(&host_id);
                }
                if data.connection_id == Some(host_session_id) {
                    data.view.sftp_channel = SftpChannelObservation::retired(Some(sftp_session_id));
                    data.view.observation_revision = self.next_observation_revision()?;
                }
                return Err(AppError::new(
                    ErrorCode::SftpUnavailable,
                    "The SFTP channel was retired after an unresolved operation; reopen Files to start a fresh SFTP session.",
                ));
            }
            let (op_id, permit) = self.read_only_ops.try_admit(key, cancel.clone(), done_rx)?;
            (client, op_id, permit)
        };

        let supervisor_state = self.read_only_ops.state_arc();
        let mut caller_guard = crate::application::readonly_ops::CallerDropGuard::new(
            Arc::clone(&supervisor_state),
            key,
            op_id,
            cancel.clone(),
        );
        let (result_tx, mut result_rx) =
            tokio::sync::oneshot::channel::<Result<ubgops_sftp::ReadOnlyFileBytes, AppError>>();
        let task_client = Arc::clone(&client);
        let task_path = path.clone();
        let task_cancel = cancel.clone();
        let task_sessions = Arc::clone(&self.sftp_sessions);
        let task_state = Arc::clone(&supervisor_state);
        let task_ops = self.read_only_ops.clone();
        tokio::spawn(async move {
            let raw_res = {
                let _guard = crate::application::readonly_ops::SupervisedTaskGuard::new(
                    Arc::clone(&task_state),
                    key,
                    op_id,
                    done_tx,
                    permit,
                );
                let raw_res = task_client
                    .read_only_file_bytes(&task_path, task_cancel.clone())
                    .await;
                if task_client.is_retired() {
                    task_ops.cancel_sftp_channel_except(sftp_session_id, Some(op_id));
                    let mut sessions = task_sessions.lock().await;
                    if sessions
                        .get(&host_id)
                        .is_some_and(|session| session.info().id == sftp_session_id)
                    {
                        sessions.remove(&host_id);
                    }
                    let mut state = task_state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.retired_channel_unknown_settlements += 1;
                } else if raw_res.is_err() && task_cancel.is_cancelled() {
                    let mut state = task_state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.confirmed_cleanups += 1;
                }
                raw_res
            };
            let _ = result_tx.send(raw_res);
        });

        let raw = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                caller_guard.disarm();
                return Err(AppError::new(
                    ErrorCode::Cancelled,
                    "Read-only file loading was cancelled.",
                ));
            }
            joined = &mut result_rx => {
                caller_guard.disarm();
                joined.map_err(|_| AppError::new(
                    ErrorCode::SftpProtocol,
                    "The read-only file loader stopped unexpectedly.",
                ))??
            }
        };
        let (text, newline, bom) = ubgops_sftp::decode_text(&raw.bytes)?;
        self.owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        if cancel.is_cancelled() {
            return Err(AppError::new(
                ErrorCode::Cancelled,
                "Read-only file loading was cancelled.",
            ));
        }
        Ok(RemoteReadOnlyDocument {
            id: ReadOnlyDocumentId::new(),
            host_id,
            host_session_id,
            sftp_session_id,
            display_name: ubgops_sftp::display_name(&path),
            path,
            text,
            original_bytes: raw.bytes.len() as u32,
            newline,
            bom,
            max_bytes: MAX_REMOTE_EDITOR_BYTES as u32,
            modified_at: raw.modified_at,
            permissions: raw.permissions,
        })
    }

    pub async fn cancel_remote_readonly_open(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        request_id: ReadOnlyDocumentId,
    ) -> Result<bool, AppError> {
        let key = (host_id, host_session_id, sftp_session_id, request_id);
        Ok(self.read_only_ops.cancel_by_key(key))
    }

    pub async fn plan_remote_text_save(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        document_id: ubgops_model::EditorDocumentId,
        text: String,
    ) -> Result<FileOperationPlan, AppError> {
        let gate = self.sftp_lifecycle_gate(host_id).await;
        let _guard = gate.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        self.file_plans
            .plan_editor_save(client, document_id, text)
            .await
    }

    pub fn discard_remote_text_document(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        document_id: ubgops_model::EditorDocumentId,
    ) -> Result<(), AppError> {
        self.file_plans.discard_editor_document(
            document_id,
            host_id,
            host_session_id,
            sftp_session_id,
        )
    }

    pub async fn plan_upload(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        sources: Vec<LocalItem>,
        remote_directory: String,
        policy: ConflictPolicy,
    ) -> Result<FileOperationPlan, AppError> {
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        self.file_plans
            .plan_upload(client, sources, &remote_directory, policy)
            .await
    }

    pub async fn plan_upload_tree(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        roots: Vec<ubgops_sftp::LocalUploadRoot>,
        remote_directory: String,
        policy: ConflictPolicy,
    ) -> Result<FileOperationPlan, AppError> {
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        self.file_plans
            .plan_upload_tree(
                client,
                roots,
                remote_directory,
                policy,
                CancellationToken::new(),
            )
            .await
    }

    pub async fn plan_download(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        remote_paths: Vec<String>,
        local_directory: LocalDirectory,
        policy: ConflictPolicy,
    ) -> Result<FileOperationPlan, AppError> {
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        ubgops_sftp::validate_local_directory_handle(&local_directory)?;
        let mut has_directory = false;
        for path in &remote_paths {
            if client.stat(path).await?.kind == RemoteEntryKind::Directory {
                has_directory = true;
                break;
            }
        }
        if has_directory {
            self.file_plans
                .plan_download_tree(
                    client,
                    remote_paths,
                    local_directory,
                    policy,
                    CancellationToken::new(),
                )
                .await
        } else {
            self.file_plans
                .plan_download(client, remote_paths, local_directory, policy)
                .await
        }
    }

    pub async fn plan_create_directory(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        parent: String,
        name: String,
    ) -> Result<FileOperationPlan, AppError> {
        ubgops_sftp::validate_child_name(&name)?;
        let path = ubgops_sftp::join_remote(&parent, &name)?;
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        if client.identity(&path).await?.is_some() {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote destination already exists.",
            ));
        }
        self.file_plans
            .plan_mutation(client, MutationSpec::CreateDirectory { path })
    }

    pub async fn plan_create_file(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        parent: String,
        name: String,
    ) -> Result<FileOperationPlan, AppError> {
        ubgops_sftp::validate_child_name(&name)?;
        let path = ubgops_sftp::join_remote(&parent, &name)?;
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        if client.identity(&path).await?.is_some() {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote destination already exists.",
            ));
        }
        self.file_plans
            .plan_mutation(client, MutationSpec::CreateFile { path })
    }

    pub async fn plan_rename(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        source: String,
        new_name: String,
    ) -> Result<FileOperationPlan, AppError> {
        ubgops_sftp::validate_child_name(&new_name)?;
        let destination =
            ubgops_sftp::join_remote(&ubgops_sftp::parent_remote(&source)?, &new_name)?;
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        let identity = client.identity(&source).await?.ok_or_else(|| {
            AppError::new(ErrorCode::NotFound, "The remote source no longer exists.")
        })?;
        if identity.kind != RemoteEntryKind::File
            || !client.info().extensions.iter().any(|extension| {
                extension.name == "hardlink@openssh.com" && extension.version == "1"
            })
        {
            return Err(AppError::new(
                ErrorCode::SftpUnavailable,
                "Safe no-clobber rename is available only for regular files when hardlink@openssh.com v1 is negotiated.",
            ));
        }
        if client.identity(&destination).await?.is_some() {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The remote destination already exists.",
            ));
        }
        self.file_plans.plan_mutation(
            client,
            MutationSpec::Rename {
                source,
                destination,
                expected_source: identity,
            },
        )
    }

    pub async fn plan_delete(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        path: String,
    ) -> Result<FileOperationPlan, AppError> {
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        let entry = client.stat(&path).await?;
        if matches!(
            entry.kind,
            RemoteEntryKind::Other | RemoteEntryKind::Unknown
        ) {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Special or unknown entries cannot be deleted.",
            ));
        }
        let expected = client.identity(&path).await?.ok_or_else(|| {
            AppError::new(ErrorCode::NotFound, "The remote entry no longer exists.")
        })?;
        self.file_plans.plan_mutation(
            client,
            MutationSpec::Delete {
                path,
                kind: entry.kind,
                expected,
            },
        )
    }

    pub async fn plan_set_permissions(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        path: String,
        mode: u32,
    ) -> Result<FileOperationPlan, AppError> {
        if mode > 0o0777 {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Permissions must be a standard POSIX mode between 0000 and 0777.",
            ));
        }
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let client = self
            .owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        let (expected, expected_mode) = client.posix_mode(&path).await?;
        if (expected_mode & 0o7000) != 0 {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Entries with setuid, setgid, or sticky bits cannot be edited here.",
            ));
        }
        self.file_plans.plan_mutation(
            client,
            MutationSpec::SetPermissions {
                path,
                expected,
                expected_mode,
                target_mode: mode,
            },
        )
    }

    pub async fn execute_file_plan(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        plan_id: FilePlanId,
    ) -> Result<FilePlanExecutionResult, AppError> {
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        self.owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        let plan = self
            .file_plans
            .consume(plan_id, host_id, host_session_id, sftp_session_id)?;
        let audit_kind = file_operation_audit_kind(plan.view.kind);
        let audit_risk = plan.view.risk;
        let started = Instant::now();
        let result = self.transfers.execute(plan).await;
        let audit_outcome = match &result {
            Ok(_) => AuditOutcome::Success,
            Err(error) => error_outcome(error),
        };
        let audit_status =
            self.record_with_risk_status(host_id, audit_kind, audit_risk, audit_outcome, started);
        result.map(|jobs| FilePlanExecutionResult { jobs, audit_status })
    }

    pub async fn discard_file_plan(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        plan_id: FilePlanId,
    ) -> Result<bool, AppError> {
        self.file_plans
            .discard(plan_id, host_id, host_session_id, sftp_session_id)
    }

    pub fn list_transfers(&self, host_id: Option<HostId>) -> Vec<TransferJob> {
        self.transfers.list(host_id)
    }
    pub async fn cancel_transfer(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        job_id: TransferJobId,
    ) -> Result<(), AppError> {
        self.owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        self.transfers
            .cancel(job_id, host_id, host_session_id, sftp_session_id)
    }
    pub async fn plan_retry_transfer(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
        job_id: TransferJobId,
    ) -> Result<FileOperationPlan, AppError> {
        self.owned_sftp(host_id, host_session_id, sftp_session_id)
            .await?;
        self.transfers
            .retry_plan(
                &self.file_plans,
                job_id,
                host_id,
                host_session_id,
                sftp_session_id,
            )
            .await
    }

    pub(crate) async fn close_sftp(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
    ) -> Result<(), AppError> {
        let startup = self.sftp_lifecycle_gate(host_id).await;
        let _startup_guard = startup.lock().await;
        let pending_receivers = self.read_only_ops.cancel_session(host_id, host_session_id);
        self.file_plans.revoke_session(host_id, host_session_id);
        self.transfers
            .quiesce_session(host_id, host_session_id)
            .await?;
        let session = {
            let slot = self.slot(host_id).await;
            let mut data = slot.data.lock().await;
            let mut sessions = self.sftp_sessions.lock().await;
            let removed = match sessions.get(&host_id) {
                Some(value) if value.info().host_session_id == host_session_id => {
                    sessions.remove(&host_id)
                }
                _ => None,
            };
            if let Some(ref removed_session) = removed {
                let sftp_id = removed_session.info().id;
                if data.connection_id == Some(host_session_id)
                    && data.view.state == ConnectionState::Connected
                {
                    data.view.sftp_channel = SftpChannelObservation::retired(Some(sftp_id));
                    data.view.observation_revision = self.next_observation_revision()?;
                }
            } else if data.connection_id == Some(host_session_id)
                && data.view.sftp_channel.state == SftpChannelState::Active
            {
                data.view.sftp_channel =
                    SftpChannelObservation::retired(data.view.sftp_channel.sftp_session_id);
                data.view.observation_revision = self.next_observation_revision()?;
            }
            removed
        };
        if let Some(session) = session {
            session.close().await;
        }
        crate::application::readonly_ops::ReadOnlyOpenSupervisor::quiesce(
            pending_receivers,
            std::time::Duration::from_secs(5),
        )
        .await?;
        Ok(())
    }

    pub async fn validate_sftp_session(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
    ) -> Result<(), AppError> {
        self.owned_sftp(host_id, host_session_id, sftp_session_id)
            .await
            .map(|_| ())
    }

    async fn sftp_lifecycle_gate(&self, host_id: HostId) -> Arc<tokio::sync::Mutex<()>> {
        self.sftp_startups
            .lock()
            .await
            .entry(host_id)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    async fn owned_sftp(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
        sftp_session_id: SftpSessionId,
    ) -> Result<Arc<dyn SftpClient>, AppError> {
        let slot = self.slot(host_id).await;
        {
            let data = slot.data.lock().await;
            if data.view.state != ConnectionState::Connected
                || data.connection_id != Some(host_session_id)
            {
                return Err(AppError::new(
                    ErrorCode::Connection,
                    "This file operation belongs to an old SSH connection.",
                ));
            }
        }
        let client = self
            .sftp_sessions
            .lock()
            .await
            .get(&host_id)
            .cloned()
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::SftpUnavailable,
                    "Open the Files workspace again to start SFTP.",
                )
            })?;
        if client.info().id != sftp_session_id || client.info().host_session_id != host_session_id {
            return Err(AppError::new(
                ErrorCode::Policy,
                "This file operation belongs to an old SFTP session.",
            ));
        }
        if client.is_retired() {
            let mut data = slot.data.lock().await;
            let mut sessions = self.sftp_sessions.lock().await;
            self.read_only_ops.seal_sftp_channel(sftp_session_id);
            if sessions
                .get(&host_id)
                .is_some_and(|session| session.info().id == sftp_session_id)
            {
                sessions.remove(&host_id);
            }
            if data.connection_id == Some(host_session_id) {
                data.view.sftp_channel = SftpChannelObservation::retired(Some(sftp_session_id));
                data.view.observation_revision = self.next_observation_revision()?;
            }
            return Err(AppError::new(
                ErrorCode::SftpUnavailable,
                "The SFTP channel was retired after an unresolved operation; reopen Files to start a fresh SFTP session.",
            ));
        }
        Ok(client)
    }
}
