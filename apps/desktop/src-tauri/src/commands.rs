use crate::editor_window::{
    DetachedEditorReadyAck, DetachedEditorStateEnvelope, EDITOR_WINDOW_INTENT_EVENT,
    EDITOR_WINDOW_LABEL, EDITOR_WINDOW_LIFECYCLE_EVENT, EDITOR_WINDOW_STATE_EVENT,
    EditorWindowCoordinator, EditorWindowLifecycleEvent, EditorWindowLifecycleKind,
    MAIN_WINDOW_LABEL, OpenDetachedEditorWindowRequest, OpenDetachedEditorWindowResult,
};
use crate::lifecycle::{LifecycleCoordinator, WindowCloseGuard};
use crate::local_access::LocalAccessService;
use crate::update_install;
use crate::updates::UpdateService;
use serde::Deserialize;
use tauri::{Emitter, Manager, State};
use ubgops_core::Application;
use ubgops_model::{
    AppError, AuthenticationMethod, ContainerSnapshot, DnsConfigurationSnapshot, ErrorCode, Host,
    HostDeleteResult, HostId, HostInput, HostKeyChallenge, HostKeyRotationPlan,
    HostKeyRotationPlanId, HostMonitorSample, HostSaveResult, HostSession, HostSessionId,
    ListeningPortSnapshot, NetworkRouteSnapshot, NetworkSnapshot, RemoteOperationPlanId,
    ServiceObservationId, ServiceReloadPlan, ServiceReloadResult, ServiceResetFailedPlan,
    ServiceResetFailedResult, ServiceSnapshot, ServiceStartPlan, ServiceStartResult,
    ServiceTryRestartPlan, ServiceTryRestartResult, SshEndpointTrust, SystemJournalSnapshot,
    TerminalOutputBatch, TerminalSession, TerminalSessionId, TerminalSize, UpdateAnnouncementId,
    UpdateOperationSnapshot, VerifiedArtifactId,
};
use ubgops_model::{
    ConflictPolicy, DirectoryListing, FileOperationPlan, FilePlanExecutionResult, FilePlanId,
    LocalGrantId, LocalSelectionGrant, PendingDropId, PrivateKeyImportGrant, ReadOnlyDocumentId,
    RemoteEntry, RemoteReadOnlyDocument, SftpSessionId, SftpSessionInfo, TransferJob,
    TransferJobId,
};
use ubgops_secrets::CredentialInput;

#[tauri::command]
pub async fn check_for_update(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    service: State<'_, UpdateService>,
) -> Result<UpdateOperationSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    service.check(&app).await
}

#[tauri::command]
pub fn get_update_state(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    service: State<'_, UpdateService>,
) -> Result<UpdateOperationSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    service.snapshot(app.package_info().version.to_string())
}

#[tauri::command]
pub async fn download_announced_update(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    service: State<'_, UpdateService>,
    announcement_id: UpdateAnnouncementId,
) -> Result<UpdateOperationSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    service
        .download(app.package_info().version.to_string(), announcement_id)
        .await
}

#[tauri::command]
pub async fn install_verified_update(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    service: State<'_, UpdateService>,
    verified_artifact_id: VerifiedArtifactId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    service.validate_install(verified_artifact_id)?;
    _permit.seal_and_drain_others().await?;
    let authority = service.consume_install(verified_artifact_id)?;
    update_install::finish_install(app, authority).await
}

const MAX_DOWNLOAD_SELECTION_PATHS: usize = 32;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanUploadRequest {
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    grant_id: LocalGrantId,
    remote_directory: String,
    conflict_policy: ConflictPolicy,
    #[serde(default)]
    retain_grant_on_conflict: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanDownloadRequest {
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    grant_id: LocalGrantId,
    remote_paths: Vec<String>,
    conflict_policy: ConflictPolicy,
    #[serde(default)]
    retain_grant_on_conflict: bool,
}

fn validate_download_request_paths(paths: &[String]) -> Result<(), AppError> {
    if paths.is_empty() || paths.len() > MAX_DOWNLOAD_SELECTION_PATHS {
        return Err(AppError::new(
            ErrorCode::Validation,
            "Select between 1 and 32 remote files to download.",
        ));
    }
    let mut seen = std::collections::HashSet::with_capacity(paths.len());
    for path in paths {
        ubgops_sftp::validate_remote_path(path)?;
        if !seen.insert(path.as_str()) {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Duplicate remote paths are not allowed in a download request.",
            ));
        }
    }
    Ok(())
}

