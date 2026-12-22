//! Single source of truth: emit IPC declarations or check the checked-in contract.
use ts_rs::{Config, TS};
use ubgops_model::*;
use ubgops_secrets::CredentialInput;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = Config::default();
    let declarations = [
        HostId::decl(&config),
        AuthenticationMethod::decl(&config),
        HostConnectionConfig::decl(&config),
        Host::decl(&config),
        HostInput::decl(&config),
        CredentialInput::decl(&config),
        ErrorCode::decl(&config),
        AppError::decl(&config),
        UpdateAnnouncementId::decl(&config),
        VerifiedArtifactId::decl(&config),
        UpdatePhase::decl(&config),
        UpdateOperationSnapshot::decl(&config),
        HostKeyChallenge::decl(&config),
        HostFingerprint::decl(&config),
        HostIdentity::decl(&config),
        SshEndpointTrust::decl(&config),
        HostKeyRotationPlanId::decl(&config),
        HostKeyRotationPlan::decl(&config),
        HostCapability::decl(&config),
        ConnectionState::decl(&config),
        DiscoverySnapshot::decl(&config),
        SftpChannelState::decl(&config),
        SftpChannelObservation::decl(&config),
        HostSession::decl(&config),
        DiskDeviceKind::decl(&config),
        DiskIoDeviceSample::decl(&config),
        DiskIoSample::decl(&config),
        FilesystemMountSample::decl(&config),
        LoggedInUserCount::decl(&config),
        ActiveConnectionBucket::decl(&config),
        HostMonitorSample::decl(&config),
        NetworkAddressFamily::decl(&config),
        NetworkAddressEntry::decl(&config),
        NetworkInterfaceEntry::decl(&config),
        NetworkSnapshot::decl(&config),
        NetworkRouteEntry::decl(&config),
        NetworkRouteSnapshot::decl(&config),
        ListeningSocketProtocol::decl(&config),
        ListeningSocketFamily::decl(&config),
        ListeningSocketState::decl(&config),
        ListeningSocketEntry::decl(&config),
        ListeningPortSnapshot::decl(&config),
        DnsSearchDirective::decl(&config),
        DnsNameserverEntry::decl(&config),
        DnsSortlistEntry::decl(&config),
        DnsConfigurationSnapshot::decl(&config),
        JournalPriority::decl(&config),
        SystemJournalMessageState::decl(&config),
        SystemJournalEntry::decl(&config),
        SystemJournalSnapshot::decl(&config),
        ContainerProvider::decl(&config),
        ContainerState::decl(&config),
        ContainerEntry::decl(&config),
        ContainerSnapshot::decl(&config),
        ServiceEntry::decl(&config),
        ServiceSnapshot::decl(&config),
        ServiceObservationId::decl(&config),
        RemoteOperationPlanId::decl(&config),
        ServiceResetFailedPlan::decl(&config),
        ServiceResetFailedOutcome::decl(&config),
        ServiceResetFailedAuditStatus::decl(&config),
        ServiceResetFailedPostObservationStatus::decl(&config),
        ServiceResetFailedResult::decl(&config),
        ServiceTryRestartPlan::decl(&config),
        ServiceTryRestartOutcome::decl(&config),
        ServiceTryRestartAuditStatus::decl(&config),
        ServiceTryRestartPostObservationStatus::decl(&config),
        ServiceTryRestartResult::decl(&config),
        ServiceReloadPlan::decl(&config),
        ServiceReloadOutcome::decl(&config),
        ServiceReloadAuditStatus::decl(&config),
        ServiceReloadPostObservationStatus::decl(&config),
        ServiceReloadResult::decl(&config),
        ServiceStartPlan::decl(&config),
        ServiceStartOutcome::decl(&config),
        ServiceStartAuditStatus::decl(&config),
        ServiceStartPostObservationStatus::decl(&config),
        ServiceStartResult::decl(&config),
        HostSessionId::decl(&config),
        TerminalSessionId::decl(&config),
        TerminalSize::decl(&config),
        TerminalState::decl(&config),
        TerminalSession::decl(&config),
        TerminalOutputBatch::decl(&config),
        OperationRisk::decl(&config),
        Operation::decl(&config),
        SftpSessionId::decl(&config),
        LocalGrantId::decl(&config),
        PendingDropId::decl(&config),
        FilePlanId::decl(&config),
        TransferJobId::decl(&config),
        EditorDocumentId::decl(&config),
        ReadOnlyDocumentId::decl(&config),
        TextNewline::decl(&config),
        RemoteTextDocument::decl(&config),
        RemoteReadOnlyDocument::decl(&config),
        SftpExtension::decl(&config),
        SftpLimits::decl(&config),
        SftpSessionInfo::decl(&config),
        RemoteEntryKind::decl(&config),
        RemoteEntry::decl(&config),
        DirectoryListing::decl(&config),
        ConflictPolicy::decl(&config),
        LocalGrantKind::decl(&config),
        LocalSelectionItem::decl(&config),
        LocalSelectionGrant::decl(&config),
        PrivateKeyFormat::decl(&config),
        PrivateKeyImportGrant::decl(&config),
        FileOperationKind::decl(&config),
        PlannedDestinationAction::decl(&config),
        FilePlanItem::decl(&config),
        FileOperationPlan::decl(&config),
        TransferDirection::decl(&config),
        TransferState::decl(&config),
        TransferJob::decl(&config),
    ];
    let content = format!(
        "// Generated by cargo run -p ubgops-core --example export_protocol. Do not edit.\n{}\n",
        declarations
            .iter()
            .map(|s| format!("export {s}"))
            .collect::<Vec<_>>()
            .join("\n")
    );
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/protocol/src/index.ts");
    if std::env::args().any(|a| a == "--check") {
        if std::fs::read_to_string(path)? != content {
            return Err("Protocol is stale; regenerate it.".into());
        }
    } else {
        std::fs::create_dir_all(path.parent().ok_or("Invalid protocol path")?)?;
        std::fs::write(path, content)?;
    }
    Ok(())
}