struct GrantLeaseGuard<'a> {
    local: &'a LocalAccessService,
    grant_id: LocalGrantId,
    scope: crate::local_access::GrantScope,
    target_key: String,
    active: bool,
}

impl Drop for GrantLeaseGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            self.local
                .finish_plan_lease(self.grant_id, self.scope, &self.target_key, None);
        }
    }
}

#[tauri::command]
pub fn list_hosts(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
) -> Result<Vec<Host>, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_hosts()
}
fn merge_save_host_credential(
    local: &LocalAccessService,
    authentication: AuthenticationMethod,
    credential: Option<CredentialInput>,
    key_import_grant_id: Option<LocalGrantId>,
) -> Result<Option<CredentialInput>, AppError> {
    let Some(grant_id) = key_import_grant_id else {
        return Ok(credential);
    };
    if authentication != AuthenticationMethod::PrivateKey {
        let _ = local.discard_private_key_import(grant_id);
        return Err(AppError::new(
            ErrorCode::Validation,
            "An imported private key can only be used with SSH private key authentication.",
        ));
    }
    if credential
        .as_ref()
        .and_then(|c| c.password.as_ref())
        .is_some()
    {
        let _ = local.discard_private_key_import(grant_id);
        return Err(AppError::new(
            ErrorCode::Validation,
            "Provide either a password or an imported key file, not both.",
        ));
    }
    if credential
        .as_ref()
        .and_then(|c| c.private_key.as_ref())
        .is_some_and(|key| !key.is_empty())
    {
        let _ = local.discard_private_key_import(grant_id);
        return Err(AppError::new(
            ErrorCode::Validation,
            "Provide either a pasted private key or an imported key file, not both.",
        ));
    }
    let mut imported_key = local.consume_private_key_import(grant_id)?;
    let passphrase = credential.and_then(|mut c| c.passphrase.take());
    Ok(Some(CredentialInput {
        password: None,
        private_key: Some(std::mem::take(&mut *imported_key)),
        passphrase,
    }))
}

#[tauri::command]
pub async fn save_host(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    input: HostInput,
    credential: Option<CredentialInput>,
    key_import_grant_id: Option<LocalGrantId>,
) -> Result<HostSaveResult, AppError> {
    let _permit = lifecycle.admit()?;
    let merged_credential = merge_save_host_credential(
        local.inner(),
        input.connection.authentication,
        credential,
        key_import_grant_id,
    )?;
    app.save_host(input, merged_credential).await
}
#[tauri::command]
pub async fn choose_private_key_file(
    lifecycle: State<'_, LifecycleCoordinator>,
    local: State<'_, LocalAccessService>,
) -> Result<Option<PrivateKeyImportGrant>, AppError> {
    let _permit = lifecycle.admit()?;
    local.choose_private_key_file().await
}
#[tauri::command]
pub fn discard_private_key_import(
    lifecycle: State<'_, LifecycleCoordinator>,
    local: State<'_, LocalAccessService>,
    grant_id: LocalGrantId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    local.discard_private_key_import(grant_id)
}
#[tauri::command]
pub async fn delete_host(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
) -> Result<HostDeleteResult, AppError> {
    let _permit = lifecycle.admit()?;
    local.revoke_host(host_id);
    app.delete_host(host_id).await
}
#[tauri::command]
pub async fn connect_host(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.connect_host(host_id).await
}
#[tauri::command]
pub async fn disconnect_host(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    local.revoke_host(host_id);
    app.disconnect_host(host_id).await
}
#[tauri::command]
pub async fn reconnect_host(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    local.revoke_host(host_id);
    app.reconnect_host(host_id).await
}
#[tauri::command]
pub async fn get_session(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
) -> Result<HostSession, AppError> {
    let _permit = lifecycle.admit()?;
    app.get_session(host_id).await
}
#[tauri::command]
pub async fn get_host_ssh_trust(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
) -> Result<SshEndpointTrust, AppError> {
    let _permit = lifecycle.admit()?;
    app.get_host_ssh_trust(host_id).await
}
#[tauri::command]
pub async fn trust_host_key(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    challenge: HostKeyChallenge,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.trust_host_key(host_id, challenge).await
}
#[tauri::command]
pub async fn plan_host_key_rotation(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
) -> Result<HostKeyRotationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_host_key_rotation(host_id).await
}
#[tauri::command]
pub async fn execute_host_key_rotation(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    plan_id: HostKeyRotationPlanId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.execute_host_key_rotation(host_id, plan_id).await
}
#[tauri::command]
pub async fn refresh_host(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.refresh_host(host_id).await
}

#[tauri::command]
pub async fn sample_host_monitor(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<HostMonitorSample, AppError> {
    let _permit = lifecycle.admit()?;
    app.sample_host_monitor(host_id, host_session_id).await
}

#[tauri::command]
pub async fn list_host_services(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<ServiceSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_host_services(host_id, host_session_id).await
}

#[tauri::command]
pub async fn plan_service_reset_failed(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    service_observation_id: ServiceObservationId,
) -> Result<ServiceResetFailedPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_service_reset_failed(host_id, host_session_id, service_observation_id)
        .await
}

#[tauri::command]
pub async fn discard_service_reset_failed(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<bool, AppError> {
    let _permit = lifecycle.admit()?;
    app.discard_service_reset_failed(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn execute_service_reset_failed(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<ServiceResetFailedResult, AppError> {
    let _permit = lifecycle.admit()?;
    app.execute_service_reset_failed(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn plan_service_try_restart(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    service_observation_id: ServiceObservationId,
) -> Result<ServiceTryRestartPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_service_try_restart(host_id, host_session_id, service_observation_id)
        .await
}

#[tauri::command]
pub async fn discard_service_try_restart(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<bool, AppError> {
    let _permit = lifecycle.admit()?;
    app.discard_service_try_restart(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn execute_service_try_restart(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<ServiceTryRestartResult, AppError> {
    let _permit = lifecycle.admit()?;
    app.execute_service_try_restart(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn plan_service_reload(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    service_observation_id: ServiceObservationId,
) -> Result<ServiceReloadPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_service_reload(host_id, host_session_id, service_observation_id)
        .await
}

#[tauri::command]
pub async fn discard_service_reload(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<bool, AppError> {
    let _permit = lifecycle.admit()?;
    app.discard_service_reload(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn execute_service_reload(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<ServiceReloadResult, AppError> {
    let _permit = lifecycle.admit()?;
    app.execute_service_reload(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn plan_service_start(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    service_observation_id: ServiceObservationId,
) -> Result<ServiceStartPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_service_start(host_id, host_session_id, service_observation_id)
        .await
}

#[tauri::command]
pub async fn discard_service_start(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<bool, AppError> {
    let _permit = lifecycle.admit()?;
    app.discard_service_start(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn execute_service_start(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    plan_id: RemoteOperationPlanId,
) -> Result<ServiceStartResult, AppError> {
    let _permit = lifecycle.admit()?;
    app.execute_service_start(host_id, host_session_id, plan_id)
        .await
}

#[tauri::command]
pub async fn list_host_network(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<NetworkSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_host_network(host_id, host_session_id).await
}

#[tauri::command]
pub async fn list_host_routes(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<NetworkRouteSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_host_routes(host_id, host_session_id).await
}

#[tauri::command]
pub async fn list_host_listening_ports(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<ListeningPortSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_host_listening_ports(host_id, host_session_id)
        .await
}

#[tauri::command]
pub async fn list_host_dns_configuration(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<DnsConfigurationSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_host_dns_configuration(host_id, host_session_id)
        .await
}

#[tauri::command]
pub async fn list_host_logs(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<SystemJournalSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_host_logs(host_id, host_session_id).await
}

#[tauri::command]
pub async fn list_host_containers(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
) -> Result<ContainerSnapshot, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_host_containers(host_id, host_session_id).await
}

#[tauri::command]
pub async fn list_terminals(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
) -> Result<Vec<TerminalSession>, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_terminals(host_id).await
}

#[tauri::command]
pub async fn open_terminal(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    size: TerminalSize,
) -> Result<TerminalSession, AppError> {
    let _permit = lifecycle.admit()?;
    app.open_terminal(host_id, size).await
}

#[tauri::command]
pub async fn poll_terminal(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    terminal_id: TerminalSessionId,
) -> Result<TerminalOutputBatch, AppError> {
    let _permit = lifecycle.admit()?;
    app.poll_terminal(host_id, host_session_id, terminal_id)
        .await
}

#[tauri::command]
pub async fn write_terminal(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    terminal_id: TerminalSessionId,
    data_base64: String,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.write_terminal(host_id, host_session_id, terminal_id, &data_base64)
        .await
}

#[tauri::command]
pub async fn resize_terminal(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    terminal_id: TerminalSessionId,
    size: TerminalSize,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.resize_terminal(host_id, host_session_id, terminal_id, size)
        .await
}

#[tauri::command]
pub async fn rename_terminal(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    terminal_id: TerminalSessionId,
    label: String,
) -> Result<TerminalSession, AppError> {
    let _permit = lifecycle.admit()?;
    app.rename_terminal(host_id, host_session_id, terminal_id, &label)
        .await
}

#[tauri::command]
pub async fn close_terminal(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    terminal_id: TerminalSessionId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.close_terminal(host_id, host_session_id, terminal_id)
        .await
}

#[tauri::command]
pub async fn open_sftp(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
) -> Result<SftpSessionInfo, AppError> {
    let _permit = lifecycle.admit()?;
    app.open_sftp(host_id).await
}
#[tauri::command]
pub async fn list_remote_directory(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    path: String,
) -> Result<DirectoryListing, AppError> {
    let _permit = lifecycle.admit()?;
    app.list_remote_directory(host_id, host_session_id, sftp_session_id, path)
        .await
}
#[tauri::command]
pub async fn remote_properties(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    path: String,
) -> Result<RemoteEntry, AppError> {
    let _permit = lifecycle.admit()?;
    app.remote_properties(host_id, host_session_id, sftp_session_id, path)
        .await
}
#[tauri::command]
pub async fn choose_upload_files(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
) -> Result<Option<LocalSelectionGrant>, AppError> {
    let _permit = lifecycle.admit()?;
    let scope = crate::local_access::GrantScope {
        host_id,
        host_session_id,
        sftp_session_id,
    };
    app.validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await?;
    let grant = local.choose_upload_files(scope).await?;
    if let Err(error) = app
        .validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await
    {
        local.revoke_session(host_id, host_session_id);
        return Err(error);
    }
    Ok(grant)
}
#[tauri::command]
pub async fn choose_upload_folder(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
) -> Result<Option<LocalSelectionGrant>, AppError> {
    let _permit = lifecycle.admit()?;
    let scope = crate::local_access::GrantScope {
        host_id,
        host_session_id,
        sftp_session_id,
    };
    app.validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await?;
    let grant = local.choose_upload_folder(scope).await?;
    if let Err(error) = app
        .validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await
    {
        local.revoke_session(host_id, host_session_id);
        return Err(error);
    }
    Ok(grant)
}
#[tauri::command]
pub async fn choose_download_directory(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
) -> Result<Option<LocalSelectionGrant>, AppError> {
    let _permit = lifecycle.admit()?;
    let scope = crate::local_access::GrantScope {
        host_id,
        host_session_id,
        sftp_session_id,
    };
    app.validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await?;
    let grant = local.choose_download_directory(scope).await?;
    if let Err(error) = app
        .validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await
    {
        local.revoke_session(host_id, host_session_id);
        return Err(error);
    }
    Ok(grant)
}
#[tauri::command]
pub async fn claim_drag_drop_upload(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    drop_id: PendingDropId,
) -> Result<LocalSelectionGrant, AppError> {
    let _permit = lifecycle.admit()?;
    app.validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await?;
    let scope = crate::local_access::GrantScope {
        host_id,
        host_session_id,
        sftp_session_id,
    };
    local.claim_drag_drop_upload(drop_id, scope)
}
#[tauri::command]
pub fn discard_drag_drop(
    lifecycle: State<'_, LifecycleCoordinator>,
    local: State<'_, LocalAccessService>,
    drop_id: PendingDropId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    local.discard_drag_drop(drop_id)
}
#[tauri::command]
pub async fn plan_upload(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    request: PlanUploadRequest,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    let scope = crate::local_access::GrantScope {
        host_id: request.host_id,
        host_session_id: request.host_session_id,
        sftp_session_id: request.sftp_session_id,
    };
    let target_key = request.remote_directory.clone();
    let (upload_grant, mut lease_guard) = if request.retain_grant_on_conflict {
        let grant = local.begin_upload_plan_lease(request.grant_id, scope, &target_key)?;
        (
            grant,
            Some(GrantLeaseGuard {
                local: local.inner(),
                grant_id: request.grant_id,
                scope,
                target_key: target_key.clone(),
                active: true,
            }),
        )
    } else {
        (local.consume_upload_any(request.grant_id, scope)?, None)
    };
    let result = match upload_grant {
        crate::local_access::UploadGrant::Files(sources) => {
            app.plan_upload(
                request.host_id,
                request.host_session_id,
                request.sftp_session_id,
                sources,
                request.remote_directory,
                request.conflict_policy,
            )
            .await
        }
        crate::local_access::UploadGrant::Tree(roots) => {
            app.plan_upload_tree(
                request.host_id,
                request.host_session_id,
                request.sftp_session_id,
                roots,
                request.remote_directory,
                request.conflict_policy,
            )
            .await
        }
    };
    if let Some(guard) = lease_guard.as_mut() {
        let retained_plan_id = result.as_ref().ok().and_then(|plan| {
            let has_conflict = plan
                .items
                .iter()
                .any(|item| item.has_conflict == Some(true))
                || plan
                    .tree_summary
                    .as_ref()
                    .is_some_and(|summary| summary.conflict_count > 0);
            has_conflict.then_some(plan.id)
        });
        guard.active = false;
        local.finish_plan_lease(request.grant_id, scope, &target_key, retained_plan_id);
    }
    result
}
#[tauri::command]
pub async fn plan_download(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    request: PlanDownloadRequest,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    validate_download_request_paths(&request.remote_paths)?;
    let scope = crate::local_access::GrantScope {
        host_id: request.host_id,
        host_session_id: request.host_session_id,
        sftp_session_id: request.sftp_session_id,
    };
    let mut sorted_paths = request.remote_paths.clone();
    sorted_paths.sort();
    let target_key = sorted_paths.join("\0");
    let (directory, mut lease_guard) = if request.retain_grant_on_conflict {
        let dir = local.begin_download_plan_lease(request.grant_id, scope, &target_key)?;
        (
            dir,
            Some(GrantLeaseGuard {
                local: local.inner(),
                grant_id: request.grant_id,
                scope,
                target_key: target_key.clone(),
                active: true,
            }),
        )
    } else {
        (
            local.consume_download_directory(request.grant_id, scope)?,
            None,
        )
    };
    let result = app
        .plan_download(
            request.host_id,
            request.host_session_id,
            request.sftp_session_id,
            request.remote_paths,
            directory,
            request.conflict_policy,
        )
        .await;
    if let Some(guard) = lease_guard.as_mut() {
        let retained_plan_id = result.as_ref().ok().and_then(|plan| {
            let has_conflict = plan
                .items
                .iter()
                .any(|item| item.has_conflict == Some(true))
                || plan
                    .tree_summary
                    .as_ref()
                    .is_some_and(|summary| summary.conflict_count > 0);
            has_conflict.then_some(plan.id)
        });
        guard.active = false;
        local.finish_plan_lease(request.grant_id, scope, &target_key, retained_plan_id);
    }
    result
}
#[tauri::command]
pub async fn plan_create_directory(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    parent: String,
    name: String,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_create_directory(host_id, host_session_id, sftp_session_id, parent, name)
        .await
}
#[tauri::command]
pub async fn plan_create_file(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    parent: String,
    name: String,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_create_file(host_id, host_session_id, sftp_session_id, parent, name)
        .await
}
#[tauri::command]
pub async fn plan_rename(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    source: String,
    new_name: String,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_rename(host_id, host_session_id, sftp_session_id, source, new_name)
        .await
}
#[tauri::command]
pub async fn plan_delete(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    path: String,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_delete(host_id, host_session_id, sftp_session_id, path)
        .await
}
#[tauri::command]
pub async fn plan_set_permissions(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    path: String,
    mode: u32,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_set_permissions(host_id, host_session_id, sftp_session_id, path, mode)
        .await
}
#[tauri::command]
pub async fn open_remote_text_file(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    path: String,
) -> Result<ubgops_model::RemoteTextDocument, AppError> {
    let _permit = lifecycle.admit()?;
    app.open_remote_text_file(host_id, host_session_id, sftp_session_id, path)
        .await
}
#[tauri::command]
pub async fn open_remote_readonly_document(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    request_id: ReadOnlyDocumentId,
    path: String,
) -> Result<RemoteReadOnlyDocument, AppError> {
    let _permit = lifecycle.admit()?;
    app.open_remote_readonly_document(host_id, host_session_id, sftp_session_id, request_id, path)
        .await
}
#[tauri::command]
pub async fn cancel_remote_readonly_open(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    request_id: ReadOnlyDocumentId,
) -> Result<bool, AppError> {
    let _permit = lifecycle.admit()?;
    app.cancel_remote_readonly_open(host_id, host_session_id, sftp_session_id, request_id)
        .await
}
#[tauri::command]
pub async fn plan_remote_text_save(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    document_id: ubgops_model::EditorDocumentId,
    text: String,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_remote_text_save(host_id, host_session_id, sftp_session_id, document_id, text)
        .await
}
#[tauri::command]
pub async fn discard_remote_text_document(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    document_id: ubgops_model::EditorDocumentId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.discard_remote_text_document(host_id, host_session_id, sftp_session_id, document_id)
}
#[tauri::command]
pub async fn execute_file_plan(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    plan_id: FilePlanId,
) -> Result<FilePlanExecutionResult, AppError> {
    let _permit = lifecycle.admit()?;
    local.revoke_plan_grant(plan_id);
    app.execute_file_plan(host_id, host_session_id, sftp_session_id, plan_id)
        .await
}
#[tauri::command]
pub async fn discard_file_plan(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    plan_id: FilePlanId,
) -> Result<bool, AppError> {
    let _permit = lifecycle.admit()?;
    app.discard_file_plan(host_id, host_session_id, sftp_session_id, plan_id)
        .await
}
#[tauri::command]
pub async fn discard_local_grant(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    local: State<'_, LocalAccessService>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    grant_id: LocalGrantId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.validate_sftp_session(host_id, host_session_id, sftp_session_id)
        .await?;
    local.discard(
        grant_id,
        crate::local_access::GrantScope {
            host_id,
            host_session_id,
            sftp_session_id,
        },
    )
}
#[tauri::command]
pub fn list_transfers(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: Option<HostId>,
) -> Result<Vec<TransferJob>, AppError> {
    let _permit = lifecycle.admit()?;
    Ok(app.list_transfers(host_id))
}
#[tauri::command]
pub async fn cancel_transfer(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    job_id: TransferJobId,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    app.cancel_transfer(host_id, host_session_id, sftp_session_id, job_id)
        .await
}
#[tauri::command]
pub async fn plan_retry_transfer(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: State<'_, Application>,
    host_id: HostId,
    host_session_id: HostSessionId,
    sftp_session_id: SftpSessionId,
    job_id: TransferJobId,
) -> Result<FileOperationPlan, AppError> {
    let _permit = lifecycle.admit()?;
    app.plan_retry_transfer(host_id, host_session_id, sftp_session_id, job_id)
        .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn set_window_close_guard(
    lifecycle: State<'_, LifecycleCoordinator>,
    window: tauri::WebviewWindow,
    guard: State<'_, WindowCloseGuard>,
    renderer_session_id: String,
    state_seq: u64,
    protected_work: bool,
    unbypassable_active: bool,
    ready: bool,
) -> Result<crate::lifecycle::WindowCloseGuardAck, AppError> {
    let _permit = lifecycle.admit()?;
    guard.update_guard_state(
        window.label(),
        renderer_session_id,
        state_seq,
        protected_work,
        unbypassable_active,
        ready,
    )
}

#[tauri::command]
pub async fn resolve_window_close(
    lifecycle: State<'_, LifecycleCoordinator>,
    window: tauri::WebviewWindow,
    guard: State<'_, WindowCloseGuard>,
    request_id: u64,
    renderer_generation: u64,
    resolution: crate::lifecycle::WindowCloseResolutionKind,
    expected_protected_work_revision: u64,
) -> Result<crate::lifecycle::WindowCloseResolutionResult, AppError> {
    let _permit = lifecycle.admit()?;
    let result = guard.resolve_close_request(
        window.label(),
        request_id,
        renderer_generation,
        resolution,
        expected_protected_work_revision,
    )?;
    if result.status == crate::lifecycle::WindowCloseResolutionStatus::Approved {
        window
            .app_handle()
            .state::<EditorWindowCoordinator>()
            .authorize_and_close_for_main_exit(window.app_handle());
        if let Err(error) = window.close() {
            tracing::error!(?error, "Native main window close request failed");
            let (active_request_id, close_committed) =
                guard.rollback_failed_window_close(window.label(), request_id, renderer_generation);
            return Ok(crate::lifecycle::WindowCloseResolutionResult {
                status: crate::lifecycle::WindowCloseResolutionStatus::CloseFailed,
                active_request_id,
                close_committed,
                ..result
            });
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn open_detached_editor_window(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    coordinator: State<'_, EditorWindowCoordinator>,
    request: OpenDetachedEditorWindowRequest,
) -> Result<OpenDetachedEditorWindowResult, AppError> {
    let _permit = lifecycle.admit()?;
    crate::editor_window::create_or_rebind_editor_window(
        &app,
        coordinator.inner(),
        window.label(),
        request,
    )
}

#[tauri::command]
pub fn sync_detached_editor_state(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    coordinator: State<'_, EditorWindowCoordinator>,
    envelope: DetachedEditorStateEnvelope,
    clear_close_request: Option<bool>,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    let verified = coordinator.validate_and_record_state_sync(
        window.label(),
        envelope,
        clear_close_request.unwrap_or(false),
    )?;
    if app.get_webview_window(EDITOR_WINDOW_LABEL).is_some() {
        app.emit_to(EDITOR_WINDOW_LABEL, EDITOR_WINDOW_STATE_EVENT, verified)
            .map_err(|_| {
                AppError::new(
                    ubgops_model::ErrorCode::Conflict,
                    "Failed to deliver detached editor state update.",
                )
            })?;
    }
    Ok(())
}

#[tauri::command]
pub async fn close_detached_editor_window(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    coordinator: State<'_, EditorWindowCoordinator>,
    expected_window_epoch: u64,
    focus_main: Option<bool>,
) -> Result<bool, AppError> {
    let _permit = lifecycle.admit()?;
    crate::editor_window::close_or_hide_editor_window(
        &app,
        coordinator.inner(),
        window.label(),
        expected_window_epoch,
        focus_main,
    )
}

#[tauri::command]
pub fn detached_editor_ready(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    coordinator: State<'_, EditorWindowCoordinator>,
) -> Result<DetachedEditorReadyAck, AppError> {
    let _permit = lifecycle.admit()?;
    let ack = coordinator.mark_ready(window.label())?;
    let _ = app.emit_to(
        MAIN_WINDOW_LABEL,
        EDITOR_WINDOW_LIFECYCLE_EVENT,
        EditorWindowLifecycleEvent {
            window_epoch: ack.window_epoch,
            kind: EditorWindowLifecycleKind::Ready,
        },
    );
    Ok(ack)
}

#[tauri::command]
pub fn dispatch_detached_editor_intent(
    lifecycle: State<'_, LifecycleCoordinator>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    coordinator: State<'_, EditorWindowCoordinator>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), AppError> {
    let _permit = lifecycle.admit()?;
    let envelope = crate::editor_window::parse_bounded_intent_request(request.body())?;
    let verified = coordinator.validate_and_record_intent(window.label(), envelope)?;
    app.emit_to(MAIN_WINDOW_LABEL, EDITOR_WINDOW_INTENT_EVENT, verified)
        .map_err(|_| {
            AppError::new(
                ubgops_model::ErrorCode::Conflict,
                "Failed to deliver editor intent to main workspace.",
            )
        })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_key_grant(local: &LocalAccessService) -> LocalGrantId {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let enc_pem = format!(
            "{}ENCRYPTED {}{}\nMIIFDjBABgkqhkiG9w0BBQ0w\n{}ENCRYPTED {}{}\n",
            "-----BEGIN ", "PRIVATE KEY", "-----", "-----END ", "PRIVATE KEY", "-----",
        );
        let key_path = root.join("id_ed25519");
        std::fs::write(&key_path, &enc_pem).unwrap();
        local.import_private_key_from_path(&key_path).unwrap().id
    }

    #[test]
    fn merge_save_host_credential_discards_grant_on_every_error_and_rejects_password() {
        let local = LocalAccessService::default();

        // Wrong authentication method discards grant.
        let g1 = sample_key_grant(&local);
        assert_eq!(
            merge_save_host_credential(&local, AuthenticationMethod::Password, None, Some(g1))
                .err()
                .unwrap()
                .code,
            ErrorCode::Validation
        );
        assert_eq!(
            local.consume_private_key_import(g1).unwrap_err().code,
            ErrorCode::LocalAccess
        );

        // Password + key import grant fails closed and discards grant.
        let g2 = sample_key_grant(&local);
        let cred_with_pw = CredentialInput {
            password: Some("secret".into()),
            private_key: None,
            passphrase: None,
        };
        assert_eq!(
            merge_save_host_credential(
                &local,
                AuthenticationMethod::PrivateKey,
                Some(cred_with_pw),
                Some(g2),
            )
            .err()
            .unwrap()
            .code,
            ErrorCode::Validation
        );
        assert_eq!(
            local.consume_private_key_import(g2).unwrap_err().code,
            ErrorCode::LocalAccess
        );

        // Pasted private key + key import grant fails closed and discards grant.
        let g3 = sample_key_grant(&local);
        let cred_with_key = CredentialInput {
            password: None,
            private_key: Some("pasted".into()),
            passphrase: None,
        };
        assert_eq!(
            merge_save_host_credential(
                &local,
                AuthenticationMethod::PrivateKey,
                Some(cred_with_key),
                Some(g3),
            )
            .err()
            .unwrap()
            .code,
            ErrorCode::Validation
        );
        assert_eq!(
            local.consume_private_key_import(g3).unwrap_err().code,
            ErrorCode::LocalAccess
        );

        // Valid merge consumes grant and preserves passphrase.
        let g4 = sample_key_grant(&local);
        let merged = merge_save_host_credential(
            &local,
            AuthenticationMethod::PrivateKey,
            Some(CredentialInput {
                password: None,
                private_key: None,
                passphrase: Some("pw".into()),
            }),
            Some(g4),
        )
        .unwrap()
        .unwrap();
        assert!(merged.password.is_none());
        assert!(merged.private_key.as_ref().is_some_and(|k| !k.is_empty()));
        assert_eq!(merged.passphrase.as_deref(), Some("pw"));
        assert_eq!(
            local.consume_private_key_import(g4).unwrap_err().code,
            ErrorCode::LocalAccess
        );
    }

    #[test]
    fn download_request_paths_and_unknown_fields_fail_closed() {
        assert_eq!(
            validate_download_request_paths(&[]).unwrap_err().code,
            ErrorCode::Validation
        );
        let too_many: Vec<String> = (0..=MAX_DOWNLOAD_SELECTION_PATHS)
            .map(|i| format!("/srv/file-{i}.txt"))
            .collect();
        assert_eq!(
            validate_download_request_paths(&too_many).unwrap_err().code,
            ErrorCode::Validation
        );
        assert_eq!(
            validate_download_request_paths(&["/srv/a".into(), "/srv/a".into()])
                .unwrap_err()
                .code,
            ErrorCode::Validation
        );
        assert!(validate_download_request_paths(&["/srv/a".into(), "/srv/b".into()]).is_ok());
        let unknown_upload = serde_json::json!({
            "hostId": HostId::new(),
            "hostSessionId": HostSessionId::new(),
            "sftpSessionId": SftpSessionId::new(),
            "grantId": LocalGrantId::new(),
            "remoteDirectory": "/srv",
            "conflictPolicy": "skip",
            "extra": true
        });
        assert!(serde_json::from_value::<PlanUploadRequest>(unknown_upload).is_err());
        let unknown_download = serde_json::json!({
            "hostId": HostId::new(),
            "hostSessionId": HostSessionId::new(),
            "sftpSessionId": SftpSessionId::new(),
            "grantId": LocalGrantId::new(),
            "remotePaths": ["/srv/a"],
            "conflictPolicy": "skip",
            "extra": true
        });
        assert!(serde_json::from_value::<PlanDownloadRequest>(unknown_download).is_err());
    }
}
