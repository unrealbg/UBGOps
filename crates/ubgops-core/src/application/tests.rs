use super::*;
use crate::ConnectedTransport;
use async_trait::async_trait;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::Notify;
use ubgops_operations::{ReadOnlyCommand, RemoteSession};
use ubgops_remote_operations::{
    ConsumedAuthority, MutationTransport, MutationTransportOutcome, SystemdReload,
    SystemdResetFailed, SystemdStart, SystemdTryRestart,
};
use ubgops_secrets::{Credential, KeyProvider};
use ubgops_terminal::{TerminalChannel, TerminalConnector, TerminalRead};
use zeroize::Zeroizing;

mod containers;
mod logs;
mod rotation;
mod security;

struct TestKey;
impl KeyProvider for TestKey {
    fn key(&self) -> Result<Zeroizing<Vec<u8>>, AppError> {
        Ok(Zeroizing::new(vec![42; 32]))
    }
}
struct TestProvider {
    stall: AtomicBool,
    started: Notify,
    release: Notify,
    monitor: Arc<MonitorControl>,
    services: Arc<ServiceControl>,
    network: Arc<ServiceControl>,
    logs: Arc<ServiceControl>,
    containers: Arc<ServiceControl>,
    service_mutations: Arc<AtomicUsize>,
    service_outcome: Arc<std::sync::Mutex<MutationTransportOutcome>>,
}
struct MonitorControl {
    stall: AtomicBool,
    started: Notify,
}
struct ServiceControl {
    stall: AtomicBool,
    entered: Semaphore,
    release: Semaphore,
    replies: std::sync::Mutex<VecDeque<ServiceReply>>,
    calls: AtomicUsize,
}

enum ServiceReply {
    Snapshot(String),
    Failure,
}

const DEFAULT_SERVICE_SNAPSHOT: &str = "Id=sshd.service\nLoadState=loaded\nActiveState=active\nSubState=running\nDescription=OpenSSH daemon\nCanStart=no\nCanReload=yes\n\nId=broken.service\nLoadState=loaded\nActiveState=failed\nSubState=failed\nDescription=Broken fixture\nCanStart=yes\nCanReload=no\n\nId=inactive-startable.service\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nDescription=Inactive startable fixture\nCanStart=yes\nCanReload=no\n";

fn start_service_snapshot(active_state: &str, sub_state: &str, can_start: &str) -> String {
    format!(
        "Id=inactive-startable.service\nLoadState=loaded\nActiveState={active_state}\nSubState={sub_state}\nDescription=Inactive startable fixture\nCanStart={can_start}\nCanReload=no\n"
    )
}

impl TestProvider {
    fn session(&self, cancel: CancellationToken) -> Arc<TestSession> {
        Arc::new(TestSession {
            cancel,
            monitor: self.monitor.clone(),
            services: self.services.clone(),
            network: self.network.clone(),
            logs: self.logs.clone(),
            containers: self.containers.clone(),
            service_mutations: self.service_mutations.clone(),
            service_outcome: self.service_outcome.clone(),
            monitor_counter: AtomicUsize::new(0),
        })
    }
}

#[async_trait]
impl ConnectionProvider for TestProvider {
    async fn connect(
        &self,
        _: &Host,
        _: Credential,
        cancel: CancellationToken,
    ) -> Result<Arc<dyn ConnectedTransport>, AppError> {
        if self.stall.swap(false, Ordering::SeqCst) {
            self.started.notify_one();
            // Intentionally ignore cancellation to exercise the application generation guard.
            self.release.notified().await;
        }
        Ok(self.session(cancel))
    }
}
struct TestSession {
    cancel: CancellationToken,
    monitor: Arc<MonitorControl>,
    services: Arc<ServiceControl>,
    network: Arc<ServiceControl>,
    logs: Arc<ServiceControl>,
    containers: Arc<ServiceControl>,
    monitor_counter: AtomicUsize,
    service_mutations: Arc<AtomicUsize>,
    service_outcome: Arc<std::sync::Mutex<MutationTransportOutcome>>,
}
#[async_trait]
impl RemoteSession for TestSession {
    async fn execute(
        &self,
        command: ReadOnlyCommand,
        _: CancellationToken,
    ) -> Result<String, AppError> {
        if command == ReadOnlyCommand::CpuStat && self.monitor.stall.swap(false, Ordering::SeqCst) {
            self.monitor.started.notify_one();
            std::future::pending::<()>().await;
        }
        Ok(match command {
            ReadOnlyCommand::Hostname=>"test-linux\n",
            ReadOnlyCommand::OsRelease=>"NAME=Linux\nVERSION_ID=1\n",
            ReadOnlyCommand::Kernel=>"6.8.0\n",
            ReadOnlyCommand::Architecture=>"x86_64\n",
            ReadOnlyCommand::Uptime=>"3600.0 1.0\n",
            ReadOnlyCommand::LoadAverage=>"0.1 0.2 0.3 1/100 1\n",
            ReadOnlyCommand::Memory=>"MemTotal: 8192 kB\nMemAvailable: 4096 kB\nSwapTotal: 1024 kB\nSwapFree: 768 kB\n",
            ReadOnlyCommand::RootFilesystem=>"Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 8192 4096 4096 50% /\n",
            ReadOnlyCommand::MountedFilesystems=>"Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 8192 4096 4096 50% /\n",
            ReadOnlyCommand::LoggedInUsers=>"",
            ReadOnlyCommand::LoggedInUsersLoginctl=>"",
            ReadOnlyCommand::EstablishedConnections=>"",
            ReadOnlyCommand::CpuStat => {
                let sample = self.monitor_counter.fetch_add(1, Ordering::SeqCst) as u64;
                return Ok(format!("cpu {} 0 50 {} 10 0 0 0\n", 100 + sample * 50, 850 + sample * 50));
            }
            ReadOnlyCommand::NetworkDevices => {
                let sample = self.monitor_counter.load(Ordering::SeqCst).saturating_sub(1) as u64;
                return Ok(format!("Inter-| Receive | Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n lo: 10 0 0 0 0 0 0 0 20 0 0 0 0 0 0 0\n eth0: {} 0 0 0 0 0 0 0 {} 0 0 0 0 0 0 0\n", 1000 + sample * 500, 2000 + sample * 1000));
            }
            ReadOnlyCommand::DiskStats => {
                let sample = self.monitor_counter.load(Ordering::SeqCst).saturating_sub(1) as u64;
                return Ok(format!("   8       0 sda 10 0 {} 0 20 0 {} 0 0 0 0 0 0 0 0 0 0\n", 1000 + sample * 20, 2000 + sample * 40));
            }
            ReadOnlyCommand::BlockDeviceMetadata => {
                "sda\t8:0\t16777216\t0\t0\t\t0\t0\t../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sda\tMsft\tVirtual Disk\t10\tnaa.0001\n"
            }
            ReadOnlyCommand::SystemJournal => {
                if self.logs.stall.load(Ordering::SeqCst) {
                    self.logs.entered.add_permits(1);
                    let permit = self.logs.release.acquire().await.expect("release");
                    permit.forget();
                }
                r#"{"__REALTIME_TIMESTAMP":"1000000","MESSAGE":"synthetic journal message","PRIORITY":"6"}"#
            },
            ReadOnlyCommand::DockerContainers => {
                if self.containers.stall.load(Ordering::SeqCst) {
                    self.containers.entered.add_permits(1);
                    let permit = self.containers.release.acquire().await.expect("release");
                    permit.forget();
                }
                r#"{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","image":"example:1","name":"synthetic-container","state":"running","status":"Up 1 minute","ports":"","networks":"bridge"}"#
            },
            ReadOnlyCommand::SystemServices => {
                self.services.calls.fetch_add(1, Ordering::SeqCst);
                if self.services.stall.load(Ordering::SeqCst) {
                    self.services.entered.add_permits(1);
                    let permit = self.services.release.acquire().await.expect("release");
                    permit.forget();
                }
                match self.services.replies.lock().unwrap().pop_front() {
                    Some(ServiceReply::Snapshot(snapshot)) => return Ok(snapshot),
                    Some(ServiceReply::Failure) => {
                        return Err(AppError::new(
                            ErrorCode::Discovery,
                            "Controlled service inventory failure.",
                        ));
                    }
                    None => DEFAULT_SERVICE_SNAPSHOT,
                }
            },
            ReadOnlyCommand::ListeningPorts => "tcp LISTEN 0 128 192.0.2.10:8080 0.0.0.0:*\n",
            ReadOnlyCommand::DnsConfiguration => "nameserver 127.0.0.53\n",
            ReadOnlyCommand::NetworkRoutesV4 => r#"[{"dst":"default","gateway":"192.0.2.1","dev":"eth0"}]"#,
            ReadOnlyCommand::NetworkRoutesV6 => r#"[{"dst":"2001:db8::/64","dev":"eth0","metric":256}]"#,
            ReadOnlyCommand::NetworkAddresses => {
                if self.network.stall.load(Ordering::SeqCst) {
                    self.network.entered.add_permits(1);
                    let permit = self.network.release.acquire().await.expect("release");
                    permit.forget();
                }
                "[{\"ifindex\":1,\"ifname\":\"lo\",\"addr_info\":[{\"family\":\"inet\",\"local\":\"127.0.0.1\",\"prefixlen\":8}]}]"
            },
        }.into())
    }
    async fn disconnect(&self) -> Result<(), AppError> {
        self.cancel.cancel();
        Ok(())
    }
    fn is_closed(&self) -> bool {
        self.cancel.is_cancelled()
    }
}
#[async_trait]
impl MutationTransport<SystemdResetFailed> for TestSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdResetFailed>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        self.service_mutations.fetch_add(1, Ordering::SeqCst);
        *self.service_outcome.lock().unwrap()
    }
}
#[async_trait]
impl MutationTransport<SystemdTryRestart> for TestSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdTryRestart>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        self.service_mutations.fetch_add(1, Ordering::SeqCst);
        *self.service_outcome.lock().unwrap()
    }
}

#[async_trait]
impl MutationTransport<SystemdReload> for TestSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdReload>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        self.service_mutations.fetch_add(1, Ordering::SeqCst);
        *self.service_outcome.lock().unwrap()
    }
}
#[async_trait]
impl MutationTransport<SystemdStart> for TestSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdStart>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        self.service_mutations.fetch_add(1, Ordering::SeqCst);
        *self.service_outcome.lock().unwrap()
    }
}
#[async_trait]
impl TerminalConnector for TestSession {
    async fn open_terminal(
        &self,
        _: TerminalSize,
        cancellation: CancellationToken,
    ) -> Result<Arc<dyn TerminalChannel>, AppError> {
        if self.is_closed() {
            return Err(AppError::new(
                ErrorCode::TerminalUnavailable,
                "Test transport closed.",
            ));
        }
        Ok(Arc::new(TestTerminalChannel {
            host_cancel: self.cancel.clone(),
            terminal_cancel: cancellation,
        }))
    }
}
#[async_trait]
impl ubgops_sftp::SftpConnector for TestSession {
    async fn open_sftp(
        &self,
        _: HostId,
        _: HostSessionId,
    ) -> Result<Arc<dyn ubgops_sftp::SftpClient>, AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "SFTP is unavailable in this test provider.",
        ))
    }
}
struct TestTerminalChannel {
    host_cancel: CancellationToken,
    terminal_cancel: CancellationToken,
}
#[async_trait]
impl TerminalChannel for TestTerminalChannel {
    async fn read(&self) -> Result<TerminalRead, AppError> {
        tokio::select! {
            _ = self.host_cancel.cancelled() => {},
            _ = self.terminal_cancel.cancelled() => {},
        }
        Err(AppError::new(
            ErrorCode::Connection,
            "Test terminal disconnected.",
        ))
    }
    async fn write(&self, _: &[u8]) -> Result<(), AppError> {
        Ok(())
    }
    async fn resize(&self, _: TerminalSize) -> Result<(), AppError> {
        Ok(())
    }
    async fn close(&self) -> Result<(), AppError> {
        self.terminal_cancel.cancel();
        Ok(())
    }
}
fn setup(stall: bool) -> (tempfile::TempDir, Arc<Application>, Arc<TestProvider>) {
    let dir = tempfile::tempdir().expect("dir");
    let provider = Arc::new(TestProvider {
        stall: AtomicBool::new(stall),
        started: Notify::new(),
        release: Notify::new(),
        monitor: Arc::new(MonitorControl {
            stall: AtomicBool::new(false),
            started: Notify::new(),
        }),
        services: Arc::new(ServiceControl {
            stall: AtomicBool::new(false),
            entered: Semaphore::new(0),
            release: Semaphore::new(0),
            replies: std::sync::Mutex::new(VecDeque::new()),
            calls: AtomicUsize::new(0),
        }),
        logs: Arc::new(ServiceControl {
            stall: AtomicBool::new(false),
            entered: Semaphore::new(0),
            release: Semaphore::new(0),
            replies: std::sync::Mutex::new(VecDeque::new()),
            calls: AtomicUsize::new(0),
        }),
        containers: Arc::new(ServiceControl {
            stall: AtomicBool::new(false),
            entered: Semaphore::new(0),
            release: Semaphore::new(0),
            replies: std::sync::Mutex::new(VecDeque::new()),
            calls: AtomicUsize::new(0),
        }),
        network: Arc::new(ServiceControl {
            stall: AtomicBool::new(false),
            entered: Semaphore::new(0),
            release: Semaphore::new(0),
            replies: std::sync::Mutex::new(VecDeque::new()),
            calls: AtomicUsize::new(0),
        }),
        service_mutations: Arc::new(AtomicUsize::new(0)),
        service_outcome: Arc::new(std::sync::Mutex::new(
            MutationTransportOutcome::CompletionConfirmed { success: true },
        )),
    });
    let application = Application {
        repository: Arc::new(HostRepository::open(dir.path().join("hosts.db")).expect("hosts")),
        secrets: Arc::new(
            EncryptedSecretStore::open(dir.path().join("secrets.db"), Arc::new(TestKey))
                .expect("secrets"),
        ),
        known_hosts: Arc::new(KnownHosts::open(dir.path().join("pins.db")).expect("pins")),
        provider: provider.clone(),
        audit: Arc::new(AuditLog::open(dir.path().join("audit.jsonl")).expect("audit")),
        terminals: Arc::new(ubgops_terminal::TerminalManager::new()),
        sftp_sessions: Arc::new(Mutex::new(HashMap::new())),
        sftp_startups: Mutex::new(HashMap::new()),
        file_plans: ubgops_sftp::FilePlanStore::default(),
        transfers: ubgops_sftp::TransferManager::new(),
        read_only_ops: crate::application::readonly_ops::ReadOnlyOpenSupervisor::default(),
        monitor_baselines: Mutex::new(HashMap::new()),
        monitor_gates: Mutex::new(HashMap::new()),
        service_gates: Mutex::new(HashMap::new()),
        service_limit: Semaphore::new(4),
        service_observations: crate::service_observations::ServiceObservationStore::default(),
        network_gates: Mutex::new(HashMap::new()),
        network_limit: Semaphore::new(4),
        log_gates: Mutex::new(HashMap::new()),
        log_limit: Semaphore::new(4),
        container_gates: Mutex::new(HashMap::new()),
        container_limit: Semaphore::new(4),
        remote_operations: ubgops_remote_operations::RemoteOperationFoundation::default(),
        rotation_plans: Mutex::new(HashMap::new()),
        mutation: Mutex::new(()),
        sessions: Mutex::new(HashMap::new()),
        observation_revision: std::sync::atomic::AtomicU64::new(1),
        _profile_lock: None,
    };
    (dir, Arc::new(application), provider)
}
fn input() -> HostInput {
    HostInput {
        id: None,
        display_name: "Test host".into(),
        connection: HostConnectionConfig {
            hostname: "localhost".into(),
            port: 22,
            username: "user".into(),
            authentication: AuthenticationMethod::Password,
        },
    }
}
fn credential() -> CredentialInput {
    CredentialInput {
        password: Some("test-only-secret".into()),
        private_key: None,
        passphrase: None,
    }
}

fn queue_service_replies(provider: &TestProvider, replies: impl IntoIterator<Item = ServiceReply>) {
    provider.services.replies.lock().unwrap().extend(replies);
}

async fn add_connected_host(app: &Application) -> (HostId, HostSessionId) {
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    (host.id, session)
}

async fn mint_start_plan(
    app: &Application,
    host_id: HostId,
    session: HostSessionId,
) -> (ServiceObservationId, ServiceStartPlan) {
    let snapshot = app.list_host_services(host_id, session).await.unwrap();
    let observation = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "inactive-startable.service")
        .and_then(|entry| entry.start_observation_id)
        .expect("Start observation");
    let plan = app
        .plan_service_start(host_id, session, observation)
        .await
        .unwrap();
    (observation, plan)
}

fn terminal_size() -> TerminalSize {
    TerminalSize {
        columns: 100,
        rows: 30,
        pixel_width: 900,
        pixel_height: 540,
    }
}

#[test]
fn audit_risk_is_native_typed_and_unknown_kinds_fail_closed() {
    let (directory, app, _) = setup(false);
    let host = HostId::new();
    app.record_with_risk(
        host,
        "future.reviewed_mutation",
        OperationRisk::High,
        AuditOutcome::OutcomeUnknown,
        Instant::now(),
    )
    .expect("typed audit record");
    let contents =
        std::fs::read_to_string(directory.path().join("audit.jsonl")).expect("audit contents");
    let value: serde_json::Value = serde_json::from_str(contents.trim()).expect("audit JSON");
    assert_eq!(value["operation"]["risk"], "high");
    assert_eq!(value["outcome"], "outcomeUnknown");
    for forbidden in [
        "command",
        "executable",
        "argv",
        "environment",
        "stdout",
        "stderr",
        "error",
        "credential",
        "payload",
        "target",
    ] {
        assert!(!contents.contains(forbidden));
    }
    assert_eq!(
        app.record(
            host,
            "future.unclassified_mutation",
            AuditOutcome::Failed,
            Instant::now(),
        )
        .unwrap_err()
        .code,
        ErrorCode::Policy
    );
}

#[tokio::test]
async fn host_operation_waiter_does_not_hold_global_metadata_gate() {
    let (_directory, app, _) = setup(false);
    let first = app
        .save_host(input(), Some(credential()))
        .await
        .expect("first host")
        .host;
    let execution_gate = app
        .remote_operations
        .lifecycle_guard(first.id)
        .await
        .expect("host operation gate");
    let started = Arc::new(tokio::sync::Notify::new());
    let waiter = {
        let app = Arc::clone(&app);
        let started = Arc::clone(&started);
        tokio::spawn(async move {
            started.notify_one();
            app.disconnect_host(first.id).await
        })
    };
    started.notified().await;
    tokio::task::yield_now().await;

    tokio::time::timeout(
        Duration::from_secs(1),
        app.save_host(input(), Some(credential())),
    )
    .await
    .expect("unrelated metadata must not wait for Host A")
    .expect("second host");

    drop(execution_gate);
    waiter.await.expect("waiter task").expect("disconnect");
}

#[test]
fn a_profile_cannot_open_twice_and_releases_its_lock_on_drop() {
    let directory = tempfile::tempdir().expect("directory");
    let first = Application::open(directory.path()).expect("open profile");
    assert_eq!(
        Application::open(directory.path())
            .err()
            .expect("duplicate profile")
            .code,
        ErrorCode::Conflict
    );
    drop(first);
    assert!(Application::open(directory.path()).is_ok());
}

#[tokio::test]
async fn host_crud_revisions_and_connected_edit_policy() {
    let (_dir, app, _) = setup(false);
    assert_eq!(
        app.save_host(input(), None)
            .await
            .expect_err("missing credential")
            .code,
        ErrorCode::Validation
    );
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("create")
        .host;
    let old_ref = app.repository.get(host.id).expect("host").credential_id;
    let mut edit = input();
    edit.id = Some(host.id);
    edit.display_name = "Updated".into();
    app.save_host(edit.clone(), Some(credential()))
        .await
        .expect("update");
    assert!(app.secrets.get(old_ref).is_err());
    app.connect_host(host.id).await.expect("connect");
    assert_eq!(
        app.get_session(host.id).await.expect("session").state,
        ConnectionState::Connected
    );
    assert_eq!(
        app.save_host(edit, None)
            .await
            .expect_err("connected edit")
            .code,
        ErrorCode::Conflict
    );
    app.delete_host(host.id).await.expect("delete");
    assert!(app.list_hosts().expect("hosts").is_empty());
}

#[tokio::test]
async fn cancellation_cannot_publish_stale_results_and_hosts_are_independent() {
    let (dir, app, provider) = setup(true);
    let first = app
        .save_host(input(), Some(credential()))
        .await
        .expect("first")
        .host;
    let second = app
        .save_host(input(), Some(credential()))
        .await
        .expect("second")
        .host;
    let task_app = app.clone();
    let task = tokio::spawn(async move { task_app.connect_host(first.id).await });
    provider.started.notified().await;
    assert_eq!(
        app.get_session(first.id).await.expect("first").state,
        ConnectionState::Connecting
    );
    app.connect_host(second.id).await.expect("second connected");
    app.disconnect_host(first.id).await.expect("cancel first");
    provider.release.notify_one();
    assert_eq!(
        task.await.expect("task").expect_err("cancelled").code,
        ErrorCode::Cancelled
    );
    assert!(
        audit_events(dir.path())
            .iter()
            .any(|event| event.host == first.id
                && event.operation.kind == "connection.connect"
                && event.outcome == AuditOutcome::Cancelled)
    );
    assert_eq!(
        app.get_session(first.id).await.expect("first").state,
        ConnectionState::Disconnected
    );
    assert_eq!(
        app.get_session(second.id).await.expect("second").state,
        ConnectionState::Connected
    );
    assert!(
        app.get_session(first.id)
            .await
            .expect("first")
            .discovery
            .is_none()
    );
    app.reconnect_host(first.id).await.expect("reconnect");
    assert!(
        app.get_session(first.id)
            .await
            .expect("reconnected")
            .discovery
            .is_some()
    );
}

#[tokio::test]
async fn monitoring_is_owned_by_exact_session_and_isolated_by_host() {
    let (_dir, app, _) = setup(false);
    let first = app
        .save_host(input(), Some(credential()))
        .await
        .expect("first")
        .host;
    let second = app
        .save_host(input(), Some(credential()))
        .await
        .expect("second")
        .host;
    app.connect_host(first.id).await.expect("connect first");
    app.connect_host(second.id).await.expect("connect second");
    let first_session = app
        .get_session(first.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let second_session = app
        .get_session(second.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();

    assert_eq!(
        app.sample_host_monitor(first.id, second_session)
            .await
            .expect_err("foreign session")
            .code,
        ErrorCode::Conflict
    );
    let first_sample = app
        .sample_host_monitor(first.id, first_session)
        .await
        .unwrap();
    let second_sample = app
        .sample_host_monitor(second.id, second_session)
        .await
        .unwrap();
    assert!(first_sample.cpu_usage_percent.is_none());
    assert!(second_sample.cpu_usage_percent.is_none());
    assert_eq!(app.monitor_baselines.lock().await.len(), 2);
    let next = app
        .sample_host_monitor(first.id, first_session)
        .await
        .unwrap();
    assert_eq!(next.cpu_usage_percent, Some(50.0));
}

#[tokio::test]
async fn services_require_exact_session_and_keep_hosts_independent() {
    let (_dir, app, _) = setup(false);
    let first = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    let second = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(first.id).await.unwrap();
    app.connect_host(second.id).await.unwrap();
    let first_session = app
        .get_session(first.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let second_session = app
        .get_session(second.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    assert_eq!(
        app.list_host_services(first.id, second_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    let first_snapshot = app
        .list_host_services(first.id, first_session)
        .await
        .unwrap();
    let second_snapshot = app
        .list_host_services(second.id, second_session)
        .await
        .unwrap();
    assert_eq!(first_snapshot.host_session_id, first_session);
    assert_eq!(second_snapshot.host_id, second.id);
    assert_eq!(first_snapshot.entries[0].unit, "sshd.service");
    assert_eq!(app.service_gates.lock().await.len(), 2);
    app.delete_host(first.id).await.unwrap();
    assert!(!app.service_gates.lock().await.contains_key(&first.id));
    assert!(
        app.list_host_services(second.id, second_session)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn services_reject_busy_and_delayed_old_session_after_disconnect_reconnect() {
    let (_dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let old_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    provider.services.stall.store(true, Ordering::SeqCst);
    let request_app = app.clone();
    let task =
        tokio::spawn(async move { request_app.list_host_services(host.id, old_session).await });
    provider.services.entered.acquire().await.unwrap().forget();
    assert_eq!(
        app.list_host_services(host.id, old_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    app.disconnect_host(host.id).await.unwrap();
    assert_eq!(task.await.unwrap().unwrap_err().code, ErrorCode::Cancelled);
    provider.services.stall.store(false, Ordering::SeqCst);
    app.connect_host(host.id).await.unwrap();
    let new_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    assert_ne!(old_session, new_session);
    assert_eq!(
        app.list_host_services(host.id, old_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert!(app.list_host_services(host.id, new_session).await.is_ok());
}

#[tokio::test]
async fn services_global_limit_is_non_queuing_and_shutdown_clears_gates() {
    let (_dir, app, provider) = setup(false);
    let mut hosts = Vec::new();
    for _ in 0..5 {
        let host = app
            .save_host(input(), Some(credential()))
            .await
            .unwrap()
            .host;
        app.connect_host(host.id).await.unwrap();
        let session = app
            .get_session(host.id)
            .await
            .unwrap()
            .host_session_id
            .unwrap();
        hosts.push((host.id, session));
    }
    provider.services.stall.store(true, Ordering::SeqCst);
    let tasks = hosts[..4]
        .iter()
        .map(|(host, session)| {
            let app = app.clone();
            let (host, session) = (*host, *session);
            tokio::spawn(async move { app.list_host_services(host, session).await })
        })
        .collect::<Vec<_>>();
    for _ in 0..4 {
        provider.services.entered.acquire().await.unwrap().forget();
    }
    assert_eq!(
        app.list_host_services(hosts[4].0, hosts[4].1)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    provider.services.release.add_permits(4);
    for task in tasks {
        assert!(task.await.unwrap().is_ok());
    }
    app.shutdown().await.unwrap();
    assert!(app.service_gates.lock().await.is_empty());
    assert_eq!(
        app.list_host_services(hosts[0].0, hosts[0].1)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
}

#[tokio::test]
async fn services_remote_closure_and_host_edit_cannot_restore_old_inventory() {
    let (_dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let first_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    provider.services.stall.store(true, Ordering::SeqCst);
    let request_app = app.clone();
    let request =
        tokio::spawn(async move { request_app.list_host_services(host.id, first_session).await });
    provider.services.entered.acquire().await.unwrap().forget();
    app.slot(host.id).await.data.lock().await.cancel.cancel();
    assert_eq!(
        app.get_session(host.id).await.unwrap().state,
        ConnectionState::Failed
    );
    assert_eq!(
        request.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    assert_eq!(
        app.list_host_services(host.id, first_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );

    provider.services.stall.store(false, Ordering::SeqCst);
    app.disconnect_host(host.id).await.unwrap();
    let mut edited = input();
    edited.id = Some(host.id);
    edited.display_name = "Renamed host".into();
    app.save_host(edited, None).await.unwrap();
    assert_eq!(
        app.list_host_services(host.id, first_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    app.connect_host(host.id).await.unwrap();
    let second_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    assert_ne!(first_session, second_session);
    assert!(
        app.list_host_services(host.id, second_session)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn reset_failed_plans_only_backend_observed_failed_units_and_executes_once() {
    let (dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let snapshot = app.list_host_services(host.id, session).await.unwrap();
    assert!(snapshot.entries[0].reset_failed_observation_id.is_none());
    let failed = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "broken.service")
        .unwrap();
    let observation = failed.reset_failed_observation_id.unwrap();
    let plan = app
        .plan_service_reset_failed(host.id, session, observation)
        .await
        .unwrap();
    assert_eq!(plan.unit, "broken.service");
    assert_eq!(plan.risk, OperationRisk::Moderate);
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    assert!(
        app.execute_service_try_restart(host.id, session, plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_reload(host.id, session, plan.plan_id)
            .await
            .is_err()
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    let result = app
        .execute_service_reset_failed(host.id, session, plan.plan_id)
        .await
        .unwrap();
    assert_eq!(result.outcome, ServiceResetFailedOutcome::Success);
    assert_eq!(
        result.audit_status,
        ServiceResetFailedAuditStatus::Persisted
    );
    assert_eq!(
        result.post_observation_status,
        ServiceResetFailedPostObservationStatus::Refreshed
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
    assert_eq!(
        app.execute_service_reset_failed(host.id, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
    let events = audit_events(dir.path());
    assert_eq!(
        events
            .iter()
            .filter(|event| event.operation.kind == "service.reset_failed")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .find(|event| event.operation.kind == "service.reset_failed")
            .unwrap()
            .operation
            .risk,
        OperationRisk::Moderate
    );
    let event = events
        .iter()
        .find(|event| event.operation.kind == "service.reset_failed")
        .unwrap();
    assert_eq!(event.actor, AuditActor::User);
    assert_eq!(event.outcome, AuditOutcome::Success);
    let persisted = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    for forbidden in [
        "broken.service",
        &plan.plan_id.0.to_string(),
        &observation.0.to_string(),
        "systemctl",
        "reset-failed --",
    ] {
        assert!(!persisted.contains(forbidden), "audit leaked {forbidden}");
    }
}

#[tokio::test]
async fn service_capabilities_are_operation_specific_and_try_restart_is_one_shot() {
    let (directory, app, session_transport) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let snapshot = app.list_host_services(host.id, session).await.unwrap();
    let running = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "sshd.service")
        .unwrap();
    let failed = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "broken.service")
        .unwrap();
    let restart_observation = running
        .try_restart_observation_id
        .expect("running capability");
    let reset_observation = failed
        .reset_failed_observation_id
        .expect("failed capability");
    assert!(running.reset_failed_observation_id.is_none());
    assert!(failed.try_restart_observation_id.is_none());

    assert!(
        app.plan_service_try_restart(host.id, session, reset_observation)
            .await
            .is_err()
    );
    assert!(
        app.plan_service_reset_failed(host.id, session, restart_observation)
            .await
            .is_err()
    );
    assert!(
        app.plan_service_reload(host.id, session, reset_observation)
            .await
            .is_err()
    );

    let restart = app
        .plan_service_try_restart(host.id, session, restart_observation)
        .await
        .unwrap();
    assert_eq!(restart.risk, OperationRisk::High);
    assert_eq!(restart.unit, "sshd.service");
    assert!(
        app.execute_service_reset_failed(host.id, session, restart.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_reload(host.id, session, restart.plan_id)
            .await
            .is_err()
    );
    let result = app
        .execute_service_try_restart(host.id, session, restart.plan_id)
        .await
        .unwrap();
    assert_eq!(result.outcome, ServiceTryRestartOutcome::Success);
    assert!(
        app.execute_service_try_restart(host.id, session, restart.plan_id)
            .await
            .is_err()
    );
    assert_eq!(
        session_transport.service_mutations.load(Ordering::SeqCst),
        1
    );
    let event = audit_events(directory.path())
        .into_iter()
        .find(|event| event.operation.kind == "service.try_restart")
        .expect("try-restart audit");
    assert_eq!(event.operation.risk, OperationRisk::High);
    assert_eq!(event.outcome, AuditOutcome::Success);
}

#[tokio::test]
async fn reload_capability_coexists_with_try_restart_and_remains_operation_specific() {
    let (directory, app, session_transport) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let snapshot = app.list_host_services(host.id, session).await.unwrap();
    let running = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "sshd.service")
        .unwrap();
    let reload_observation = running.reload_observation_id.expect("reload capability");
    let restart_observation = running
        .try_restart_observation_id
        .expect("restart capability");

    assert!(
        app.plan_service_reload(host.id, session, restart_observation)
            .await
            .is_err()
    );
    assert!(
        app.plan_service_try_restart(host.id, session, reload_observation)
            .await
            .is_err()
    );
    assert!(
        app.plan_service_reset_failed(host.id, session, reload_observation)
            .await
            .is_err()
    );
    let plan = app
        .plan_service_reload(host.id, session, reload_observation)
        .await
        .unwrap();
    assert_eq!(plan.risk, OperationRisk::High);
    assert!(plan.can_reload);
    assert!(
        app.execute_service_try_restart(host.id, session, plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_reset_failed(host.id, session, plan.plan_id)
            .await
            .is_err()
    );
    let result = app
        .execute_service_reload(host.id, session, plan.plan_id)
        .await
        .unwrap();
    assert_eq!(result.outcome, ServiceReloadOutcome::Success);
    assert!(
        app.execute_service_reload(host.id, session, plan.plan_id)
            .await
            .is_err()
    );
    assert_eq!(
        session_transport.service_mutations.load(Ordering::SeqCst),
        1
    );
    let event = audit_events(directory.path())
        .into_iter()
        .find(|event| event.operation.kind == "service.reload")
        .expect("reload audit");
    assert_eq!(event.operation.risk, OperationRisk::High);
    assert_eq!(event.actor, AuditActor::User);
    let persisted = std::fs::read_to_string(directory.path().join("audit.jsonl")).unwrap();
    for forbidden in [
        "sshd.service",
        &plan.plan_id.0.to_string(),
        &reload_observation.0.to_string(),
        "systemctl",
        "reload --",
    ] {
        assert!(!persisted.contains(forbidden), "audit leaked {forbidden}");
    }
}

#[tokio::test]
async fn four_operation_matrices_fail_closed_and_start_is_one_shot() {
    let (directory, app, session_transport) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let snapshot = app.list_host_services(host.id, session).await.unwrap();
    let failed = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "broken.service")
        .unwrap();
    let running = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "sshd.service")
        .unwrap();
    let inactive = snapshot
        .entries
        .iter()
        .find(|entry| entry.unit == "inactive-startable.service")
        .unwrap();
    let reset = failed.reset_failed_observation_id.unwrap();
    let restart = running.try_restart_observation_id.unwrap();
    let reload = running.reload_observation_id.unwrap();
    let start = inactive.start_observation_id.unwrap();
    assert!(failed.start_observation_id.is_none());
    assert!(running.start_observation_id.is_none());
    assert!(inactive.reset_failed_observation_id.is_none());
    assert!(inactive.try_restart_observation_id.is_none());
    assert!(inactive.reload_observation_id.is_none());

    for observation in [restart, reload, start] {
        assert!(
            app.plan_service_reset_failed(host.id, session, observation)
                .await
                .is_err()
        );
    }
    for observation in [reset, reload, start] {
        assert!(
            app.plan_service_try_restart(host.id, session, observation)
                .await
                .is_err()
        );
    }
    for observation in [reset, restart, start] {
        assert!(
            app.plan_service_reload(host.id, session, observation)
                .await
                .is_err()
        );
    }
    for observation in [reset, restart, reload] {
        assert!(
            app.plan_service_start(host.id, session, observation)
                .await
                .is_err()
        );
    }

    let reset_plan = app
        .plan_service_reset_failed(host.id, session, reset)
        .await
        .unwrap();
    assert!(
        app.execute_service_try_restart(host.id, session, reset_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_reload(host.id, session, reset_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_start(host.id, session, reset_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.discard_service_reset_failed(host.id, session, reset_plan.plan_id)
            .await
            .unwrap()
    );

    let restart_plan = app
        .plan_service_try_restart(host.id, session, restart)
        .await
        .unwrap();
    assert!(
        app.execute_service_reset_failed(host.id, session, restart_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_reload(host.id, session, restart_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_start(host.id, session, restart_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.discard_service_try_restart(host.id, session, restart_plan.plan_id)
            .await
            .unwrap()
    );

    let reload_plan = app
        .plan_service_reload(host.id, session, reload)
        .await
        .unwrap();
    assert!(
        app.execute_service_reset_failed(host.id, session, reload_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_try_restart(host.id, session, reload_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_start(host.id, session, reload_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.discard_service_reload(host.id, session, reload_plan.plan_id)
            .await
            .unwrap()
    );

    let start_plan = app
        .plan_service_start(host.id, session, start)
        .await
        .unwrap();
    assert_eq!(start_plan.unit, "inactive-startable.service");
    assert_eq!(start_plan.risk, OperationRisk::High);
    assert!(start_plan.can_start);
    assert!(
        app.execute_service_reset_failed(host.id, session, start_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_try_restart(host.id, session, start_plan.plan_id)
            .await
            .is_err()
    );
    assert!(
        app.execute_service_reload(host.id, session, start_plan.plan_id)
            .await
            .is_err()
    );
    assert_eq!(
        session_transport.service_mutations.load(Ordering::SeqCst),
        0
    );
    let result = app
        .execute_service_start(host.id, session, start_plan.plan_id)
        .await
        .unwrap();
    assert_eq!(result.outcome, ServiceStartOutcome::Success);
    assert_eq!(result.audit_status, ServiceStartAuditStatus::Persisted);
    assert_eq!(
        result.post_observation_status,
        ServiceStartPostObservationStatus::Refreshed
    );
    assert!(
        app.execute_service_start(host.id, session, start_plan.plan_id)
            .await
            .is_err()
    );
    assert_eq!(
        session_transport.service_mutations.load(Ordering::SeqCst),
        1
    );
    let event = audit_events(directory.path())
        .into_iter()
        .find(|event| event.operation.kind == "service.start")
        .expect("start audit");
    assert_eq!(event.operation.risk, OperationRisk::High);
    assert_eq!(event.actor, AuditActor::User);
    assert_eq!(event.outcome, AuditOutcome::Success);
    let persisted = std::fs::read_to_string(directory.path().join("audit.jsonl")).unwrap();
    for forbidden in [
        "inactive-startable.service",
        &start_plan.plan_id.0.to_string(),
        &start.0.to_string(),
        "systemctl",
        "start --",
    ] {
        assert!(!persisted.contains(forbidden), "audit leaked {forbidden}");
    }
}

#[tokio::test]
async fn start_revalidation_state_changes_fail_without_dispatch_and_consume_authority() {
    for (active_state, sub_state, can_start) in [
        ("active", "running", "yes"),
        ("inactive", "dead", "no"),
        ("failed", "failed", "yes"),
    ] {
        let (directory, app, provider) = setup(false);
        let (host, session) = add_connected_host(app.as_ref()).await;
        let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
        let calls_before_execution = provider.services.calls.load(Ordering::SeqCst);
        queue_service_replies(
            provider.as_ref(),
            [ServiceReply::Snapshot(start_service_snapshot(
                active_state,
                sub_state,
                can_start,
            ))],
        );

        let result = app
            .execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap();
        assert_eq!(result.outcome, ServiceStartOutcome::Failed);
        assert_eq!(result.audit_status, ServiceStartAuditStatus::Persisted);
        assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
        assert_eq!(
            provider.services.calls.load(Ordering::SeqCst),
            calls_before_execution + 2,
            "execution revalidation and one post-observation must both be fresh"
        );
        let events = audit_events(directory.path())
            .into_iter()
            .filter(|event| event.operation.kind == "service.start")
            .collect::<Vec<_>>();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].operation.risk, OperationRisk::High);
        assert_eq!(events[0].actor, AuditActor::User);
        assert_eq!(events[0].outcome, AuditOutcome::Failed);
        assert_eq!(
            app.execute_service_start(host, session, plan.plan_id)
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
    }
}

#[tokio::test]
async fn start_maps_transport_certainty_to_public_and_audit_outcomes_without_retry() {
    let cases = [
        (
            MutationTransportOutcome::CompletionConfirmed { success: false },
            ServiceStartOutcome::Failed,
            AuditOutcome::Failed,
        ),
        (
            MutationTransportOutcome::NotDispatched(
                ubgops_remote_operations::NotDispatchedReason::Cancelled,
            ),
            ServiceStartOutcome::Cancelled,
            AuditOutcome::Cancelled,
        ),
        (
            MutationTransportOutcome::CompletionUnknown(
                ubgops_remote_operations::CompletionUnknownReason::Timeout,
            ),
            ServiceStartOutcome::OutcomeUnknown,
            AuditOutcome::OutcomeUnknown,
        ),
    ];
    for (transport_outcome, expected_outcome, expected_audit) in cases {
        let (directory, app, provider) = setup(false);
        let (host, session) = add_connected_host(app.as_ref()).await;
        let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
        *provider.service_outcome.lock().unwrap() = transport_outcome;

        let result = app
            .execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap();
        assert_eq!(result.outcome, expected_outcome);
        assert_eq!(result.audit_status, ServiceStartAuditStatus::Persisted);
        assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
        let events = audit_events(directory.path())
            .into_iter()
            .filter(|event| event.operation.kind == "service.start")
            .collect::<Vec<_>>();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].outcome, expected_audit);
        assert_eq!(
            app.execute_service_start(host, session, plan.plan_id)
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn start_audit_failure_preserves_success_and_consumed_authority() {
    let (directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    let audit_path = directory.path().join("audit.jsonl");
    std::fs::remove_file(&audit_path).unwrap();
    std::fs::create_dir(&audit_path).unwrap();

    let result = app
        .execute_service_start(host, session, plan.plan_id)
        .await
        .unwrap();
    assert_eq!(result.outcome, ServiceStartOutcome::Success);
    assert_eq!(result.audit_status, ServiceStartAuditStatus::Failed);
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn start_post_observation_failure_does_not_rewrite_success_or_retry() {
    let (_directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    queue_service_replies(
        provider.as_ref(),
        [
            ServiceReply::Snapshot(DEFAULT_SERVICE_SNAPSHOT.to_owned()),
            ServiceReply::Failure,
        ],
    );

    let result = app
        .execute_service_start(host, session, plan.plan_id)
        .await
        .unwrap();
    assert_eq!(result.outcome, ServiceStartOutcome::Success);
    assert_eq!(result.audit_status, ServiceStartAuditStatus::Persisted);
    assert_eq!(
        result.post_observation_status,
        ServiceStartPostObservationStatus::Unavailable
    );
    assert!(result.snapshot.is_none());
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn start_cancellation_during_revalidation_is_cancelled_audited_and_not_dispatched() {
    let (directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    provider.services.stall.store(true, Ordering::SeqCst);
    let execution = {
        let app = Arc::clone(&app);
        tokio::spawn(async move { app.execute_service_start(host, session, plan.plan_id).await })
    };
    provider.services.entered.acquire().await.unwrap().forget();
    app.slot(host).await.data.lock().await.cancel.cancel();
    provider.services.stall.store(false, Ordering::SeqCst);
    provider.services.release.add_permits(1);

    let result = execution.await.unwrap().unwrap();
    assert_eq!(result.outcome, ServiceStartOutcome::Cancelled);
    assert_eq!(result.audit_status, ServiceStartAuditStatus::Persisted);
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    let events = audit_events(directory.path())
        .into_iter()
        .filter(|event| event.operation.kind == "service.start")
        .collect::<Vec<_>>();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].outcome, AuditOutcome::Cancelled);
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
}

#[tokio::test]
async fn start_rejects_stale_observation_and_stale_session_without_dispatch() {
    let (_directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let first = app.list_host_services(host, session).await.unwrap();
    let stale_observation = first
        .entries
        .iter()
        .find(|entry| entry.unit == "inactive-startable.service")
        .unwrap()
        .start_observation_id
        .unwrap();
    let current = app.list_host_services(host, session).await.unwrap();
    assert_eq!(
        app.plan_service_start(host, session, stale_observation)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    let current_observation = current
        .entries
        .iter()
        .find(|entry| entry.unit == "inactive-startable.service")
        .unwrap()
        .start_observation_id
        .unwrap();
    let plan = app
        .plan_service_start(host, session, current_observation)
        .await
        .unwrap();
    app.disconnect_host(host).await.unwrap();
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn start_rejects_wrong_generation_and_disconnected_state_without_dispatch() {
    for disconnected in [false, true] {
        let (_directory, app, provider) = setup(false);
        let (host, session) = add_connected_host(app.as_ref()).await;
        let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
        let slot = app.slot(host).await;
        let mut data = slot.data.lock().await;
        if disconnected {
            data.view.state = ConnectionState::Disconnected;
        } else {
            data.generation = data.generation.wrapping_add(1);
        }
        drop(data);

        assert_eq!(
            app.execute_service_start(host, session, plan.plan_id)
                .await
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test]
async fn start_transport_replacement_during_revalidation_fails_without_dispatch() {
    let (directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    provider.services.stall.store(true, Ordering::SeqCst);
    let execution = {
        let app = Arc::clone(&app);
        tokio::spawn(async move { app.execute_service_start(host, session, plan.plan_id).await })
    };
    provider.services.entered.acquire().await.unwrap().forget();
    let slot = app.slot(host).await;
    let mut data = slot.data.lock().await;
    let replacement: Arc<dyn ConnectedTransport> = provider.session(data.cancel.clone());
    data.transport = Some(replacement);
    drop(data);
    provider.services.stall.store(false, Ordering::SeqCst);
    provider.services.release.add_permits(1);

    let result = execution.await.unwrap().unwrap();
    assert_eq!(result.outcome, ServiceStartOutcome::Failed);
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    let events = audit_events(directory.path())
        .into_iter()
        .filter(|event| event.operation.kind == "service.start")
        .collect::<Vec<_>>();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].outcome, AuditOutcome::Failed);
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
}

#[tokio::test]
async fn start_shutdown_sealing_revokes_plan_and_prevents_dispatch() {
    let (_directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    app.remote_operations.begin_shutdown().unwrap();
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn start_per_host_busy_preserves_plan_for_discard() {
    let (_directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    let held = app.remote_operations.lifecycle_guard(host).await.unwrap();
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    drop(held);
    assert!(
        app.discard_service_start(host, session, plan.plan_id)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn start_global_busy_is_non_queuing_and_preserves_other_host_plan() {
    let (_directory, app, provider) = setup(false);
    let (first_host, first_session) = add_connected_host(app.as_ref()).await;
    let (second_host, second_session) = add_connected_host(app.as_ref()).await;
    let (_, first_plan) = mint_start_plan(app.as_ref(), first_host, first_session).await;
    let (_, second_plan) = mint_start_plan(app.as_ref(), second_host, second_session).await;
    provider.services.stall.store(true, Ordering::SeqCst);
    let first_execution = {
        let app = Arc::clone(&app);
        tokio::spawn(async move {
            app.execute_service_start(first_host, first_session, first_plan.plan_id)
                .await
        })
    };
    provider.services.entered.acquire().await.unwrap().forget();
    assert_eq!(
        app.execute_service_start(second_host, second_session, second_plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    provider.services.stall.store(false, Ordering::SeqCst);
    provider.services.release.add_permits(1);
    assert_eq!(
        first_execution.await.unwrap().unwrap().outcome,
        ServiceStartOutcome::Success
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
    assert!(
        app.discard_service_start(second_host, second_session, second_plan.plan_id)
            .await
            .unwrap()
    );
}

#[tokio::test(start_paused = true)]
async fn start_expired_plan_fails_closed_without_dispatch() {
    let (_directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    tokio::time::advance(ubgops_remote_operations::PLAN_TTL).await;
    tokio::task::yield_now().await;
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn start_discard_and_execute_race_has_exactly_one_authority_owner() {
    let (_directory, app, provider) = setup(false);
    let (host, session) = add_connected_host(app.as_ref()).await;
    let (_, plan) = mint_start_plan(app.as_ref(), host, session).await;
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let execution = {
        let app = Arc::clone(&app);
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            app.execute_service_start(host, session, plan.plan_id).await
        })
    };
    let discard = {
        let app = Arc::clone(&app);
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            app.discard_service_start(host, session, plan.plan_id).await
        })
    };
    barrier.wait().await;
    let execution = execution.await.unwrap();
    let discard = discard.await.unwrap();
    let dispatched = provider.service_mutations.load(Ordering::SeqCst);
    assert!(dispatched <= 1);
    assert!(execution.is_ok() || discard == Ok(true));
    assert_eq!(
        app.execute_service_start(host, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert!(
        !app.discard_service_start(host, session, plan.plan_id)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn reset_failed_discard_and_session_turnover_revoke_one_shot_authority() {
    let (_dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let snapshot = app.list_host_services(host.id, session).await.unwrap();
    let observation = snapshot.entries[1].reset_failed_observation_id.unwrap();
    let restart_observation = snapshot.entries[0].try_restart_observation_id.unwrap();
    let discarded = app
        .plan_service_reset_failed(host.id, session, observation)
        .await
        .unwrap();
    assert!(
        app.discard_service_reset_failed(host.id, session, discarded.plan_id)
            .await
            .unwrap()
    );
    assert!(
        !app.discard_service_reset_failed(host.id, session, discarded.plan_id)
            .await
            .unwrap()
    );
    let live = app
        .plan_service_reset_failed(host.id, session, observation)
        .await
        .unwrap();
    let restart = app
        .plan_service_try_restart(host.id, session, restart_observation)
        .await
        .unwrap();
    assert_eq!(
        app.execute_service_reset_failed(host.id, session, live.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    app.disconnect_host(host.id).await.unwrap();
    assert_eq!(
        app.execute_service_try_restart(host.id, session, restart.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn reset_failed_cancellation_during_revalidation_is_cancelled_audited_and_never_dispatched() {
    let (dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let snapshot = app.list_host_services(host.id, session).await.unwrap();
    let observation = snapshot.entries[1].reset_failed_observation_id.unwrap();
    let plan = app
        .plan_service_reset_failed(host.id, session, observation)
        .await
        .unwrap();
    provider.services.stall.store(true, Ordering::SeqCst);
    let executing = {
        let app = Arc::clone(&app);
        tokio::spawn(async move {
            app.execute_service_reset_failed(host.id, session, plan.plan_id)
                .await
        })
    };
    let permit = provider.services.entered.acquire().await.unwrap();
    permit.forget();
    let slot = app.slot(host.id).await;
    slot.data.lock().await.cancel.cancel();
    provider.services.release.add_permits(1);

    let result = executing.await.unwrap().unwrap();
    assert_eq!(result.outcome, ServiceResetFailedOutcome::Cancelled);
    assert_eq!(
        result.audit_status,
        ServiceResetFailedAuditStatus::Persisted
    );
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 0);
    let mutation_events = audit_events(dir.path())
        .into_iter()
        .filter(|event| event.operation.kind == "service.reset_failed")
        .collect::<Vec<_>>();
    assert_eq!(mutation_events.len(), 1);
    assert_eq!(mutation_events[0].outcome, AuditOutcome::Cancelled);
    assert_eq!(
        app.execute_service_reset_failed(host.id, session, plan.plan_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
}

#[tokio::test]
async fn reset_failed_audit_failure_does_not_change_confirmed_remote_truth_or_retry() {
    let (dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let snapshot = app.list_host_services(host.id, session).await.unwrap();
    let observation = snapshot.entries[1].reset_failed_observation_id.unwrap();
    let plan = app
        .plan_service_reset_failed(host.id, session, observation)
        .await
        .unwrap();
    let audit_path = dir.path().join("audit.jsonl");
    std::fs::remove_file(&audit_path).unwrap();
    std::fs::create_dir(&audit_path).unwrap();
    let result = app
        .execute_service_reset_failed(host.id, session, plan.plan_id)
        .await
        .unwrap();
    assert_eq!(result.outcome, ServiceResetFailedOutcome::Success);
    assert_eq!(result.audit_status, ServiceResetFailedAuditStatus::Failed);
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn reset_failed_audits_failed_cancelled_and_unknown_without_sensitive_metadata() {
    let (dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let cases = [
        (
            MutationTransportOutcome::CompletionConfirmed { success: false },
            ServiceResetFailedOutcome::Failed,
            AuditOutcome::Failed,
        ),
        (
            MutationTransportOutcome::NotDispatched(
                ubgops_remote_operations::NotDispatchedReason::Cancelled,
            ),
            ServiceResetFailedOutcome::Cancelled,
            AuditOutcome::Cancelled,
        ),
        (
            MutationTransportOutcome::CompletionUnknown(
                ubgops_remote_operations::CompletionUnknownReason::Timeout,
            ),
            ServiceResetFailedOutcome::OutcomeUnknown,
            AuditOutcome::OutcomeUnknown,
        ),
    ];
    for (transport_outcome, expected, audit_outcome) in cases {
        *provider.service_outcome.lock().unwrap() = transport_outcome;
        let snapshot = app.list_host_services(host.id, session).await.unwrap();
        let observation = snapshot.entries[1].reset_failed_observation_id.unwrap();
        let plan = app
            .plan_service_reset_failed(host.id, session, observation)
            .await
            .unwrap();
        let result = app
            .execute_service_reset_failed(host.id, session, plan.plan_id)
            .await
            .unwrap();
        assert_eq!(result.outcome, expected);
        assert_eq!(
            audit_events(dir.path()).last().unwrap().outcome,
            audit_outcome
        );
    }
    assert_eq!(provider.service_mutations.load(Ordering::SeqCst), 3);
    let persisted = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(!persisted.contains("broken.service"));
    assert!(!persisted.contains("systemctl"));
}

#[tokio::test]
async fn network_requires_exact_session_keeps_hosts_independent_and_cleans_deleted_gate() {
    let (_dir, app, _) = setup(false);
    let first = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    let second = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(first.id).await.unwrap();
    app.connect_host(second.id).await.unwrap();
    let first_session = app
        .get_session(first.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let second_session = app
        .get_session(second.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    assert_eq!(
        app.list_host_network(first.id, second_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    let first_snapshot = app
        .list_host_network(first.id, first_session)
        .await
        .unwrap();
    let second_snapshot = app
        .list_host_network(second.id, second_session)
        .await
        .unwrap();
    assert_eq!(first_snapshot.host_session_id, first_session);
    assert_eq!(first_snapshot.entries[0].name, "lo");
    assert_eq!(second_snapshot.host_id, second.id);
    assert_eq!(app.network_gates.lock().await.len(), 2);
    app.delete_host(first.id).await.unwrap();
    assert!(!app.network_gates.lock().await.contains_key(&first.id));
    assert!(
        app.list_host_network(second.id, second_session)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn network_busy_request_disconnect_and_reconnect_cannot_publish_old_session() {
    let (_dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let old_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    provider.network.stall.store(true, Ordering::SeqCst);
    let request_app = app.clone();
    let request =
        tokio::spawn(async move { request_app.list_host_network(host.id, old_session).await });
    provider.network.entered.acquire().await.unwrap().forget();
    assert_eq!(
        app.list_host_network(host.id, old_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    app.disconnect_host(host.id).await.unwrap();
    provider.network.release.add_permits(1);
    assert_eq!(
        request.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    provider.network.stall.store(false, Ordering::SeqCst);
    app.connect_host(host.id).await.unwrap();
    let new_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    assert_ne!(old_session, new_session);
    assert_eq!(
        app.list_host_network(host.id, old_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert!(app.list_host_network(host.id, new_session).await.is_ok());
}

#[tokio::test]
async fn network_global_limit_is_non_queuing_and_shutdown_clears_gates() {
    let (_dir, app, provider) = setup(false);
    let mut hosts = Vec::new();
    for _ in 0..5 {
        let host = app
            .save_host(input(), Some(credential()))
            .await
            .unwrap()
            .host;
        app.connect_host(host.id).await.unwrap();
        let session = app
            .get_session(host.id)
            .await
            .unwrap()
            .host_session_id
            .unwrap();
        hosts.push((host.id, session));
    }
    provider.network.stall.store(true, Ordering::SeqCst);
    let requests = hosts[..4]
        .iter()
        .map(|(host, session)| {
            let app = app.clone();
            let (host, session) = (*host, *session);
            tokio::spawn(async move { app.list_host_network(host, session).await })
        })
        .collect::<Vec<_>>();
    for _ in 0..4 {
        provider.network.entered.acquire().await.unwrap().forget();
    }
    assert_eq!(
        app.list_host_network(hosts[4].0, hosts[4].1)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    provider.network.release.add_permits(4);
    for request in requests {
        assert!(request.await.unwrap().is_ok());
    }
    app.shutdown().await.unwrap();
    assert!(app.network_gates.lock().await.is_empty());
    assert_eq!(
        app.list_host_network(hosts[0].0, hosts[0].1)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
}

#[tokio::test]
async fn network_remote_closure_edit_and_mutation_admission_reject_old_authority() {
    let (_dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let old_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    let mutation = app.mutation.lock().await;
    assert_eq!(
        app.list_host_network(host.id, old_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    drop(mutation);
    provider.network.stall.store(true, Ordering::SeqCst);
    let request_app = app.clone();
    let request =
        tokio::spawn(async move { request_app.list_host_network(host.id, old_session).await });
    provider.network.entered.acquire().await.unwrap().forget();
    app.slot(host.id).await.data.lock().await.cancel.cancel();
    assert_eq!(
        app.get_session(host.id).await.unwrap().state,
        ConnectionState::Failed
    );
    provider.network.release.add_permits(1);
    assert_eq!(
        request.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    provider.network.stall.store(false, Ordering::SeqCst);
    app.disconnect_host(host.id).await.unwrap();
    let mut edited = input();
    edited.id = Some(host.id);
    edited.display_name = "Renamed host".into();
    app.save_host(edited, None).await.unwrap();
    assert_eq!(
        app.list_host_network(host.id, old_session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    app.connect_host(host.id).await.unwrap();
    let next_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    assert_ne!(old_session, next_session);
    assert!(app.list_host_network(host.id, next_session).await.is_ok());
}

#[tokio::test]
async fn deleting_host_during_network_read_revokes_result_and_removes_gate() {
    let (_dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    provider.network.stall.store(true, Ordering::SeqCst);
    let request_app = app.clone();
    let request =
        tokio::spawn(async move { request_app.list_host_network(host.id, session).await });
    provider.network.entered.acquire().await.unwrap().forget();
    app.delete_host(host.id).await.unwrap();
    assert!(!app.network_gates.lock().await.contains_key(&host.id));
    provider.network.release.add_permits(1);
    assert_eq!(
        request.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    assert_eq!(
        app.list_host_network(host.id, session)
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
}

#[tokio::test]
async fn disconnect_cancels_delayed_monitoring_and_reconnect_resets_baseline() {
    let (_dir, app, provider) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("host")
        .host;
    app.connect_host(host.id).await.expect("connect");
    let old_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    app.sample_host_monitor(host.id, old_session).await.unwrap();
    provider.monitor.stall.store(true, Ordering::SeqCst);
    let sample_app = app.clone();
    let task =
        tokio::spawn(async move { sample_app.sample_host_monitor(host.id, old_session).await });
    provider.monitor.started.notified().await;
    app.disconnect_host(host.id).await.expect("disconnect");
    assert_eq!(
        task.await.unwrap().expect_err("cancelled sample").code,
        ErrorCode::Cancelled
    );
    assert!(!app.monitor_baselines.lock().await.contains_key(&host.id));

    app.connect_host(host.id).await.expect("reconnect");
    let new_session = app
        .get_session(host.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    assert_ne!(old_session, new_session);
    assert_eq!(
        app.sample_host_monitor(host.id, old_session)
            .await
            .expect_err("old ownership")
            .code,
        ErrorCode::Conflict
    );
    assert!(
        app.sample_host_monitor(host.id, new_session)
            .await
            .unwrap()
            .cpu_usage_percent
            .is_none()
    );
    tokio::time::sleep(Duration::from_millis(20)).await;
    let second_sample = app
        .sample_host_monitor(host.id, new_session)
        .await
        .expect("second sample after reconnect");
    let disk_io = second_sample.disk_io.expect("disk I/O rate after baseline");
    assert_eq!(disk_io.primary_device.as_deref(), Some("sda"));
    assert_eq!((disk_io.primary_major, disk_io.primary_minor), (8, 0));
    assert_eq!(disk_io.primary_kind, DiskDeviceKind::VirtualDisk);
    assert_eq!(disk_io.primary_size_sectors, 16_777_216);
    assert_eq!(
        disk_io.primary_sysfs_path,
        "../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sda"
    );
    assert_eq!(disk_io.primary_disk_seq.as_deref(), Some("10"));
    assert_eq!(disk_io.primary_device_id.as_deref(), Some("naa.0001"));
    assert!(!disk_io.is_root_backing);
    assert!(disk_io.read_bytes_per_second > 0.0);
    assert!(disk_io.write_bytes_per_second > 0.0);
    assert!(second_sample.warnings.is_empty());
    app.delete_host(host.id).await.expect("delete");
    assert!(!app.monitor_baselines.lock().await.contains_key(&host.id));
    assert!(!app.monitor_gates.lock().await.contains_key(&host.id));
}

#[tokio::test]
async fn repeated_connect_and_shutdown_leave_no_live_or_stale_session() {
    let (_dir, app, provider) = setup(true);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("host")
        .host;
    let task_app = app.clone();
    let task = tokio::spawn(async move { task_app.connect_host(host.id).await });
    provider.started.notified().await;
    assert_eq!(
        app.connect_host(host.id)
            .await
            .expect_err("repeat connect")
            .code,
        ErrorCode::Conflict
    );
    app.shutdown().await.unwrap();
    assert_eq!(
        app.get_session(host.id).await.expect("session").state,
        ConnectionState::Disconnected
    );
    provider.release.notify_one();
    assert_eq!(
        task.await
            .expect("connect task")
            .expect_err("cancelled")
            .code,
        ErrorCode::Cancelled
    );
    let session = app.get_session(host.id).await.expect("final session");
    assert_eq!(session.state, ConnectionState::Disconnected);
    assert!(session.discovery.is_none());

    let (_dir, connected_app, _) = setup(false);
    let connected_host = connected_app
        .save_host(input(), Some(credential()))
        .await
        .expect("connected host")
        .host;
    connected_app
        .connect_host(connected_host.id)
        .await
        .expect("connect");
    let connection_id = connected_app
        .get_session(connected_host.id)
        .await
        .expect("connected session")
        .host_session_id
        .expect("connection identity");
    connected_app
        .sample_host_monitor(connected_host.id, connection_id)
        .await
        .expect("monitor baseline");
    connected_app.shutdown().await.unwrap();
    assert!(connected_app.monitor_baselines.lock().await.is_empty());
    assert!(connected_app.monitor_gates.lock().await.is_empty());
    assert_eq!(
        connected_app
            .get_session(connected_host.id)
            .await
            .expect("shutdown session")
            .state,
        ConnectionState::Disconnected
    );
}

#[tokio::test]
async fn trust_requires_exact_current_challenge_and_is_cleared_by_edit() {
    let (_dir, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("host")
        .host;
    let challenge = HostKeyChallenge {
        hostname: "localhost".into(),
        port: 22,
        algorithm: "ssh-ed25519".into(),
        fingerprint: format!("SHA256:{}", "A".repeat(43)),
        previous_fingerprint: None,
    };
    assert_eq!(
        app.trust_host_key(host.id, challenge.clone())
            .await
            .expect_err("not pending")
            .code,
        ErrorCode::Conflict
    );
    let slot = app.slot(host.id).await;
    {
        let mut data = slot.data.lock().await;
        data.view.state = ConnectionState::AwaitingTrust;
        data.view.error = Some(AppError {
            code: ErrorCode::UnknownHostKey,
            message: "Verify server".into(),
            host_key: Some(Box::new(challenge.clone())),
        });
    }
    let mut forged = challenge.clone();
    forged.port = 2222;
    assert!(app.trust_host_key(host.id, forged).await.is_err());
    let mut edit = input();
    edit.id = Some(host.id);
    edit.connection.hostname = "other-host".into();
    app.save_host(edit, None).await.expect("edit");
    assert!(app.trust_host_key(host.id, challenge).await.is_err());
    assert!(
        app.known_hosts
            .fingerprint("localhost", 22)
            .expect("pins")
            .is_none()
    );
}

#[tokio::test]
async fn locked_secure_store_does_not_create_metadata() {
    struct Locked;
    impl SecretStore for Locked {
        fn put(&self, _: HostId, _: &Credential) -> Result<(), AppError> {
            Err(AppError::new(ErrorCode::SecureStorage, "Locked"))
        }
        fn get(&self, _: HostId) -> Result<Credential, AppError> {
            Err(AppError::new(ErrorCode::SecureStorage, "Locked"))
        }
        fn delete(&self, _: HostId) -> Result<(), AppError> {
            Ok(())
        }
    }
    let (_dir, app, _) = setup(false);
    let mut app = Arc::try_unwrap(app).ok().expect("owned application");
    app.secrets = Arc::new(Locked);
    assert_eq!(
        app.save_host(input(), Some(credential()))
            .await
            .expect_err("locked")
            .code,
        ErrorCode::SecureStorage
    );
    assert!(app.list_hosts().expect("list").is_empty());
}

fn audit_events(directory: &Path) -> Vec<AuditEvent> {
    std::fs::read_to_string(directory.join("audit.jsonl"))
        .expect("audit log")
        .lines()
        .map(|line| serde_json::from_str(line).expect("structured event"))
        .collect()
}

#[tokio::test]
async fn authentication_switch_requires_matching_new_credentials_and_preserves_revisions() {
    let (_dir, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("create")
        .host;
    let first = app.repository.get(host.id).expect("stored");
    let mut edit = input();
    edit.id = Some(host.id);
    edit.display_name = "Metadata-only edit".into();
    app.save_host(edit.clone(), None)
        .await
        .expect("retain credentials");
    assert_eq!(
        app.repository.get(host.id).expect("stored").credential_id,
        first.credential_id
    );
    edit.connection.authentication = AuthenticationMethod::PrivateKey;
    assert_eq!(
        app.save_host(edit.clone(), None)
            .await
            .expect_err("new auth needs new secret")
            .code,
        ErrorCode::Validation
    );
    assert_eq!(
        app.save_host(edit.clone(), Some(credential()))
            .await
            .expect_err("password does not match key auth")
            .code,
        ErrorCode::Validation
    );
    assert_eq!(
        app.repository
            .get(host.id)
            .expect("unchanged method")
            .host
            .connection
            .authentication,
        AuthenticationMethod::Password
    );
    assert!(app.secrets.get(first.credential_id).is_ok());
    app.save_host(
        edit,
        Some(CredentialInput {
            password: None,
            private_key: Some("test-only-private-key-material".into()),
            passphrase: Some("test-only-passphrase".into()),
        }),
    )
    .await
    .expect("switch method");
    let updated = app.repository.get(host.id).expect("updated");
    assert_ne!(updated.credential_id, first.credential_id);
    assert!(app.secrets.get(first.credential_id).is_err());
    let loaded = app
        .secrets
        .get(updated.credential_id)
        .expect("new credentials");
    assert!(loaded.password.is_none());
    assert_eq!(
        loaded.private_key.as_ref().map(|value| value.as_str()),
        Some("test-only-private-key-material")
    );
}

struct SlowRefreshSession {
    closed: AtomicBool,
    started: Notify,
    release: Notify,
}
#[async_trait]
impl RemoteSession for SlowRefreshSession {
    async fn execute(&self, _: ReadOnlyCommand, _: CancellationToken) -> Result<String, AppError> {
        self.started.notify_one();
        self.release.notified().await;
        Ok("stale-hostname".into())
    }
    async fn disconnect(&self) -> Result<(), AppError> {
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}
#[async_trait]
impl TerminalConnector for SlowRefreshSession {
    async fn open_terminal(
        &self,
        _: TerminalSize,
        _: CancellationToken,
    ) -> Result<Arc<dyn TerminalChannel>, AppError> {
        Err(AppError::new(
            ErrorCode::TerminalUnavailable,
            "Test terminal unavailable.",
        ))
    }
}
#[async_trait]
impl ubgops_sftp::SftpConnector for SlowRefreshSession {
    async fn open_sftp(
        &self,
        _: HostId,
        _: HostSessionId,
    ) -> Result<Arc<dyn ubgops_sftp::SftpClient>, AppError> {
        Err(AppError::new(
            ErrorCode::SftpUnavailable,
            "SFTP is unavailable in this test provider.",
        ))
    }
}
#[async_trait]
impl MutationTransport<SystemdResetFailed> for SlowRefreshSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdResetFailed>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}
#[async_trait]
impl MutationTransport<SystemdTryRestart> for SlowRefreshSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdTryRestart>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}

#[async_trait]
impl MutationTransport<SystemdReload> for SlowRefreshSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdReload>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}
#[async_trait]
impl MutationTransport<SystemdStart> for SlowRefreshSession {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdStart>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}

#[tokio::test]
async fn remote_closure_during_refresh_cannot_publish_stale_metrics_and_is_audited() {
    let (dir, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("host")
        .host;
    app.connect_host(host.id).await.expect("connect");
    let transport = Arc::new(SlowRefreshSession {
        closed: AtomicBool::new(false),
        started: Notify::new(),
        release: Notify::new(),
    });
    app.slot(host.id).await.data.lock().await.transport = Some(transport.clone());
    let task_app = app.clone();
    let refresh = tokio::spawn(async move { task_app.refresh_host(host.id).await });
    transport.started.notified().await;
    assert_eq!(
        app.refresh_host(host.id)
            .await
            .expect_err("concurrent refresh")
            .code,
        ErrorCode::Conflict
    );
    transport.closed.store(true, Ordering::SeqCst);
    let observed = app.get_session(host.id).await.expect("closure observed");
    assert_eq!(observed.state, ConnectionState::Failed);
    assert!(observed.discovery.is_none());
    assert!(observed.capabilities.is_empty());
    transport.release.notify_one();
    assert_eq!(
        refresh
            .await
            .expect("refresh task")
            .expect_err("stale generation")
            .code,
        ErrorCode::Cancelled
    );
    let observed = app.get_session(host.id).await.expect("final state");
    assert_eq!(observed.state, ConnectionState::Failed);
    assert!(observed.discovery.is_none());
    assert!(!app.slot(host.id).await.data.lock().await.refreshing);
    assert!(
        audit_events(dir.path())
            .iter()
            .any(|event| event.operation.kind == "discovery.refresh"
                && event.outcome == AuditOutcome::Cancelled)
    );
}

#[tokio::test]
async fn committed_host_edit_invalidates_trust_even_when_old_secret_cleanup_fails() {
    struct FailingDelete(Arc<dyn SecretStore>);
    impl SecretStore for FailingDelete {
        fn put(&self, id: HostId, value: &Credential) -> Result<(), AppError> {
            self.0.put(id, value)
        }
        fn get(&self, id: HostId) -> Result<Credential, AppError> {
            self.0.get(id)
        }
        fn delete(&self, _: HostId) -> Result<(), AppError> {
            Err(AppError::new(
                ErrorCode::SecureStorage,
                "Test cleanup failure",
            ))
        }
    }
    let (_dir, app, _) = setup(false);
    let mut app = Arc::try_unwrap(app).ok().expect("owned application");
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("host")
        .host;
    let challenge = HostKeyChallenge {
        hostname: "localhost".into(),
        port: 22,
        algorithm: "ssh-ed25519".into(),
        fingerprint: format!("SHA256:{}", "A".repeat(43)),
        previous_fingerprint: None,
    };
    let slot = app.slot(host.id).await;
    {
        let mut data = slot.data.lock().await;
        data.view.state = ConnectionState::AwaitingTrust;
        data.view.error = Some(AppError {
            code: ErrorCode::UnknownHostKey,
            message: "Trust required".into(),
            host_key: Some(Box::new(challenge.clone())),
        });
    }
    app.secrets = Arc::new(FailingDelete(app.secrets.clone()));
    let mut edit = input();
    edit.id = Some(host.id);
    edit.connection.hostname = "new-endpoint".into();
    let save_res = app
        .save_host(edit, Some(credential()))
        .await
        .expect("cleanup failure must not fail committed host save");
    assert_eq!(save_res.audit_status, AuditWriteStatus::Persisted);
    assert!(save_res.cleanup_warning.is_some());
    let stored = app.repository.get(host.id).expect("committed metadata");
    assert_eq!(stored.host.connection.hostname, "new-endpoint");
    assert!(app.secrets.get(stored.credential_id).is_ok());
    assert_eq!(
        app.get_session(host.id).await.expect("session").state,
        ConnectionState::Disconnected
    );
    assert_eq!(
        app.trust_host_key(host.id, challenge)
            .await
            .expect_err("old challenge invalidated")
            .code,
        ErrorCode::Conflict
    );
}

#[tokio::test]
async fn terminals_bind_to_one_connection_and_reconnect_never_reuses_them() {
    let (_dir, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .expect("host")
        .host;
    app.connect_host(host.id).await.expect("connect");
    let first = app
        .open_terminal(host.id, terminal_size())
        .await
        .expect("first terminal");
    assert_eq!(first.state, TerminalState::Open);

    app.disconnect_host(host.id).await.expect("disconnect");
    let ended = app.list_terminals(host.id).await.expect("ended terminals");
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].state, TerminalState::Disconnected);

    app.connect_host(host.id).await.expect("reconnect");
    let second = app
        .open_terminal(host.id, terminal_size())
        .await
        .expect("new terminal");
    assert_ne!(first.host_session_id, second.host_session_id);
    assert_ne!(first.id, second.id);
    assert_eq!(
        app.resize_terminal(host.id, first.host_session_id, first.id, terminal_size(),)
            .await
            .expect_err("old PTY cannot attach to new connection")
            .code,
        ErrorCode::TerminalUnavailable
    );
    assert_eq!(
        app.list_terminals(host.id).await.expect("sessions").len(),
        2
    );
}

struct LifecycleSftpClient {
    info: SftpSessionInfo,
    closes: AtomicUsize,
    identity_calls: AtomicUsize,
    stall_plan_identity: AtomicBool,
    stall_plan_stat: AtomicBool,
    stall_editor_read: AtomicBool,
    stall_readonly_read: AtomicBool,
    readonly_payload: std::sync::Mutex<Result<Vec<u8>, AppError>>,
    plan_remote_started: Notify,
    plan_remote_release: Notify,
    closed: Notify,
    upload_failures: std::sync::Mutex<std::collections::VecDeque<ubgops_sftp::StagedUploadFailure>>,
    stall_owned_upload: AtomicBool,
    upload_started: Notify,
    cleanup_started: Notify,
    cleanup_release: Notify,
    cleanup_calls: AtomicUsize,
    cleanup_after_close: AtomicBool,
    fail_cleanup: AtomicBool,
    complete_upload: AtomicBool,
    commit_started: Notify,
    commit_release: Notify,
    retired: AtomicBool,
    editor_bytes_override: std::sync::Mutex<Option<Vec<u8>>>,
}

impl LifecycleSftpClient {
    fn new(host_id: HostId, host_session_id: HostSessionId) -> Arc<Self> {
        Arc::new(Self {
            info: SftpSessionInfo {
                id: SftpSessionId::new(),
                host_id,
                host_session_id,
                protocol_version: 3,
                extensions: vec![
                    SftpExtension {
                        name: "hardlink@openssh.com".into(),
                        version: "1".into(),
                    },
                    SftpExtension {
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
                root_path: "/tmp".into(),
                observation_revision: 0,
            },
            closes: AtomicUsize::new(0),
            identity_calls: AtomicUsize::new(0),
            stall_plan_identity: AtomicBool::new(false),
            stall_plan_stat: AtomicBool::new(false),
            stall_editor_read: AtomicBool::new(false),
            stall_readonly_read: AtomicBool::new(false),
            readonly_payload: std::sync::Mutex::new(Ok(b"\xef\xbb\xbfhello\r\n".to_vec())),
            plan_remote_started: Notify::new(),
            plan_remote_release: Notify::new(),
            closed: Notify::new(),
            upload_failures: std::sync::Mutex::new(std::collections::VecDeque::new()),
            stall_owned_upload: AtomicBool::new(false),
            upload_started: Notify::new(),
            cleanup_started: Notify::new(),
            cleanup_release: Notify::new(),
            cleanup_calls: AtomicUsize::new(0),
            cleanup_after_close: AtomicBool::new(false),
            fail_cleanup: AtomicBool::new(false),
            complete_upload: AtomicBool::new(false),
            commit_started: Notify::new(),
            commit_release: Notify::new(),
            retired: AtomicBool::new(false),
            editor_bytes_override: std::sync::Mutex::new(None),
        })
    }
}

fn unused_sftp() -> AppError {
    AppError::new(ErrorCode::SftpProtocol, "Unused lifecycle-test operation.")
}

#[async_trait]
impl ubgops_sftp::SftpClient for LifecycleSftpClient {
    fn info(&self) -> SftpSessionInfo {
        self.info.clone()
    }
    async fn list(&self, _: &str, _: CancellationToken) -> Result<DirectoryListing, AppError> {
        Err(unused_sftp())
    }
    async fn stat(&self, path: &str) -> Result<RemoteEntry, AppError> {
        if self.stall_plan_stat.swap(false, Ordering::SeqCst) {
            self.plan_remote_started.notify_one();
            self.plan_remote_release.notified().await;
        }
        if path != "/tmp/remote-source.bin" {
            return Err(unused_sftp());
        }
        Ok(RemoteEntry {
            name: "remote-source.bin".into(),
            display_name: "remote-source.bin".into(),
            path: path.into(),
            kind: RemoteEntryKind::File,
            size_bytes: Some("4".into()),
            modified_at: None,
            permissions: None,
            uid: None,
            gid: None,
        })
    }
    async fn identity(&self, path: &str) -> Result<Option<ubgops_sftp::EntryIdentity>, AppError> {
        self.identity_calls.fetch_add(1, Ordering::SeqCst);
        if self.stall_plan_identity.swap(false, Ordering::SeqCst) {
            self.plan_remote_started.notify_one();
            self.plan_remote_release.notified().await;
        }
        Ok(
            (path == "/tmp/remote-source.bin").then_some(ubgops_sftp::EntryIdentity {
                kind: RemoteEntryKind::File,
                size: Some(4),
                modified: Some(1),
            }),
        )
    }
    async fn editor_revision(&self, path: &str) -> Result<ubgops_sftp::EditorRevision, AppError> {
        if !matches!(
            path,
            "/tmp/editor.txt" | "/tmp/editor-second.txt" | "/tmp/single.txt"
        ) {
            return Err(unused_sftp());
        }
        Ok(ubgops_sftp::EditorRevision {
            identity: ubgops_sftp::EntryIdentity {
                kind: RemoteEntryKind::File,
                size: Some(4),
                modified: Some(1),
            },
            raw_mode: 0o100640,
            uid: 1000,
            gid: 1000,
        })
    }
    async fn read_editor_bytes(&self, path: &str) -> Result<Vec<u8>, AppError> {
        if !matches!(
            path,
            "/tmp/editor.txt" | "/tmp/editor-second.txt" | "/tmp/single.txt"
        ) {
            return Err(unused_sftp());
        }
        if self.stall_editor_read.swap(false, Ordering::SeqCst) {
            self.plan_remote_started.notify_one();
            self.plan_remote_release.notified().await;
        }
        if let Some(override_bytes) = self.editor_bytes_override.lock().unwrap().clone() {
            return Ok(override_bytes);
        }
        Ok(b"data".to_vec())
    }
    async fn read_only_file_bytes(
        &self,
        _path: &str,
        cancel: CancellationToken,
    ) -> Result<ubgops_sftp::ReadOnlyFileBytes, AppError> {
        if self.stall_readonly_read.swap(false, Ordering::SeqCst) {
            self.plan_remote_started.notify_one();
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    return Err(AppError::new(
                        ErrorCode::Cancelled,
                        "Read-only file loading was cancelled.",
                    ));
                }
                _ = self.plan_remote_release.notified() => {}
            }
        }
        let bytes = self.readonly_payload.lock().unwrap().clone()?;
        Ok(ubgops_sftp::ReadOnlyFileBytes {
            bytes,
            modified_at: Some("2026-11-25T12:00:00Z".into()),
            permissions: Some("-rw-r--r--".into()),
        })
    }
    async fn preserve_editor_metadata(
        &self,
        _: &str,
        _: &ubgops_sftp::EditorRevision,
    ) -> Result<(), AppError> {
        Ok(())
    }
    async fn create_dir(&self, _: &str) -> Result<(), AppError> {
        Err(unused_sftp())
    }
    async fn create_empty_file(&self, _: &str) -> Result<(), AppError> {
        Ok(())
    }
    async fn remove_file(&self, _: &str) -> Result<(), AppError> {
        Err(unused_sftp())
    }
    async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
        Err(unused_sftp())
    }
    async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
        Err(unused_sftp())
    }
    async fn upload_staged(
        &self,
        _: &mut (dyn AsyncRead + Unpin + Send),
        _: &str,
        ownership: ubgops_sftp::StagingOwnership,
        cancel: CancellationToken,
        progress: ubgops_sftp::Progress,
    ) -> ubgops_sftp::StagedUploadResult {
        if self.stall_owned_upload.load(Ordering::SeqCst) {
            ownership.mark_owned();
            progress(8);
            self.upload_started.notify_one();
            cancel.cancelled().await;
            return Err(ubgops_sftp::StagedUploadFailure::OwnedFailure(
                AppError::new(ErrorCode::Cancelled, "Upload cancelled."),
            ));
        }
        if self.complete_upload.load(Ordering::SeqCst) {
            ownership.mark_owned();
            progress(8);
            return Ok(8);
        }
        let failure = self
            .upload_failures
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| ubgops_sftp::StagedUploadFailure::NotCreated(unused_sftp()));
        if matches!(failure, ubgops_sftp::StagedUploadFailure::OwnedFailure(_)) {
            ownership.mark_owned();
        }
        Err(failure)
    }
    async fn download(
        &self,
        _: &str,
        _: Option<&ubgops_sftp::EntryIdentity>,
        _: u64,
        _: &mut (dyn AsyncWrite + Unpin + Send),
        _: CancellationToken,
        _: ubgops_sftp::Progress,
    ) -> Result<u64, AppError> {
        Err(unused_sftp())
    }
    async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
        if self.complete_upload.load(Ordering::SeqCst) {
            self.commit_started.notify_one();
            self.commit_release.notified().await;
            Ok(())
        } else {
            Err(unused_sftp())
        }
    }
    async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
        Err(unused_sftp())
    }
    async fn remove_owned_staging(&self, _: &str) -> Result<ubgops_sftp::StagingCleanup, AppError> {
        self.cleanup_calls.fetch_add(1, Ordering::SeqCst);
        if self.closes.load(Ordering::SeqCst) != 0 {
            self.cleanup_after_close.store(true, Ordering::SeqCst);
        }
        self.cleanup_started.notify_one();
        if self.stall_owned_upload.load(Ordering::SeqCst) {
            self.cleanup_release.notified().await;
        }
        if self.fail_cleanup.load(Ordering::SeqCst) {
            Err(AppError::new(
                ErrorCode::SftpDenied,
                "Cleanup REMOVE denied.",
            ))
        } else if self.cleanup_after_close.load(Ordering::SeqCst) {
            Err(AppError::new(
                ErrorCode::Connection,
                "Cleanup ran after SFTP close.",
            ))
        } else {
            Ok(ubgops_sftp::StagingCleanup::Removed)
        }
    }
    fn is_retired(&self) -> bool {
        self.retired.load(Ordering::Acquire)
    }
    async fn retire_channel(&self) {
        self.retired.store(true, Ordering::Release);
    }
    async fn close(&self) {
        self.retired.store(true, Ordering::Release);
        self.closes.fetch_add(1, Ordering::SeqCst);
        self.closed.notify_one();
    }
}

#[tokio::test]
async fn disconnect_cannot_revoke_before_inflight_upload_plan_is_published() {
    let (_profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session_id = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, session_id);
    client.stall_plan_identity.store(true, Ordering::SeqCst);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("pending.bin");
    std::fs::write(&path, b"pending upload").unwrap();
    let source =
        ubgops_sftp::open_local_source(path.canonicalize().unwrap(), "pending.bin".into()).unwrap();
    let source_handle = Arc::downgrade(&source.handle);
    let planning_app = app.clone();
    let sftp_id = client.info.id;
    let planning = tokio::spawn(async move {
        planning_app
            .plan_upload(
                host.id,
                session_id,
                sftp_id,
                vec![source],
                "/tmp".into(),
                ConflictPolicy::Replace,
            )
            .await
    });
    let plan = finish_plan_before_disconnect(&app, host.id, session_id, &client, planning).await;
    assert!(
        source_handle.upgrade().is_none(),
        "the local source handle survived disconnect"
    );
    app.connect_host(host.id).await.unwrap();
    let new_session = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let new_client = LifecycleSftpClient::new(host.id, new_session);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, new_client.clone());
    assert_ne!(new_session, session_id);
    assert!(
        app.execute_file_plan(host.id, new_session, new_client.info.id, plan.id)
            .await
            .is_err()
    );
    assert!(
        app.execute_file_plan(host.id, session_id, sftp_id, plan.id)
            .await
            .is_err()
    );
}

async fn setup_editor_lifecycle() -> (
    tempfile::TempDir,
    Arc<Application>,
    HostId,
    HostSessionId,
    Arc<LifecycleSftpClient>,
) {
    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let connection = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, connection);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    (profile, app, host.id, connection, client)
}

#[tokio::test]
async fn editor_document_and_save_plan_are_revoked_after_reconnect() {
    let (_profile, app, host, connection, client) = setup_editor_lifecycle().await;
    let first = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/editor.txt".into())
        .await
        .unwrap();
    let plan = app
        .plan_remote_text_save(
            host,
            connection,
            client.info.id,
            first.id,
            "new-data".into(),
        )
        .await
        .unwrap();
    let still_open = app
        .open_remote_text_file(
            host,
            connection,
            client.info.id,
            "/tmp/editor-second.txt".into(),
        )
        .await
        .unwrap();
    app.disconnect_host(host).await.unwrap();
    app.connect_host(host).await.unwrap();
    let new_connection = app
        .slot(host)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let new_client = LifecycleSftpClient::new(host, new_connection);
    app.sftp_sessions
        .lock()
        .await
        .insert(host, new_client.clone());
    assert_ne!(connection, new_connection);
    assert!(
        app.plan_remote_text_save(
            host,
            connection,
            client.info.id,
            still_open.id,
            "new-data".into()
        )
        .await
        .is_err()
    );
    assert!(
        app.plan_remote_text_save(
            host,
            new_connection,
            new_client.info.id,
            still_open.id,
            "new-data".into()
        )
        .await
        .is_err()
    );
    assert!(
        app.execute_file_plan(host, connection, client.info.id, plan.id)
            .await
            .is_err()
    );
    assert!(
        app.execute_file_plan(host, new_connection, new_client.info.id, plan.id)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn editor_planning_cannot_leave_authority_after_teardown() {
    let (_profile, app, host, connection, client) = setup_editor_lifecycle().await;
    let document = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/editor.txt".into())
        .await
        .unwrap();
    client.stall_editor_read.store(true, Ordering::SeqCst);
    let planning_app = app.clone();
    let sftp = client.info.id;
    let planning = tokio::spawn(async move {
        planning_app
            .plan_remote_text_save(host, connection, sftp, document.id, "new-data".into())
            .await
    });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.plan_remote_started.notified(),
    )
    .await
    .unwrap();
    let disconnect_app = app.clone();
    let disconnecting = tokio::spawn(async move { disconnect_app.disconnect_host(host).await });
    tokio::task::yield_now().await;
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    client.plan_remote_release.notify_one();
    let plan = planning.await.unwrap().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), disconnecting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        app.file_plans
            .consume(plan.id, host, connection, sftp)
            .is_err()
    );
    assert!(
        app.execute_file_plan(host, connection, sftp, plan.id)
            .await
            .is_err()
    );
}

async fn start_stalled_editor_save() -> (
    tempfile::TempDir,
    Arc<Application>,
    HostId,
    Arc<LifecycleSftpClient>,
    TransferJobId,
) {
    let (profile, app, host, connection, client) = setup_editor_lifecycle().await;
    let document = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/editor.txt".into())
        .await
        .unwrap();
    let plan = app
        .plan_remote_text_save(
            host,
            connection,
            client.info.id,
            document.id,
            "new-data".into(),
        )
        .await
        .unwrap();
    client.stall_owned_upload.store(true, Ordering::SeqCst);
    let job = app
        .execute_file_plan(host, connection, client.info.id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .id;
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.upload_started.notified(),
    )
    .await
    .unwrap();
    (profile, app, host, client, job)
}

#[tokio::test]
async fn editor_save_delete_waits_for_owned_cleanup() {
    let (_profile, app, host, client, job) = start_stalled_editor_save().await;
    let deleting_app = app.clone();
    let deleting = tokio::spawn(async move { deleting_app.delete_host(host).await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.cleanup_started.notified(),
    )
    .await
    .unwrap();
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    client.cleanup_release.notify_one();
    deleting.await.unwrap().unwrap();
    assert_eq!(
        wait_for_transfer(&app, job).await.state,
        TransferState::Cancelled
    );
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    assert!(!client.cleanup_after_close.load(Ordering::SeqCst));
}

#[tokio::test]
async fn editor_save_shutdown_waits_for_owned_cleanup() {
    let (_profile, app, host, client, job) = start_stalled_editor_save().await;
    let shutdown_app = app.clone();
    let shutting_down = tokio::spawn(async move { shutdown_app.shutdown().await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.cleanup_started.notified(),
    )
    .await
    .unwrap();
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    client.cleanup_release.notify_one();
    shutting_down.await.unwrap().unwrap();
    assert_eq!(
        wait_for_transfer(&app, job).await.state,
        TransferState::Cancelled
    );
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    assert!(!client.cleanup_after_close.load(Ordering::SeqCst));
    assert!(app.slot(host).await.data.lock().await.cancel.is_cancelled());
}

async fn finish_plan_before_disconnect(
    app: &Arc<Application>,
    host: HostId,
    host_session: HostSessionId,
    client: &Arc<LifecycleSftpClient>,
    planning: tokio::task::JoinHandle<Result<FileOperationPlan, AppError>>,
) -> FileOperationPlan {
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.plan_remote_started.notified(),
    )
    .await
    .expect("planning reached remote operation after ownership validation");
    let disconnect_app = app.clone();
    let disconnecting = tokio::spawn(async move { disconnect_app.disconnect_host(host).await });
    let closed_before_publication = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        client.closed.notified(),
    )
    .await
    .is_ok();
    client.plan_remote_release.notify_one();
    let plan = planning.await.unwrap().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), disconnecting)
        .await
        .expect("disconnect completed")
        .unwrap()
        .unwrap();
    let stale_plan_published = app
        .file_plans
        .consume(plan.id, host, host_session, client.info.id)
        .is_ok();
    assert!(
        !stale_plan_published,
        "an old-session plan was published after revocation"
    );
    assert!(
        !closed_before_publication,
        "SFTP closed while remote planning was in flight"
    );
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    plan
}

#[tokio::test]
async fn disconnect_releases_inflight_download_directory_plan() {
    let (_profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session_id = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, session_id);
    client.stall_plan_stat.store(true, Ordering::SeqCst);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    let directory = tempfile::tempdir().unwrap();
    let destination =
        ubgops_sftp::open_local_directory(directory.path().canonicalize().unwrap()).unwrap();
    let directory_handle = Arc::downgrade(&destination.handle);
    let planning_app = app.clone();
    let sftp_id = client.info.id;
    let planning = tokio::spawn(async move {
        planning_app
            .plan_download(
                host.id,
                session_id,
                sftp_id,
                vec!["/tmp/remote-source.bin".into()],
                destination,
                ConflictPolicy::Replace,
            )
            .await
    });
    finish_plan_before_disconnect(&app, host.id, session_id, &client, planning).await;
    assert!(
        directory_handle.upgrade().is_none(),
        "the local directory handle survived disconnect"
    );
}

#[tokio::test]
async fn disconnect_serializes_all_mutation_plan_publications() {
    for mutation in ["create", "rename", "delete"] {
        let (_profile, app, _) = setup(false);
        let host = app
            .save_host(input(), Some(credential()))
            .await
            .unwrap()
            .host;
        app.connect_host(host.id).await.unwrap();
        let session_id = app
            .slot(host.id)
            .await
            .data
            .lock()
            .await
            .connection_id
            .unwrap();
        let client = LifecycleSftpClient::new(host.id, session_id);
        if mutation == "delete" {
            client.stall_plan_stat.store(true, Ordering::SeqCst);
        } else {
            client.stall_plan_identity.store(true, Ordering::SeqCst);
        }
        app.sftp_sessions
            .lock()
            .await
            .insert(host.id, client.clone());
        let planning_app = app.clone();
        let sftp_id = client.info.id;
        let planning = tokio::spawn(async move {
            match mutation {
                "create" => {
                    planning_app
                        .plan_create_directory(
                            host.id,
                            session_id,
                            sftp_id,
                            "/tmp".into(),
                            "new-directory".into(),
                        )
                        .await
                }
                "rename" => {
                    planning_app
                        .plan_rename(
                            host.id,
                            session_id,
                            sftp_id,
                            "/tmp/remote-source.bin".into(),
                            "renamed.bin".into(),
                        )
                        .await
                }
                "delete" => {
                    planning_app
                        .plan_delete(
                            host.id,
                            session_id,
                            sftp_id,
                            "/tmp/remote-source.bin".into(),
                        )
                        .await
                }
                _ => unreachable!(),
            }
        });
        finish_plan_before_disconnect(&app, host.id, session_id, &client, planning).await;
    }
}

struct LifecycleTransport {
    cancel: CancellationToken,
    opens: AtomicUsize,
    open_started: Notify,
    release_open: Notify,
    clients: std::sync::Mutex<Vec<Arc<LifecycleSftpClient>>>,
}

impl LifecycleTransport {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            cancel: CancellationToken::new(),
            opens: AtomicUsize::new(0),
            open_started: Notify::new(),
            release_open: Notify::new(),
            clients: std::sync::Mutex::new(vec![]),
        })
    }
}

#[async_trait]
impl RemoteSession for LifecycleTransport {
    async fn execute(&self, _: ReadOnlyCommand, _: CancellationToken) -> Result<String, AppError> {
        Ok(String::new())
    }
    async fn disconnect(&self) -> Result<(), AppError> {
        self.cancel.cancel();
        Ok(())
    }
    fn is_closed(&self) -> bool {
        self.cancel.is_cancelled()
    }
}

#[async_trait]
impl TerminalConnector for LifecycleTransport {
    async fn open_terminal(
        &self,
        _: TerminalSize,
        _: CancellationToken,
    ) -> Result<Arc<dyn TerminalChannel>, AppError> {
        Err(AppError::new(
            ErrorCode::TerminalUnavailable,
            "Unused lifecycle terminal.",
        ))
    }
}

#[async_trait]
impl ubgops_sftp::SftpConnector for LifecycleTransport {
    async fn open_sftp(
        &self,
        host_id: HostId,
        host_session_id: HostSessionId,
    ) -> Result<Arc<dyn ubgops_sftp::SftpClient>, AppError> {
        self.opens.fetch_add(1, Ordering::SeqCst);
        self.open_started.notify_one();
        self.release_open.notified().await;
        let client = LifecycleSftpClient::new(host_id, host_session_id);
        self.clients.lock().unwrap().push(client.clone());
        Ok(client)
    }
}
#[async_trait]
impl MutationTransport<SystemdResetFailed> for LifecycleTransport {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdResetFailed>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}
#[async_trait]
impl MutationTransport<SystemdTryRestart> for LifecycleTransport {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdTryRestart>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}

#[async_trait]
impl MutationTransport<SystemdReload> for LifecycleTransport {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdReload>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}
#[async_trait]
impl MutationTransport<SystemdStart> for LifecycleTransport {
    async fn dispatch(
        &self,
        _: &ConsumedAuthority<SystemdStart>,
        _: CancellationToken,
    ) -> MutationTransportOutcome {
        MutationTransportOutcome::CompletionConfirmed { success: true }
    }
}

async fn install_lifecycle_transport(
    app: &Application,
    host_id: HostId,
    transport: Arc<LifecycleTransport>,
) -> HostSessionId {
    let slot = app.slot(host_id).await;
    let mut data = slot.data.lock().await;
    let connection_id = data.connection_id.expect("connected session identity");
    data.transport = Some(transport);
    connection_id
}

#[tokio::test]
async fn concurrent_sftp_open_is_coalesced_for_one_connection() {
    let (_directory, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let transport = LifecycleTransport::new();
    install_lifecycle_transport(&app, host.id, transport.clone()).await;

    let first_app = app.clone();
    let second_app = app.clone();
    let first = tokio::spawn(async move { first_app.open_sftp(host.id).await });
    transport.open_started.notified().await;
    let second = tokio::spawn(async move { second_app.open_sftp(host.id).await });
    tokio::task::yield_now().await;
    assert_eq!(transport.opens.load(Ordering::SeqCst), 1);
    transport.release_open.notify_one();
    let first_info = first.await.unwrap().unwrap();
    let second_info = second.await.unwrap().unwrap();
    assert_eq!(first_info.id, second_info.id);
    assert_eq!(transport.opens.load(Ordering::SeqCst), 1);
    assert_eq!(
        transport.clients.lock().unwrap()[0]
            .closes
            .load(Ordering::SeqCst),
        0
    );
}

#[tokio::test]
async fn disconnect_during_sftp_startup_cannot_publish_or_close_a_new_session() {
    let (_directory, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let transport = LifecycleTransport::new();
    let old_connection = install_lifecycle_transport(&app, host.id, transport.clone()).await;

    let open_app = app.clone();
    let opening = tokio::spawn(async move { open_app.open_sftp(host.id).await });
    transport.open_started.notified().await;
    let disconnect_app = app.clone();
    let disconnecting = tokio::spawn(async move { disconnect_app.disconnect_host(host.id).await });
    tokio::task::yield_now().await;
    transport.release_open.notify_one();
    assert_eq!(
        opening.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    disconnecting.await.unwrap().unwrap();
    assert!(app.sftp_sessions.lock().await.get(&host.id).is_none());
    assert_eq!(
        transport.clients.lock().unwrap()[0]
            .closes
            .load(Ordering::SeqCst),
        1
    );

    let new_connection = HostSessionId::new();
    let new_client = LifecycleSftpClient::new(host.id, new_connection);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, new_client.clone());
    app.close_sftp(host.id, old_connection).await.unwrap();
    assert_eq!(
        app.sftp_sessions
            .lock()
            .await
            .get(&host.id)
            .unwrap()
            .info()
            .id,
        new_client.info.id
    );
    assert_eq!(new_client.closes.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn active_disconnect_waits_for_owned_staging_cleanup_before_sftp_close() {
    let (_profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session_id = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, session_id);
    client.stall_owned_upload.store(true, Ordering::SeqCst);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("active-upload.bin");
    std::fs::write(&source, b"12345678").unwrap();
    let plan = app
        .plan_upload(
            host.id,
            session_id,
            client.info.id,
            vec![
                ubgops_sftp::open_local_source(
                    source.canonicalize().unwrap(),
                    "active-upload.bin".into(),
                )
                .unwrap(),
            ],
            "/tmp".into(),
            ConflictPolicy::Replace,
        )
        .await
        .unwrap();
    let job = app
        .execute_file_plan(host.id, session_id, client.info.id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .clone();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.upload_started.notified(),
    )
    .await
    .expect("owned upload started");
    assert_eq!(app.list_transfers(Some(host.id))[0].confirmed_bytes, "8");
    let disconnect_app = app.clone();
    let disconnecting = tokio::spawn(async move { disconnect_app.disconnect_host(host.id).await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.cleanup_started.notified(),
    )
    .await
    .expect("owned cleanup started");
    assert_eq!(
        client.closes.load(Ordering::SeqCst),
        0,
        "SFTP closed before staging cleanup"
    );
    assert!(
        !app.slot(host.id)
            .await
            .data
            .lock()
            .await
            .cancel
            .is_cancelled(),
        "SSH lifetime ended before staging cleanup"
    );
    client.cleanup_release.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(2), disconnecting)
        .await
        .expect("disconnect quiesced")
        .unwrap()
        .unwrap();
    assert_eq!(client.cleanup_calls.load(Ordering::SeqCst), 1);
    assert!(!client.cleanup_after_close.load(Ordering::SeqCst));
    assert_eq!(
        wait_for_transfer(&app, job.id).await.state,
        TransferState::Cancelled
    );
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    #[cfg(windows)]
    std::fs::rename(&source, directory.path().join("source-released.bin")).unwrap();
}

#[tokio::test]
async fn disconnect_waits_for_truthful_finalizing_commit_before_sftp_close() {
    let (_profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session_id = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, session_id);
    client.complete_upload.store(true, Ordering::SeqCst);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("finalizing.bin");
    std::fs::write(&source, b"12345678").unwrap();
    let plan = app
        .plan_upload(
            host.id,
            session_id,
            client.info.id,
            vec![
                ubgops_sftp::open_local_source(
                    source.canonicalize().unwrap(),
                    "finalizing.bin".into(),
                )
                .unwrap(),
            ],
            "/tmp".into(),
            ConflictPolicy::Replace,
        )
        .await
        .unwrap();
    let job = app
        .execute_file_plan(host.id, session_id, client.info.id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .clone();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.commit_started.notified(),
    )
    .await
    .expect("commit started");
    let disconnect_app = app.clone();
    let disconnecting = tokio::spawn(async move { disconnect_app.disconnect_host(host.id).await });
    tokio::task::yield_now().await;
    assert_eq!(
        app.list_transfers(Some(host.id))[0].state,
        TransferState::Finalizing
    );
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    assert!(
        !app.slot(host.id)
            .await
            .data
            .lock()
            .await
            .cancel
            .is_cancelled()
    );
    client.commit_release.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(2), disconnecting)
        .await
        .expect("disconnect finished")
        .unwrap()
        .unwrap();
    assert_eq!(
        app.list_transfers(Some(host.id))[0].state,
        TransferState::Completed
    );
    assert_eq!(client.cleanup_calls.load(Ordering::SeqCst), 0);
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    assert_eq!(job.id, app.list_transfers(Some(host.id))[0].id);
}

#[tokio::test]
async fn failed_owned_cleanup_blocks_disconnect_and_reports_failed_transfer() {
    let (_profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session_id = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, session_id);
    client.stall_owned_upload.store(true, Ordering::SeqCst);
    client.fail_cleanup.store(true, Ordering::SeqCst);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("cleanup-failure.bin");
    std::fs::write(&source, b"12345678").unwrap();
    let plan = app
        .plan_upload(
            host.id,
            session_id,
            client.info.id,
            vec![
                ubgops_sftp::open_local_source(
                    source.canonicalize().unwrap(),
                    "cleanup-failure.bin".into(),
                )
                .unwrap(),
            ],
            "/tmp".into(),
            ConflictPolicy::Replace,
        )
        .await
        .unwrap();
    let job = app
        .execute_file_plan(host.id, session_id, client.info.id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .clone();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.upload_started.notified(),
    )
    .await
    .expect("upload started");
    let disconnect_app = app.clone();
    let disconnecting = tokio::spawn(async move { disconnect_app.disconnect_host(host.id).await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.cleanup_started.notified(),
    )
    .await
    .expect("cleanup attempted");
    client.cleanup_release.notify_one();
    let error = tokio::time::timeout(std::time::Duration::from_secs(2), disconnecting)
        .await
        .expect("disconnect returned")
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Transfer);
    assert_eq!(client.cleanup_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    assert!(app.sftp_sessions.lock().await.contains_key(&host.id));
    assert!(
        !app.slot(host.id)
            .await
            .data
            .lock()
            .await
            .cancel
            .is_cancelled()
    );
    let failed = wait_for_transfer(&app, job.id).await;
    assert_eq!(failed.state, TransferState::Failed);
    assert!(failed.error.unwrap().message.contains("staging cleanup"));
    #[cfg(windows)]
    std::fs::rename(&source, directory.path().join("source-released.bin")).unwrap();
}

async fn start_stalled_lifecycle_upload() -> (
    tempfile::TempDir,
    tempfile::TempDir,
    Arc<Application>,
    HostId,
    Arc<LifecycleSftpClient>,
    TransferJobId,
    std::path::PathBuf,
) {
    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session_id = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, session_id);
    client.stall_owned_upload.store(true, Ordering::SeqCst);
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    let sources = tempfile::tempdir().unwrap();
    let source = sources.path().join("active.bin");
    std::fs::write(&source, b"12345678").unwrap();
    let plan = app
        .plan_upload(
            host.id,
            session_id,
            client.info.id,
            vec![
                ubgops_sftp::open_local_source(source.canonicalize().unwrap(), "active.bin".into())
                    .unwrap(),
            ],
            "/tmp".into(),
            ConflictPolicy::Replace,
        )
        .await
        .unwrap();
    let job = app
        .execute_file_plan(host.id, session_id, client.info.id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .clone();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.upload_started.notified(),
    )
    .await
    .expect("owned upload started");
    (profile, sources, app, host.id, client, job.id, source)
}

#[tokio::test]
async fn delete_waits_for_owned_cleanup_before_removing_host() {
    let (_profile, sources, app, host, client, job, source) =
        start_stalled_lifecycle_upload().await;
    let delete_app = app.clone();
    let deleting = tokio::spawn(async move { delete_app.delete_host(host).await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.cleanup_started.notified(),
    )
    .await
    .expect("cleanup started");
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    assert!(app.repository.get(host).is_ok());
    client.cleanup_release.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(2), deleting)
        .await
        .expect("delete finished")
        .unwrap()
        .unwrap();
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    assert!(app.repository.get(host).is_err());
    assert_eq!(
        wait_for_transfer(&app, job).await.state,
        TransferState::Cancelled
    );
    #[cfg(windows)]
    std::fs::rename(&source, sources.path().join("source-released.bin")).unwrap();
    #[cfg(not(windows))]
    let _ = (sources, source);
}

#[tokio::test]
async fn shutdown_waits_for_owned_cleanup_before_closing_sftp() {
    let (_profile, sources, app, host, client, job, source) =
        start_stalled_lifecycle_upload().await;
    let shutdown_app = app.clone();
    let shutting_down = tokio::spawn(async move { shutdown_app.shutdown().await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.cleanup_started.notified(),
    )
    .await
    .expect("cleanup started");
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    assert!(!app.slot(host).await.data.lock().await.cancel.is_cancelled());
    client.cleanup_release.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(2), shutting_down)
        .await
        .expect("shutdown finished")
        .unwrap()
        .unwrap();
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    assert_eq!(
        wait_for_transfer(&app, job).await.state,
        TransferState::Cancelled
    );
    app.shutdown().await.unwrap();
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    assert!(app.sftp_sessions.lock().await.is_empty());
    assert!(app.sftp_startups.lock().await.is_empty());
    assert!(app.terminals.list(host).await.is_empty());
    assert!(app.rotation_plans.lock().await.is_empty());
    assert!(app.monitor_baselines.lock().await.is_empty());
    assert!(app.monitor_gates.lock().await.is_empty());
    assert!(app.service_gates.lock().await.is_empty());
    assert!(app.network_gates.lock().await.is_empty());
    assert!(app.log_gates.lock().await.is_empty());
    assert!(app.container_gates.lock().await.is_empty());
    assert_eq!(
        app.get_session(host).await.unwrap().state,
        ConnectionState::Disconnected
    );
    #[cfg(windows)]
    std::fs::rename(&source, sources.path().join("source-released.bin")).unwrap();
    #[cfg(not(windows))]
    let _ = (sources, source);
}

#[tokio::test]
async fn reconnect_quiesces_old_transfer_before_new_session_identity() {
    let (_profile, sources, app, host, client, job, source) =
        start_stalled_lifecycle_upload().await;
    let old_session = client.info.host_session_id;
    let reconnect_app = app.clone();
    let reconnecting = tokio::spawn(async move { reconnect_app.reconnect_host(host).await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.cleanup_started.notified(),
    )
    .await
    .expect("cleanup started");
    assert_eq!(client.closes.load(Ordering::SeqCst), 0);
    client.cleanup_release.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(2), reconnecting)
        .await
        .expect("reconnect finished")
        .unwrap()
        .unwrap();
    let new_session = app
        .slot(host)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    assert_ne!(new_session, old_session);
    assert_eq!(client.closes.load(Ordering::SeqCst), 1);
    assert_eq!(
        wait_for_transfer(&app, job).await.state,
        TransferState::Cancelled
    );
    assert!(
        app.cancel_transfer(host, old_session, client.info.id, job)
            .await
            .is_err()
    );
    #[cfg(windows)]
    std::fs::rename(&source, sources.path().join("source-released.bin")).unwrap();
    #[cfg(not(windows))]
    let _ = (sources, source);
}

async fn wait_for_transfer(app: &Application, id: TransferJobId) -> TransferJob {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if let Some(job) = app.list_transfers(None).into_iter().find(|job| {
                job.id == id
                    && matches!(
                        job.state,
                        TransferState::Failed
                            | TransferState::Cancelled
                            | TransferState::OutcomeUnknown
                    )
            }) {
                return job;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("transfer completion watchdog")
}

#[tokio::test]
async fn core_retry_boundary_releases_authority_and_requires_new_selection() {
    let (_profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let slot = app.slot(host.id).await;
    let host_session_id = slot.data.lock().await.connection_id.unwrap();
    let client = LifecycleSftpClient::new(host.id, host_session_id);
    let sftp_session_id = client.info.id;
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());
    let sources = tempfile::tempdir().unwrap();
    let path = sources.path().join("retry.bin");
    std::fs::write(&path, b"retry payload").unwrap();
    let path = path.canonicalize().unwrap();

    client.upload_failures.lock().unwrap().push_back(
        ubgops_sftp::StagedUploadFailure::CreationOutcomeUnknown(AppError::new(
            ErrorCode::OutcomeUnknown,
            "Create reply lost.",
        )),
    );
    let plan = app
        .plan_upload(
            host.id,
            host_session_id,
            sftp_session_id,
            vec![ubgops_sftp::open_local_source(path.clone(), "retry.bin".into()).unwrap()],
            "/tmp".into(),
            ConflictPolicy::Replace,
        )
        .await
        .unwrap();
    let job = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .clone();
    assert_eq!(
        wait_for_transfer(&app, job.id).await.state,
        TransferState::OutcomeUnknown
    );
    let before_retry = client.identity_calls.load(Ordering::SeqCst);
    assert_eq!(
        app.plan_retry_transfer(host.id, host_session_id, sftp_session_id, job.id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Policy
    );
    assert_eq!(client.identity_calls.load(Ordering::SeqCst), before_retry);

    client
        .upload_failures
        .lock()
        .unwrap()
        .push_back(ubgops_sftp::StagedUploadFailure::NotCreated(AppError::new(
            ErrorCode::Conflict,
            "Exclusive create refused.",
        )));
    let plan = app
        .plan_upload(
            host.id,
            host_session_id,
            sftp_session_id,
            vec![ubgops_sftp::open_local_source(path.clone(), "retry.bin".into()).unwrap()],
            "/tmp".into(),
            ConflictPolicy::Replace,
        )
        .await
        .unwrap();
    let job = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .clone();
    let failed = wait_for_transfer(&app, job.id).await;
    assert_eq!(failed.state, TransferState::Failed);
    assert!(!failed.retryable);
    assert_eq!(
        app.plan_retry_transfer(host.id, host_session_id, sftp_session_id, job.id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Policy
    );

    client.upload_failures.lock().unwrap().push_back(
        ubgops_sftp::StagedUploadFailure::OwnedFailure(AppError::new(
            ErrorCode::Transfer,
            "Retryable stream failure.",
        )),
    );
    let plan = app
        .plan_upload(
            host.id,
            host_session_id,
            sftp_session_id,
            vec![ubgops_sftp::open_local_source(path, "retry.bin".into()).unwrap()],
            "/tmp".into(),
            ConflictPolicy::Replace,
        )
        .await
        .unwrap();
    let job = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
        .await
        .unwrap()
        .jobs[0]
        .clone();
    assert!(!wait_for_transfer(&app, job.id).await.retryable);
    assert_eq!(
        app.plan_retry_transfer(host.id, host_session_id, sftp_session_id, job.id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Policy
    );
}

#[tokio::test]
async fn readonly_document_enforces_session_utf8_cancellation_and_no_write_authority() {
    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let session_id = app
        .slot(host.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let client = LifecycleSftpClient::new(host.id, session_id);
    let sftp_id = client.info.id;
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());

    let request_id = ReadOnlyDocumentId::new();
    let doc = app
        .open_remote_readonly_document(
            host.id,
            session_id,
            sftp_id,
            request_id,
            "/etc/test\n.conf".into(),
        )
        .await
        .unwrap();
    assert_eq!(doc.text, "hello\n");
    assert_eq!(doc.newline, TextNewline::CrLf);
    assert!(doc.bom);
    assert_eq!(doc.display_name, "/etc/test\\u{000A}.conf");

    // Read-only document IDs allocate no save authority in FilePlanStore.
    let save_err = app
        .plan_remote_text_save(
            host.id,
            session_id,
            sftp_id,
            EditorDocumentId(doc.id.0),
            "mutated".into(),
        )
        .await
        .unwrap_err();
    assert_eq!(save_err.code, ErrorCode::FilePolicy);

    // Reject NUL and invalid UTF-8 bytes.
    *client.readonly_payload.lock().unwrap() = Ok(b"abc\0def".to_vec());
    assert_eq!(
        app.open_remote_readonly_document(
            host.id,
            session_id,
            sftp_id,
            ReadOnlyDocumentId::new(),
            "/tmp/bin".into(),
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::FilePolicy
    );
    *client.readonly_payload.lock().unwrap() = Ok(vec![0xff, 0xfe]);
    assert_eq!(
        app.open_remote_readonly_document(
            host.id,
            session_id,
            sftp_id,
            ReadOnlyDocumentId::new(),
            "/tmp/badutf8".into(),
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::FilePolicy
    );

    // Reject stale session IDs.
    *client.readonly_payload.lock().unwrap() = Ok(b"ok".to_vec());
    assert_eq!(
        app.open_remote_readonly_document(
            host.id,
            HostSessionId::new(),
            sftp_id,
            ReadOnlyDocumentId::new(),
            "/tmp/a.txt".into(),
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::Connection
    );

    // Explicit cancellation cancels an in-flight read-only open.
    client.stall_readonly_read.store(true, Ordering::SeqCst);
    let cancel_id = ReadOnlyDocumentId::new();
    let app_clone = app.clone();
    let pending = tokio::spawn(async move {
        app_clone
            .open_remote_readonly_document(
                host.id,
                session_id,
                sftp_id,
                cancel_id,
                "/tmp/slow.txt".into(),
            )
            .await
    });
    client.plan_remote_started.notified().await;
    assert!(
        !app.cancel_remote_readonly_open(host.id, HostSessionId::new(), sftp_id, cancel_id)
            .await
            .unwrap()
    );
    assert!(
        app.cancel_remote_readonly_open(host.id, session_id, sftp_id, cancel_id)
            .await
            .unwrap()
    );
    assert_eq!(
        pending.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );

    // Disconnect cancels active read-only opens.
    client.stall_readonly_read.store(true, Ordering::SeqCst);
    let app_clone = app.clone();
    let pending_dc = tokio::spawn(async move {
        app_clone
            .open_remote_readonly_document(
                host.id,
                session_id,
                sftp_id,
                ReadOnlyDocumentId::new(),
                "/tmp/dc.txt".into(),
            )
            .await
    });
    client.plan_remote_started.notified().await;
    app.disconnect_host(host.id).await.unwrap();
    assert_eq!(
        pending_dc.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );

    // No read-only audit records or file content leaked to audit log.
    let audit = std::fs::read_to_string(profile.path().join("audit.jsonl")).unwrap_or_default();
    assert!(!audit.contains("hello"));
    assert!(!audit.contains("readonly"));
}

#[tokio::test]
async fn readonly_document_enforces_fail_fast_admission_and_cleans_up_aborted_futures() {
    let (_profile, app, _) = setup(false);
    let host1 = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    let mut second_input = input();
    second_input.display_name = "Healthy peer host".into();
    second_input.connection.hostname = "peer.example.test".into();
    let host2 = app
        .save_host(second_input, Some(credential()))
        .await
        .unwrap()
        .host;

    app.connect_host(host1.id).await.unwrap();
    app.connect_host(host2.id).await.unwrap();
    let session1 = app
        .slot(host1.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let session2 = app
        .slot(host2.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();

    let client1 = LifecycleSftpClient::new(host1.id, session1);
    let client2 = LifecycleSftpClient::new(host2.id, session2);
    let sftp1 = client1.info.id;
    let sftp2 = client2.info.id;
    {
        let mut sessions = app.sftp_sessions.lock().await;
        sessions.insert(host1.id, client1.clone());
        sessions.insert(host2.id, client2.clone());
    }

    let mut handles = Vec::new();
    for index in 0..crate::application::MAX_CONCURRENT_READONLY_OPENS {
        client1.stall_readonly_read.store(true, Ordering::SeqCst);
        let app_clone = app.clone();
        handles.push(tokio::spawn(async move {
            app_clone
                .open_remote_readonly_document(
                    host1.id,
                    session1,
                    sftp1,
                    ReadOnlyDocumentId::new(),
                    format!("/tmp/stall-{index}.txt"),
                )
                .await
        }));
        client1.plan_remote_started.notified().await;
    }

    assert_eq!(
        app.read_only_open_metrics().registered_requests,
        crate::application::MAX_CONCURRENT_READONLY_OPENS
    );

    // 9th request fails fast BEFORE entering registered_requests.
    let overflow = app
        .open_remote_readonly_document(
            host1.id,
            session1,
            sftp1,
            ReadOnlyDocumentId::new(),
            "/tmp/overflow.txt".into(),
        )
        .await
        .unwrap_err();
    assert_eq!(overflow.code, ErrorCode::Conflict);
    assert_eq!(
        app.read_only_open_metrics().registered_requests,
        crate::application::MAX_CONCURRENT_READONLY_OPENS
    );

    // Unrelated active host session stays healthy.
    let peer_doc = app
        .open_remote_readonly_document(
            host2.id,
            session2,
            sftp2,
            ReadOnlyDocumentId::new(),
            "/etc/peer.conf".into(),
        )
        .await;
    assert_eq!(peer_doc.unwrap_err().code, ErrorCode::Conflict);
    app.validate_sftp_session(host2.id, session2, sftp2)
        .await
        .unwrap();

    // Aborting all 8 stalled futures triggers CallerDropGuard cancellation and settles
    // supervised cleanup before releasing permits.
    for handle in handles {
        handle.abort();
        let _ = handle.await;
    }
    tokio::time::timeout(Duration::from_secs(2), async {
        while app.read_only_open_metrics().live_supervised_tasks > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("supervised tasks must settle after abort");
    let metrics = app.read_only_open_metrics();
    assert_eq!(metrics.registered_requests, 0);
    assert_eq!(
        metrics.available_permits,
        crate::application::MAX_CONCURRENT_READONLY_OPENS
    );

    client1.stall_readonly_read.store(false, Ordering::SeqCst);
    let recovered = app
        .open_remote_readonly_document(
            host1.id,
            session1,
            sftp1,
            ReadOnlyDocumentId::new(),
            "/etc/recovered.conf".into(),
        )
        .await
        .unwrap();
    assert_eq!(recovered.text, "hello\n");
    assert_eq!(app.read_only_open_metrics().registered_requests, 0);
    assert_eq!(app.read_only_open_metrics().live_supervised_tasks, 0);
    app.validate_sftp_session(host2.id, session2, sftp2)
        .await
        .unwrap();
}

#[tokio::test]
async fn readonly_supervisor_holds_permits_through_cleanup_protects_reused_request_ids_and_quiesces_shutdown()
 {
    let (_profile, app, _) = setup(false);
    let host1 = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    let mut second_input = input();
    second_input.display_name = "Peer host".into();
    second_input.connection.hostname = "peer.example.test".into();
    let host2 = app
        .save_host(second_input, Some(credential()))
        .await
        .unwrap()
        .host;

    app.connect_host(host1.id).await.unwrap();
    app.connect_host(host2.id).await.unwrap();
    let session1 = app
        .slot(host1.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let session2 = app
        .slot(host2.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();

    // Verify request-ID reuse safety and shutdown quiescing with a custom SFTP client that
    // simulates slow post-cancel settlement before exiting.
    struct SlowCleanupSftp {
        info: SftpSessionInfo,
        entered: Notify,
        release_cleanup: Notify,
        retired: AtomicBool,
    }
    #[async_trait]
    impl ubgops_sftp::SftpClient for SlowCleanupSftp {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(&self, _: &str, _: CancellationToken) -> Result<DirectoryListing, AppError> {
            Err(unused_sftp())
        }
        async fn stat(&self, _: &str) -> Result<RemoteEntry, AppError> {
            Err(unused_sftp())
        }
        async fn identity(&self, _: &str) -> Result<Option<ubgops_sftp::EntryIdentity>, AppError> {
            Err(unused_sftp())
        }
        async fn read_only_file_bytes(
            &self,
            _path: &str,
            cancel: CancellationToken,
        ) -> Result<ubgops_sftp::ReadOnlyFileBytes, AppError> {
            self.entered.notify_one();
            cancel.cancelled().await;
            let release = self.release_cleanup.notified();
            if !self.retired.load(Ordering::Acquire) {
                release.await;
            }
            Err(AppError::new(ErrorCode::Cancelled, "cancelled"))
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn upload_staged(
            &self,
            _: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
            _: &str,
            _: ubgops_sftp::StagingOwnership,
            _: CancellationToken,
            _: ubgops_sftp::Progress,
        ) -> ubgops_sftp::StagedUploadResult {
            Err(ubgops_sftp::StagedUploadFailure::NotCreated(unused_sftp()))
        }
        async fn download(
            &self,
            _: &str,
            _: Option<&ubgops_sftp::EntryIdentity>,
            _: u64,
            _: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
            _: CancellationToken,
            _: ubgops_sftp::Progress,
        ) -> Result<u64, AppError> {
            Err(unused_sftp())
        }
        async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn remove_owned_staging(
            &self,
            _: &str,
        ) -> Result<ubgops_sftp::StagingCleanup, AppError> {
            Err(unused_sftp())
        }
        fn is_retired(&self) -> bool {
            self.retired.load(Ordering::Acquire)
        }
        async fn retire_channel(&self) {
            self.retired.store(true, Ordering::Release);
            self.release_cleanup.notify_waiters();
        }
        async fn close(&self) {
            self.retire_channel().await;
        }
    }

    let slow = Arc::new(SlowCleanupSftp {
        info: SftpSessionInfo {
            id: SftpSessionId::new(),
            host_id: host1.id,
            host_session_id: session1,
            protocol_version: 3,
            extensions: Vec::new(),
            limits: SftpLimits {
                max_packet_bytes: None,
                max_read_bytes: None,
                max_write_bytes: None,
                max_open_handles: None,
                client_chunk_bytes: "65536".into(),
                listing_entry_cap: 5000,
            },
            root_path: "/".into(),
            observation_revision: 0,
        },
        entered: Notify::new(),
        release_cleanup: Notify::new(),
        retired: AtomicBool::new(false),
    });
    let sftp1 = slow.info.id;
    let peer = LifecycleSftpClient::new(host2.id, session2);
    let sftp2 = peer.info.id;
    {
        let mut sessions = app.sftp_sessions.lock().await;
        sessions.insert(host1.id, slow.clone());
        sessions.insert(host2.id, peer.clone());
    }

    let reused_id = ReadOnlyDocumentId::new();
    let app_c = app.clone();
    let first_task = tokio::spawn(async move {
        app_c
            .open_remote_readonly_document(host1.id, session1, sftp1, reused_id, "/slow".into())
            .await
    });
    slow.entered.notified().await;
    assert!(
        app.cancel_remote_readonly_open(host1.id, session1, sftp1, reused_id)
            .await
            .unwrap()
    );
    assert_eq!(
        first_task.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );

    // Permit MUST remain held while supervised cleanup is still unsettled.
    let mid = app.read_only_open_metrics();
    assert_eq!(mid.live_supervised_tasks, 1);
    assert_eq!(mid.held_permits, 1);
    assert_eq!(mid.registered_requests, 0);

    // Reusing the exact same `reused_id` while the first supervised task is settling must NOT
    // have its newer registration cleared when the first task exits!
    let app_c2 = app.clone();
    let second_task = tokio::spawn(async move {
        app_c2
            .open_remote_readonly_document(host1.id, session1, sftp1, reused_id, "/slow-2".into())
            .await
    });
    slow.entered.notified().await;
    assert_eq!(app.read_only_open_metrics().held_permits, 2);
    assert_eq!(app.read_only_open_metrics().registered_requests, 1);

    // Release ONLY the first waiting task (notify_one) -> second registration stays intact!
    slow.release_cleanup.notify_one();
    tokio::time::timeout(Duration::from_secs(2), async {
        while app.read_only_open_metrics().live_supervised_tasks != 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("first cleanup finishes");
    assert_eq!(app.read_only_open_metrics().held_permits, 1);
    assert_eq!(app.read_only_open_metrics().registered_requests, 1);

    // Peer session remains unaffected and healthy throughout.
    assert!(
        app.validate_sftp_session(host2.id, session2, sftp2)
            .await
            .is_ok()
    );

    // Application shutdown cleanly cancels and quiesces unresolved supervised operations.
    app.shutdown().await.unwrap();
    assert_eq!(
        second_task.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    let end = app.read_only_open_metrics();
    assert_eq!(end.live_supervised_tasks, 0);
    assert_eq!(end.held_permits, 0);
    assert_eq!(end.registered_requests, 0);
}

#[tokio::test]
async fn readonly_open_passing_owned_sftp_before_disconnect_cannot_register_or_spawn_after_disconnect()
 {
    let (_profile, app, _) = setup(false);
    let host1 = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    let mut second_input = input();
    second_input.display_name = "Healthy peer after disconnect race".into();
    second_input.connection.hostname = "peer-race.example.test".into();
    let host2 = app
        .save_host(second_input, Some(credential()))
        .await
        .unwrap()
        .host;

    app.connect_host(host1.id).await.unwrap();
    app.connect_host(host2.id).await.unwrap();
    let session1 = app
        .slot(host1.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let session2 = app
        .slot(host2.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();

    let client1 = LifecycleSftpClient::new(host1.id, session1);
    let client2 = LifecycleSftpClient::new(host2.id, session2);
    let sftp1 = client1.info.id;
    let sftp2 = client2.info.id;
    {
        let mut sessions = app.sftp_sessions.lock().await;
        sessions.insert(host1.id, client1.clone());
        sessions.insert(host2.id, client2.clone());
    }

    // Also keep a live terminal session open on the healthy peer host to verify zero collateral harm.
    let peer_terminal = app.open_terminal(host2.id, terminal_size()).await.unwrap();

    // Force Request A to pause deterministically AFTER owned_sftp() succeeds and BEFORE
    // ReadOnlyOpenSupervisor::register() runs.
    let entered = Arc::new(tokio::sync::Notify::new());
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    app.read_only_ops
        .set_before_register_barrier(Some((Arc::clone(&entered), Arc::clone(&barrier))));

    let app_req = app.clone();
    let req_id_a = ReadOnlyDocumentId::new();
    let inflight = tokio::spawn(async move {
        app_req
            .open_remote_readonly_document(
                host1.id,
                session1,
                sftp1,
                req_id_a,
                "/etc/race.conf".into(),
            )
            .await
    });

    // Wait until Request A has passed owned_sftp() and is parked right before register().
    entered.notified().await;
    app.read_only_ops.set_before_register_barrier(None);

    // Run disconnect_host concurrently while Request A is inside the admission micro-window.
    app.disconnect_host(host1.id).await.unwrap();
    assert!(app.read_only_ops.is_session_sealed(host1.id, session1));

    // Release Request A across the barrier into try_acquire_permit()/register(): it MUST fail!
    barrier.wait().await;
    let err_a = inflight.await.unwrap().unwrap_err();
    assert_eq!(err_a.code, ErrorCode::Cancelled);

    // Zero permits held, zero tasks spawned, 8/8 permits available.
    let metrics = app.read_only_open_metrics();
    assert_eq!(metrics.held_permits, 0);
    assert_eq!(
        metrics.available_permits,
        crate::application::MAX_CONCURRENT_READONLY_OPENS
    );
    assert_eq!(metrics.registered_requests, 0);
    assert_eq!(metrics.live_supervised_tasks, 0);

    // Post-quiescence attempt against the OLD stale session generation MUST remain sealed/rejected.
    let err_b = app
        .open_remote_readonly_document(
            host1.id,
            session1,
            sftp1,
            ReadOnlyDocumentId::new(),
            "/etc/stale.conf".into(),
        )
        .await
        .unwrap_err();
    assert_eq!(err_b.code, ErrorCode::Cancelled);

    // Reconnecting host1 creates a new session generation that succeeds cleanly.
    app.connect_host(host1.id).await.unwrap();
    let session1_reconnected = app
        .slot(host1.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    assert_ne!(session1_reconnected, session1);
    let client1_new = LifecycleSftpClient::new(host1.id, session1_reconnected);
    let sftp1_new = client1_new.info.id;
    app.sftp_sessions.lock().await.insert(host1.id, client1_new);
    let reconnected_doc = app
        .open_remote_readonly_document(
            host1.id,
            session1_reconnected,
            sftp1_new,
            ReadOnlyDocumentId::new(),
            "/etc/reconnected.conf".into(),
        )
        .await
        .expect("reconnected open succeeds under fresh session generation");
    assert_eq!(reconnected_doc.host_session_id, session1_reconnected);

    // Healthy peer host SFTP + active terminal session stay completely intact.
    app.validate_sftp_session(host2.id, session2, sftp2)
        .await
        .unwrap();
    assert!(
        app.list_terminals(host2.id)
            .await
            .unwrap()
            .iter()
            .any(|t| t.id == peer_terminal.id)
    );
    app.close_terminal(host2.id, session2, peer_terminal.id)
        .await
        .unwrap();
}

#[tokio::test]
async fn readonly_admission_survives_sealed_fifo_eviction_and_open_sftp_replaces_channel_safely() {
    let (_profile, app, _) = setup(false);
    let host1 = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    let mut second_input = input();
    second_input.display_name = "Peer channel replacement host".into();
    second_input.connection.hostname = "peer-channel.example.test".into();
    let host2 = app
        .save_host(second_input, Some(credential()))
        .await
        .unwrap()
        .host;

    app.connect_host(host1.id).await.unwrap();
    app.connect_host(host2.id).await.unwrap();
    let session1 = app
        .slot(host1.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();
    let session2 = app
        .slot(host2.id)
        .await
        .data
        .lock()
        .await
        .connection_id
        .unwrap();

    let client1 = LifecycleSftpClient::new(host1.id, session1);
    let client2_old = LifecycleSftpClient::new(host2.id, session2);
    let sftp1 = client1.info.id;
    let sftp2_old = client2_old.info.id;
    {
        let mut sessions = app.sftp_sessions.lock().await;
        sessions.insert(host1.id, client1.clone());
        sessions.insert(host2.id, client2_old.clone());
    }
    let peer_terminal = app.open_terminal(host2.id, terminal_size()).await.unwrap();

    let entered = Arc::new(tokio::sync::Notify::new());
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    app.read_only_ops
        .set_before_register_barrier(Some((Arc::clone(&entered), Arc::clone(&barrier))));

    let app_req = app.clone();
    let inflight = tokio::spawn(async move {
        app_req
            .open_remote_readonly_document(
                host1.id,
                session1,
                sftp1,
                ReadOnlyDocumentId::new(),
                "/etc/evicted.conf".into(),
            )
            .await
    });

    entered.notified().await;
    app.read_only_ops.set_before_register_barrier(None);
    app.disconnect_host(host1.id).await.unwrap();

    // Evict (host1.id, session1) completely from the bounded sealed_sessions FIFO.
    for _ in 0..(crate::application::readonly_ops::MAX_SEALED_SESSIONS + 50) {
        app.read_only_ops
            .cancel_session(HostId::new(), HostSessionId::new());
    }
    assert!(!app.read_only_ops.is_session_sealed(host1.id, session1));

    // Even after FIFO eviction, live session/SFTP state under try_admit MUST reject Request A.
    barrier.wait().await;
    let err = inflight.await.unwrap().unwrap_err();
    assert_eq!(err.code, ErrorCode::Cancelled);
    let metrics = app.read_only_open_metrics();
    assert_eq!(metrics.held_permits, 0);
    assert_eq!(metrics.live_supervised_tasks, 0);
    assert_eq!(metrics.registered_requests, 0);

    // Replacing a retired SFTP channel on host2 seals only the old SFTP channel while keeping SSH/PTY alive.
    let transport2 = LifecycleTransport::new();
    install_lifecycle_transport(&app, host2.id, transport2.clone()).await;
    client2_old.retire_channel().await;
    let open_fut = app.open_sftp(host2.id);
    let release_fut = async {
        transport2.open_started.notified().await;
        transport2.release_open.notify_one();
    };
    let (open_res, _) = tokio::join!(open_fut, release_fut);
    let client2_new = open_res.unwrap();
    assert_ne!(client2_new.id, sftp2_old);
    assert_eq!(client2_new.host_session_id, session2);
    assert!(app.read_only_ops.is_sftp_sealed_channel(sftp2_old));
    assert!(
        app.list_terminals(host2.id)
            .await
            .unwrap()
            .iter()
            .any(|t| t.id == peer_terminal.id)
    );
    app.close_terminal(host2.id, session2, peer_terminal.id)
        .await
        .unwrap();
}

#[tokio::test]
async fn editor_single_authority_rejects_duplicate_and_allows_reload_after_discard_or_execute() {
    let (_profile, app, host, connection, client) = setup_editor_lifecycle().await;
    let first = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap();
    let dup = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap_err();
    assert_eq!(dup.code, ErrorCode::Conflict);

    // Discarding allows clean reopen.
    app.discard_remote_text_document(host, connection, client.info.id, first.id)
        .unwrap();
    let second = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap();
    let plan = app
        .plan_remote_text_save(
            host,
            connection,
            client.info.id,
            second.id,
            "updated-data".into(),
        )
        .await
        .unwrap();

    // Active SavePlan also blocks duplicate open.
    let dup_during_plan = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap_err();
    assert_eq!(dup_during_plan.code, ErrorCode::Conflict);

    let jobs = app
        .execute_file_plan(host, connection, client.info.id, plan.id)
        .await
        .unwrap()
        .jobs;
    assert_eq!(jobs.len(), 1);
    for _ in 0..50 {
        let current = app.list_transfers(Some(host));
        if current
            .iter()
            .any(|j| j.id == jobs[0].id && j.state == TransferState::Completed)
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    // Post-completion reload opens a fresh authority cleanly.
    let after_save = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap();
    assert_ne!(after_save.id, second.id);
}

#[tokio::test]
async fn editor_plan_conflict_and_active_transfer_lockout_recovery_preserves_single_authority() {
    let (_profile, app, host, connection, client) = setup_editor_lifecycle().await;
    let first = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap();

    // Simulate remote file change between open and plan -> Conflict returns authority to Ready.
    *client.editor_bytes_override.lock().unwrap() = Some(b"external-write".to_vec());
    let plan_err = app
        .plan_remote_text_save(
            host,
            connection,
            client.info.id,
            first.id,
            "local-draft".into(),
        )
        .await
        .unwrap_err();
    assert_eq!(plan_err.code, ErrorCode::Conflict);

    // Without discarding first.id, reopening fails immediately with Conflict (would persist 60m).
    let locked_err = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap_err();
    assert_eq!(locked_err.code, ErrorCode::Conflict);

    // Discarding the retained first.id unlocks reload immediately without waiting for DOCUMENT_LIFETIME.
    app.discard_remote_text_document(host, connection, client.info.id, first.id)
        .unwrap();
    *client.editor_bytes_override.lock().unwrap() = None;
    let second = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap();
    assert_ne!(second.id, first.id);

    // Stale discard of first.id is an idempotent no-op and must NOT release newly acquired second.id.
    app.discard_remote_text_document(host, connection, client.info.id, first.id)
        .unwrap();
    let second_still_active = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap_err();
    assert_eq!(second_still_active.code, ErrorCode::Conflict);

    // Active executing transfer continues blocking concurrent open until upload completes.
    client.stall_owned_upload.store(true, Ordering::SeqCst);
    let plan = app
        .plan_remote_text_save(
            host,
            connection,
            client.info.id,
            second.id,
            "updated-data".into(),
        )
        .await
        .unwrap();
    let jobs = app
        .execute_file_plan(host, connection, client.info.id, plan.id)
        .await
        .unwrap()
        .jobs;
    assert_eq!(jobs.len(), 1);
    client.upload_started.notified().await;

    let err_during_transfer = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap_err();
    assert_eq!(err_during_transfer.code, ErrorCode::Conflict);
    // Discarding consumed second.id must not release active transfer protection either.
    app.discard_remote_text_document(host, connection, client.info.id, second.id)
        .unwrap();
    let still_blocked = app
        .open_remote_text_file(host, connection, client.info.id, "/tmp/single.txt".into())
        .await
        .unwrap_err();
    assert_eq!(still_blocked.code, ErrorCode::Conflict);
}

#[tokio::test]
async fn def03_host_session_reports_monotonic_observation_revision_and_sftp_retirement() {
    let (_profile, app, host, connection, client) = setup_editor_lifecycle().await;

    let initial = app.get_session(host).await.unwrap();
    assert_eq!(initial.state, ConnectionState::Connected);
    assert_eq!(initial.host_session_id, Some(connection));
    assert_eq!(
        initial.sftp_channel,
        SftpChannelObservation::active(client.info.id)
    );
    assert!(initial.observation_revision > 0);

    // Repeat identical observation should stay monotonic without dropping revision
    let repeat = app.get_session(host).await.unwrap();
    assert!(repeat.observation_revision >= initial.observation_revision);

    // Retire the SFTP channel while keeping the SSH session connected
    client.retire_channel().await;
    let after_retire = app.get_session(host).await.unwrap();
    assert_eq!(after_retire.state, ConnectionState::Connected);
    assert_eq!(after_retire.host_session_id, Some(connection));
    assert!(after_retire.observation_revision > initial.observation_revision);
    assert_eq!(
        after_retire.sftp_channel,
        SftpChannelObservation::retired(Some(client.info.id))
    );

    // Install a replacement SFTP channel on the same SSH session
    let replacement = LifecycleSftpClient::new(host, connection);
    app.sftp_sessions
        .lock()
        .await
        .insert(host, replacement.clone());
    let after_reopen = app.get_session(host).await.unwrap();
    assert!(after_reopen.observation_revision > after_retire.observation_revision);
    assert_eq!(
        after_reopen.sftp_channel,
        SftpChannelObservation::active(replacement.info.id)
    );

    // Disconnect bumps revision again and resets sftp_channel to Absent
    app.disconnect_host(host).await.unwrap();
    let after_disconnect = app.get_session(host).await.unwrap();
    assert_eq!(after_disconnect.state, ConnectionState::Disconnected);
    assert!(after_disconnect.host_session_id.is_none());
    assert_eq!(
        after_disconnect.sftp_channel,
        SftpChannelObservation::absent()
    );
    assert!(after_disconnect.observation_revision > after_reopen.observation_revision);
}

#[tokio::test]
async fn observation_revision_enforces_js_safe_integer_ceiling_and_fails_closed() {
    let (_profile, app, host, _connection, client) = setup_editor_lifecycle().await;
    app.observation_revision.store(
        Application::MAX_JS_SAFE_OBSERVATION_REVISION,
        std::sync::atomic::Ordering::SeqCst,
    );
    assert_eq!(
        app.next_observation_revision().unwrap(),
        Application::MAX_JS_SAFE_OBSERVATION_REVISION
    );
    let err = app.next_observation_revision().unwrap_err();
    assert_eq!(err.code, ErrorCode::Policy);

    // Exhausted counter must also fail closed on get_session transition without wrapping
    client.retire_channel().await;
    let session_err = app.get_session(host).await.unwrap_err();
    assert_eq!(session_err.code, ErrorCode::Policy);
}

#[tokio::test]
async fn plan_and_execute_create_file_records_low_risk_audit_event() {
    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let slot = app.slot(host.id).await;
    let host_session_id = slot.data.lock().await.connection_id.unwrap();
    let client = LifecycleSftpClient::new(host.id, host_session_id);
    let sftp_session_id = client.info.id;
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());

    let plan = app
        .plan_create_file(
            host.id,
            host_session_id,
            sftp_session_id,
            "/tmp".into(),
            "empty.txt".into(),
        )
        .await
        .unwrap();
    assert_eq!(plan.kind, ubgops_model::FileOperationKind::CreateFile);
    assert_eq!(plan.risk, OperationRisk::Low);

    let jobs = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
        .await
        .expect("execute_file_plan for CreateFile must not fail audit risk classification")
        .jobs;
    assert!(jobs.is_empty());

    let contents = std::fs::read_to_string(profile.path().join("audit.jsonl")).unwrap();
    let events: Vec<ubgops_audit::AuditEvent> = contents
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let create_event = events
        .iter()
        .find(|event| event.operation.kind == "file.create_file")
        .expect("persisted file.create_file audit event");
    assert_eq!(create_event.host, host.id);
    assert_eq!(create_event.operation.risk, OperationRisk::Low);
    assert_eq!(create_event.outcome, AuditOutcome::Success);
}

#[tokio::test]
async fn plan_and_execute_tree_transfers_record_moderate_risk_audit_events() {
    struct TreeAuditClient {
        info: SftpSessionInfo,
        dirs: std::sync::Mutex<std::collections::HashSet<String>>,
        files: std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>,
        staging: std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>,
    }

    #[async_trait]
    impl ubgops_sftp::SftpClient for TreeAuditClient {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(
            &self,
            path: &str,
            _: CancellationToken,
        ) -> Result<DirectoryListing, AppError> {
            let prefix = format!("{}/", path.trim_end_matches('/'));
            let mut entries = Vec::new();
            for d in self.dirs.lock().unwrap().iter() {
                if let Some(rest) = d.strip_prefix(&prefix)
                    && !rest.is_empty()
                    && !rest.contains('/')
                {
                    entries.push(RemoteEntry {
                        name: rest.into(),
                        display_name: rest.into(),
                        path: d.clone(),
                        kind: RemoteEntryKind::Directory,
                        size_bytes: None,
                        modified_at: None,
                        permissions: Some("0755".into()),
                        uid: None,
                        gid: None,
                    });
                }
            }
            for (f, data) in self.files.lock().unwrap().iter() {
                if let Some(rest) = f.strip_prefix(&prefix)
                    && !rest.is_empty()
                    && !rest.contains('/')
                {
                    entries.push(RemoteEntry {
                        name: rest.into(),
                        display_name: rest.into(),
                        path: f.clone(),
                        kind: RemoteEntryKind::File,
                        size_bytes: Some(data.len().to_string()),
                        modified_at: Some("2023-11-14T22:13:20+00:00".into()),
                        permissions: Some("0644".into()),
                        uid: None,
                        gid: None,
                    });
                }
            }
            Ok(DirectoryListing {
                host_id: self.info.host_id,
                host_session_id: self.info.host_session_id,
                sftp_session_id: self.info.id,
                path: path.into(),
                entries,
                partial: false,
                entry_cap: 5_000,
            })
        }
        async fn stat(&self, path: &str) -> Result<RemoteEntry, AppError> {
            let name = path.rsplit_once('/').map_or(path, |(_, n)| n);
            if self.dirs.lock().unwrap().contains(path) {
                return Ok(RemoteEntry {
                    name: name.into(),
                    display_name: name.into(),
                    path: path.into(),
                    kind: RemoteEntryKind::Directory,
                    size_bytes: None,
                    modified_at: None,
                    permissions: Some("0755".into()),
                    uid: None,
                    gid: None,
                });
            }
            if let Some(data) = self.files.lock().unwrap().get(path) {
                return Ok(RemoteEntry {
                    name: name.into(),
                    display_name: name.into(),
                    path: path.into(),
                    kind: RemoteEntryKind::File,
                    size_bytes: Some(data.len().to_string()),
                    modified_at: Some("2023-11-14T22:13:20+00:00".into()),
                    permissions: Some("0644".into()),
                    uid: None,
                    gid: None,
                });
            }
            Err(AppError::new(ErrorCode::NotFound, "Not found"))
        }
        async fn identity(
            &self,
            path: &str,
        ) -> Result<Option<ubgops_sftp::EntryIdentity>, AppError> {
            if self.dirs.lock().unwrap().contains(path) {
                return Ok(Some(ubgops_sftp::EntryIdentity {
                    kind: RemoteEntryKind::Directory,
                    size: None,
                    modified: None,
                }));
            }
            Ok(self
                .files
                .lock()
                .unwrap()
                .get(path)
                .map(|d| ubgops_sftp::EntryIdentity {
                    kind: RemoteEntryKind::File,
                    size: Some(d.len() as u64),
                    modified: Some(1_700_000_000),
                }))
        }
        async fn create_dir(&self, path: &str) -> Result<(), AppError> {
            self.dirs.lock().unwrap().insert(path.into());
            Ok(())
        }
        async fn prepare_upload_permissions(
            &self,
            _: &str,
            _: &str,
            _: bool,
        ) -> Result<(), AppError> {
            Ok(())
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn upload_staged(
            &self,
            reader: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
            staging: &str,
            ownership: ubgops_sftp::StagingOwnership,
            _: CancellationToken,
            progress: ubgops_sftp::Progress,
        ) -> ubgops_sftp::StagedUploadResult {
            ownership.mark_owned();
            let mut bytes = Vec::new();
            tokio::io::AsyncReadExt::read_to_end(reader, &mut bytes)
                .await
                .unwrap();
            let len = bytes.len() as u64;
            progress(len);
            self.staging.lock().unwrap().insert(staging.into(), bytes);
            Ok(len)
        }
        async fn download(
            &self,
            remote: &str,
            _: Option<&ubgops_sftp::EntryIdentity>,
            _: u64,
            writer: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
            _: CancellationToken,
            progress: ubgops_sftp::Progress,
        ) -> Result<u64, AppError> {
            let bytes = self.files.lock().unwrap().get(remote).cloned().unwrap();
            tokio::io::AsyncWriteExt::write_all(writer, &bytes)
                .await
                .unwrap();
            let len = bytes.len() as u64;
            progress(len);
            Ok(len)
        }
        async fn commit_new(&self, staging: &str, destination: &str) -> Result<(), AppError> {
            let bytes = self.staging.lock().unwrap().remove(staging).unwrap();
            self.files.lock().unwrap().insert(destination.into(), bytes);
            Ok(())
        }
        async fn commit_replace(&self, staging: &str, destination: &str) -> Result<(), AppError> {
            let bytes = self.staging.lock().unwrap().remove(staging).unwrap();
            self.files.lock().unwrap().insert(destination.into(), bytes);
            Ok(())
        }
        async fn remove_owned_staging(
            &self,
            staging: &str,
        ) -> Result<ubgops_sftp::StagingCleanup, AppError> {
            self.staging.lock().unwrap().remove(staging);
            Ok(ubgops_sftp::StagingCleanup::Removed)
        }
        async fn close(&self) {}
    }

    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let slot = app.slot(host.id).await;
    let host_session_id = slot.data.lock().await.connection_id.unwrap();
    let sftp_session_id = SftpSessionId::new();
    let client = Arc::new(TreeAuditClient {
        info: SftpSessionInfo {
            id: sftp_session_id,
            host_id: host.id,
            host_session_id,
            protocol_version: 3,
            extensions: vec![
                SftpExtension {
                    name: "hardlink@openssh.com".into(),
                    version: "1".into(),
                },
                SftpExtension {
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
        dirs: std::sync::Mutex::new(std::collections::HashSet::from(["/srv/test".into()])),
        files: std::sync::Mutex::new(std::collections::HashMap::new()),
        staging: std::sync::Mutex::new(std::collections::HashMap::new()),
    });
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());

    let local_src = tempfile::tempdir().unwrap();
    let folder = local_src.path().join("audit-pkg");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("hello.txt"), b"audit").unwrap();
    let up_plan = app
        .plan_upload_tree(
            host.id,
            host_session_id,
            sftp_session_id,
            vec![ubgops_sftp::LocalUploadRoot::Directory {
                name: "audit-pkg".into(),
                directory: ubgops_sftp::open_local_directory(folder.canonicalize().unwrap())
                    .unwrap(),
            }],
            "/srv/test".into(),
            ConflictPolicy::Skip,
        )
        .await
        .unwrap();
    assert_eq!(up_plan.kind, ubgops_model::FileOperationKind::UploadTree);
    let up_jobs = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, up_plan.id)
        .await
        .expect("UploadTree must not fail audit risk classification")
        .jobs;
    assert_eq!(up_jobs.len(), 1);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while app
            .list_transfers(Some(host.id))
            .iter()
            .any(|j| j.id == up_jobs[0].id && j.state != TransferState::Completed)
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let local_dst = tempfile::tempdir().unwrap();
    let dl_plan = app
        .plan_download(
            host.id,
            host_session_id,
            sftp_session_id,
            vec!["/srv/test/audit-pkg".into()],
            ubgops_sftp::open_local_directory(local_dst.path().canonicalize().unwrap()).unwrap(),
            ConflictPolicy::Skip,
        )
        .await
        .unwrap();
    assert_eq!(dl_plan.kind, ubgops_model::FileOperationKind::DownloadTree);
    let dl_jobs = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, dl_plan.id)
        .await
        .expect("DownloadTree must not fail audit risk classification")
        .jobs;
    assert_eq!(dl_jobs.len(), 1);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while app
            .list_transfers(Some(host.id))
            .iter()
            .any(|j| j.id == dl_jobs[0].id && j.state != TransferState::Completed)
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let contents = std::fs::read_to_string(profile.path().join("audit.jsonl")).unwrap();
    let events: Vec<ubgops_audit::AuditEvent> = contents
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    for kind in ["file.upload_tree", "file.download_tree"] {
        let ev = events
            .iter()
            .find(|event| event.operation.kind == kind)
            .unwrap_or_else(|| panic!("missing audit event {kind}"));
        assert_eq!(ev.host, host.id);
        assert_eq!(ev.operation.risk, OperationRisk::Moderate);
        assert_eq!(ev.outcome, AuditOutcome::Success);
    }
}

#[tokio::test]
async fn plan_and_execute_set_permissions_records_moderate_audit_and_fails_closed() {
    struct ModeAuditClient {
        info: SftpSessionInfo,
        entries: std::sync::Mutex<std::collections::HashMap<String, (RemoteEntryKind, u32)>>,
        fail_set_with: std::sync::Mutex<Option<AppError>>,
    }

    #[async_trait]
    impl ubgops_sftp::SftpClient for ModeAuditClient {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(&self, _: &str, _: CancellationToken) -> Result<DirectoryListing, AppError> {
            unreachable!()
        }
        async fn stat(&self, _: &str) -> Result<RemoteEntry, AppError> {
            unreachable!()
        }
        async fn identity(
            &self,
            path: &str,
        ) -> Result<Option<ubgops_sftp::EntryIdentity>, AppError> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .get(path)
                .map(|(kind, _)| ubgops_sftp::EntryIdentity {
                    kind: *kind,
                    size: Some(64),
                    modified: Some(1_700_000_000),
                }))
        }
        async fn posix_mode(
            &self,
            path: &str,
        ) -> Result<(ubgops_sftp::EntryIdentity, u32), AppError> {
            let entries = self.entries.lock().unwrap();
            let Some((kind, mode)) = entries.get(path).copied() else {
                return Err(AppError::new(ErrorCode::NotFound, "Not found."));
            };
            if kind == RemoteEntryKind::Symlink {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "Permissions cannot be changed on symbolic links.",
                ));
            }
            Ok((
                ubgops_sftp::EntryIdentity {
                    kind,
                    size: Some(64),
                    modified: Some(1_700_000_000),
                },
                mode,
            ))
        }
        async fn set_permissions(&self, path: &str, mode: u32) -> Result<(), AppError> {
            if let Some(error) = self.fail_set_with.lock().unwrap().clone() {
                return Err(error);
            }
            if let Some((_, existing)) = self.entries.lock().unwrap().get_mut(path) {
                *existing = mode;
            }
            Ok(())
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn upload_staged(
            &self,
            _: &mut (dyn AsyncRead + Unpin + Send),
            _: &str,
            _: ubgops_sftp::StagingOwnership,
            _: CancellationToken,
            _: ubgops_sftp::Progress,
        ) -> ubgops_sftp::StagedUploadResult {
            unreachable!()
        }
        async fn download(
            &self,
            _: &str,
            _: Option<&ubgops_sftp::EntryIdentity>,
            _: u64,
            _: &mut (dyn AsyncWrite + Unpin + Send),
            _: CancellationToken,
            _: ubgops_sftp::Progress,
        ) -> Result<u64, AppError> {
            unreachable!()
        }
        async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn remove_owned_staging(
            &self,
            _: &str,
        ) -> Result<ubgops_sftp::StagingCleanup, AppError> {
            unreachable!()
        }
        async fn close(&self) {}
    }

    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let slot = app.slot(host.id).await;
    let host_session_id = slot.data.lock().await.connection_id.unwrap();
    let sftp_session_id = SftpSessionId::new();
    let secret_path = "/srv/test/audit-chmod-target.sh";
    let client = Arc::new(ModeAuditClient {
        info: SftpSessionInfo {
            id: sftp_session_id,
            host_id: host.id,
            host_session_id,
            protocol_version: 3,
            extensions: vec![],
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
        entries: std::sync::Mutex::new(std::collections::HashMap::from([
            (secret_path.into(), (RemoteEntryKind::File, 0o0644)),
            ("/srv/test/link".into(), (RemoteEntryKind::Symlink, 0o0777)),
            ("/srv/test/suid".into(), (RemoteEntryKind::File, 0o4755)),
            (
                "/srv/test/sgid".into(),
                (RemoteEntryKind::Directory, 0o2755),
            ),
            (
                "/srv/test/sticky".into(),
                (RemoteEntryKind::Directory, 0o1777),
            ),
        ])),
        fail_set_with: std::sync::Mutex::new(None),
    });
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());

    // Validation & fail-closed checks.
    assert_eq!(
        app.plan_set_permissions(
            host.id,
            host_session_id,
            sftp_session_id,
            secret_path.into(),
            0o4755
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::Validation
    );
    assert_eq!(
        app.plan_set_permissions(
            host.id,
            host_session_id,
            sftp_session_id,
            "/srv/test/link".into(),
            0o0644
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::FilePolicy
    );
    for special in ["/srv/test/suid", "/srv/test/sgid", "/srv/test/sticky"] {
        assert_eq!(
            app.plan_set_permissions(
                host.id,
                host_session_id,
                sftp_session_id,
                special.into(),
                0o0755
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::FilePolicy
        );
    }

    // Success path records file.set_permissions Moderate Success without leaking path.
    let plan = app
        .plan_set_permissions(
            host.id,
            host_session_id,
            sftp_session_id,
            secret_path.into(),
            0o0755,
        )
        .await
        .unwrap();
    assert_eq!(plan.kind, ubgops_model::FileOperationKind::SetPermissions);
    assert_eq!(plan.risk, OperationRisk::Moderate);
    let jobs = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
        .await
        .expect("execute_file_plan for SetPermissions must have reviewed risk")
        .jobs;
    assert!(jobs.is_empty());

    // Failed execution path records file.set_permissions Moderate Failed.
    *client.fail_set_with.lock().unwrap() = Some(AppError::new(
        ErrorCode::SftpDenied,
        "The remote account denied this file operation.",
    ));
    let fail_plan = app
        .plan_set_permissions(
            host.id,
            host_session_id,
            sftp_session_id,
            secret_path.into(),
            0o0600,
        )
        .await
        .unwrap();
    assert_eq!(
        app.execute_file_plan(host.id, host_session_id, sftp_session_id, fail_plan.id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::SftpDenied
    );

    let contents = std::fs::read_to_string(profile.path().join("audit.jsonl")).unwrap();
    assert!(
        !contents.contains("audit-chmod-target.sh"),
        "audit.jsonl must not leak remote file paths"
    );
    let mode_events: Vec<ubgops_audit::AuditEvent> = contents
        .lines()
        .map(|line| serde_json::from_str::<ubgops_audit::AuditEvent>(line).unwrap())
        .filter(|event| event.operation.kind == "file.set_permissions")
        .collect();
    assert_eq!(mode_events.len(), 2);
    assert_eq!(mode_events[0].host, host.id);
    assert_eq!(mode_events[0].actor, AuditActor::User);
    assert_eq!(mode_events[0].operation.risk, OperationRisk::Moderate);
    assert_eq!(mode_events[0].outcome, AuditOutcome::Success);
    assert_eq!(mode_events[1].host, host.id);
    assert_eq!(mode_events[1].actor, AuditActor::User);
    assert_eq!(mode_events[1].operation.risk, OperationRisk::Moderate);
    assert_eq!(mode_events[1].outcome, AuditOutcome::Failed);
}

#[tokio::test]
async fn execute_file_plan_sync_sftp_audits_success_failed_cancelled_and_outcome_unknown_once() {
    struct OutcomeSftpClient {
        info: SftpSessionInfo,
        calls: AtomicUsize,
        next_result: std::sync::Mutex<Result<(), AppError>>,
    }

    #[async_trait]
    impl ubgops_sftp::SftpClient for OutcomeSftpClient {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(&self, _: &str, _: CancellationToken) -> Result<DirectoryListing, AppError> {
            Err(unused_sftp())
        }
        async fn stat(&self, _: &str) -> Result<RemoteEntry, AppError> {
            Err(unused_sftp())
        }
        async fn identity(&self, _: &str) -> Result<Option<ubgops_sftp::EntryIdentity>, AppError> {
            Ok(None)
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn create_empty_file(&self, _: &str) -> Result<(), AppError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.next_result.lock().unwrap().clone()
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn upload_staged(
            &self,
            _: &mut (dyn AsyncRead + Unpin + Send),
            _: &str,
            _: ubgops_sftp::StagingOwnership,
            _: CancellationToken,
            _: ubgops_sftp::Progress,
        ) -> ubgops_sftp::StagedUploadResult {
            Err(ubgops_sftp::StagedUploadFailure::NotCreated(unused_sftp()))
        }
        async fn download(
            &self,
            _: &str,
            _: Option<&ubgops_sftp::EntryIdentity>,
            _: u64,
            _: &mut (dyn AsyncWrite + Unpin + Send),
            _: CancellationToken,
            _: ubgops_sftp::Progress,
        ) -> Result<u64, AppError> {
            Err(unused_sftp())
        }
        async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn remove_owned_staging(
            &self,
            _: &str,
        ) -> Result<ubgops_sftp::StagingCleanup, AppError> {
            Ok(ubgops_sftp::StagingCleanup::Removed)
        }
        async fn close(&self) {}
    }

    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let slot = app.slot(host.id).await;
    let host_session_id = slot.data.lock().await.connection_id.unwrap();
    let client = Arc::new(OutcomeSftpClient {
        info: LifecycleSftpClient::new(host.id, host_session_id)
            .info
            .clone(),
        calls: AtomicUsize::new(0),
        next_result: std::sync::Mutex::new(Ok(())),
    });
    let sftp_session_id = client.info.id;
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());

    let cases: [(&str, Result<(), AppError>, AuditOutcome); 4] = [
        ("ok.txt", Ok(()), AuditOutcome::Success),
        (
            "denied.txt",
            Err(AppError::new(ErrorCode::SftpDenied, "Permission denied.")),
            AuditOutcome::Failed,
        ),
        (
            "cancel.txt",
            Err(AppError::new(ErrorCode::Cancelled, "Operation cancelled.")),
            AuditOutcome::Cancelled,
        ),
        (
            "unknown.txt",
            Err(AppError::new(ErrorCode::OutcomeUnknown, "Reply lost.")),
            AuditOutcome::OutcomeUnknown,
        ),
    ];

    for (index, (name, mock_outcome, expected_audit)) in cases.into_iter().enumerate() {
        *client.next_result.lock().unwrap() = mock_outcome.clone();
        let plan = app
            .plan_create_file(
                host.id,
                host_session_id,
                sftp_session_id,
                "/tmp".into(),
                name.into(),
            )
            .await
            .unwrap();
        let exec = app
            .execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
            .await;
        match mock_outcome {
            Ok(()) => {
                let res = exec.expect("expected Ok");
                assert!(res.jobs.is_empty());
                assert_eq!(res.audit_status, AuditWriteStatus::Persisted);
            }
            Err(expected_err) => {
                assert_eq!(exec.unwrap_err().code, expected_err.code);
            }
        }
        assert_eq!(
            client.calls.load(Ordering::SeqCst),
            index + 1,
            "must execute exactly once with zero retries for {name}"
        );
        // Consumed plan must not be re-executable.
        assert!(
            app.execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
                .await
                .is_err()
        );
        assert_eq!(client.calls.load(Ordering::SeqCst), index + 1);

        let contents = std::fs::read_to_string(profile.path().join("audit.jsonl")).unwrap();
        let events: Vec<ubgops_audit::AuditEvent> = contents
            .lines()
            .map(|line| serde_json::from_str::<ubgops_audit::AuditEvent>(line).unwrap())
            .filter(|event| event.operation.kind == "file.create_file")
            .collect();
        assert_eq!(
            events.len(),
            index + 1,
            "exactly 1 audit event per execution"
        );
        assert_eq!(events[index].outcome, expected_audit);
    }
}

#[tokio::test]
async fn audit_write_failure_preserves_executed_file_plan_job_ids_errors_and_host_mutations() {
    struct FailAuditSftpClient {
        info: SftpSessionInfo,
        create_calls: AtomicUsize,
        fail_create_with: std::sync::Mutex<Option<AppError>>,
        upload_calls: AtomicUsize,
    }

    #[async_trait]
    impl ubgops_sftp::SftpClient for FailAuditSftpClient {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(&self, _: &str, _: CancellationToken) -> Result<DirectoryListing, AppError> {
            Err(unused_sftp())
        }
        async fn stat(&self, _: &str) -> Result<RemoteEntry, AppError> {
            Err(unused_sftp())
        }
        async fn identity(&self, _: &str) -> Result<Option<ubgops_sftp::EntryIdentity>, AppError> {
            Ok(None)
        }
        async fn editor_revision(&self, _: &str) -> Result<ubgops_sftp::EditorRevision, AppError> {
            Ok(ubgops_sftp::EditorRevision {
                identity: ubgops_sftp::EntryIdentity {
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
            Ok(b"data".to_vec())
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn create_empty_file(&self, _: &str) -> Result<(), AppError> {
            self.create_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(err) = self.fail_create_with.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(())
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            Err(unused_sftp())
        }
        async fn upload_staged(
            &self,
            _: &mut (dyn AsyncRead + Unpin + Send),
            _: &str,
            ownership: ubgops_sftp::StagingOwnership,
            _: CancellationToken,
            progress: ubgops_sftp::Progress,
        ) -> ubgops_sftp::StagedUploadResult {
            self.upload_calls.fetch_add(1, Ordering::SeqCst);
            ownership.mark_owned();
            progress(5);
            Ok(5)
        }
        async fn download(
            &self,
            _: &str,
            _: Option<&ubgops_sftp::EntryIdentity>,
            _: u64,
            _: &mut (dyn AsyncWrite + Unpin + Send),
            _: CancellationToken,
            _: ubgops_sftp::Progress,
        ) -> Result<u64, AppError> {
            Err(unused_sftp())
        }
        async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn remove_owned_staging(
            &self,
            _: &str,
        ) -> Result<ubgops_sftp::StagingCleanup, AppError> {
            Ok(ubgops_sftp::StagingCleanup::Removed)
        }
        async fn close(&self) {}
    }

    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let slot = app.slot(host.id).await;
    let host_session_id = slot.data.lock().await.connection_id.unwrap();
    let client = Arc::new(FailAuditSftpClient {
        info: LifecycleSftpClient::new(host.id, host_session_id)
            .info
            .clone(),
        create_calls: AtomicUsize::new(0),
        fail_create_with: std::sync::Mutex::new(None),
        upload_calls: AtomicUsize::new(0),
    });
    let sftp_session_id = client.info.id;
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());

    // Force every subsequent audit write to fail by replacing audit.jsonl with a directory.
    let audit_path = profile.path().join("audit.jsonl");
    std::fs::remove_file(&audit_path).unwrap();
    std::fs::create_dir(&audit_path).unwrap();

    // 1. Sync SFTP mutation returns Ok with AuditWriteStatus::Failed and zero re-execution.
    let create_plan = app
        .plan_create_file(
            host.id,
            host_session_id,
            sftp_session_id,
            "/tmp".into(),
            "after-audit-fail.txt".into(),
        )
        .await
        .unwrap();
    let create_res = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, create_plan.id)
        .await
        .expect("audit failure must not mask executed sync SFTP mutation");
    assert!(create_res.jobs.is_empty());
    assert_eq!(create_res.audit_status, AuditWriteStatus::Failed);
    assert_eq!(client.create_calls.load(Ordering::SeqCst), 1);

    // 2. Sync SFTP OutcomeUnknown error is preserved rather than replaced by Persistence error.
    *client.fail_create_with.lock().unwrap() =
        Some(AppError::new(ErrorCode::OutcomeUnknown, "Reply dropped."));
    let unknown_plan = app
        .plan_create_file(
            host.id,
            host_session_id,
            sftp_session_id,
            "/tmp".into(),
            "unknown-audit-fail.txt".into(),
        )
        .await
        .unwrap();
    let unknown_err = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, unknown_plan.id)
        .await
        .unwrap_err();
    assert_eq!(unknown_err.code, ErrorCode::OutcomeUnknown);
    assert_eq!(client.create_calls.load(Ordering::SeqCst), 2);

    // 3. Async accepted transfer (EditText) returns real accepted job ID with AuditWriteStatus::Failed.
    let doc = app
        .open_remote_text_file(
            host.id,
            host_session_id,
            sftp_session_id,
            "/tmp/edit.txt".into(),
        )
        .await
        .unwrap();
    let edit_plan = app
        .plan_remote_text_save(
            host.id,
            host_session_id,
            sftp_session_id,
            doc.id,
            "hello".into(),
        )
        .await
        .unwrap();
    assert_eq!(edit_plan.risk, OperationRisk::High);
    let edit_res = app
        .execute_file_plan(host.id, host_session_id, sftp_session_id, edit_plan.id)
        .await
        .expect("audit failure must not mask accepted transfer job");
    assert_eq!(edit_res.audit_status, AuditWriteStatus::Failed);
    assert_eq!(edit_res.jobs.len(), 1);
    let accepted_job_id = edit_res.jobs[0].id;
    assert!(
        app.list_transfers(Some(host.id))
            .iter()
            .any(|j| j.id == accepted_job_id)
    );
    // Consumed plan cannot be re-executed.
    assert!(
        app.execute_file_plan(host.id, host_session_id, sftp_session_id, edit_plan.id)
            .await
            .is_err()
    );

    // 4. host.save returns HostSaveResult with AuditWriteStatus::Failed while host is persisted.
    let mut second_input = input();
    second_input.display_name = "Audit Fail Host".into();
    let save_res = app
        .save_host(second_input, Some(credential()))
        .await
        .expect("audit failure must not mask persisted host save");
    assert_eq!(save_res.audit_status, AuditWriteStatus::Failed);
    assert!(
        app.list_hosts()
            .unwrap()
            .iter()
            .any(|h| h.id == save_res.host.id)
    );

    // 5. host.delete returns HostDeleteResult with AuditWriteStatus::Failed while host is deleted.
    let delete_res = app
        .delete_host(save_res.host.id)
        .await
        .expect("audit failure must not mask persisted host delete");
    assert_eq!(delete_res.audit_status, AuditWriteStatus::Failed);
    assert!(
        !app.list_hosts()
            .unwrap()
            .iter()
            .any(|h| h.id == save_res.host.id)
    );
}

#[tokio::test]
async fn execute_file_plan_audits_exact_plan_risk_for_every_file_operation_kind() {
    use ubgops_model::FileOperationKind;

    struct AllKindsSftpClient {
        info: SftpSessionInfo,
    }

    #[async_trait]
    impl ubgops_sftp::SftpClient for AllKindsSftpClient {
        fn info(&self) -> SftpSessionInfo {
            self.info.clone()
        }
        async fn list(
            &self,
            path: &str,
            _: CancellationToken,
        ) -> Result<DirectoryListing, AppError> {
            let entries = if path == "/srv/dir" {
                vec![RemoteEntry {
                    name: "item.txt".into(),
                    display_name: "item.txt".into(),
                    path: "/srv/dir/item.txt".into(),
                    kind: RemoteEntryKind::File,
                    size_bytes: Some("4".into()),
                    modified_at: None,
                    permissions: Some("-rw-r--r--".into()),
                    uid: Some(1000),
                    gid: Some(1000),
                }]
            } else {
                vec![]
            };
            Ok(DirectoryListing {
                host_id: self.info.host_id,
                host_session_id: self.info.host_session_id,
                sftp_session_id: self.info.id,
                path: path.into(),
                entries,
                partial: false,
                entry_cap: 5_000,
            })
        }
        async fn stat(&self, path: &str) -> Result<RemoteEntry, AppError> {
            let is_dir = matches!(path, "/srv" | "/srv/dir");
            Ok(RemoteEntry {
                name: path.rsplit('/').next().unwrap_or(path).into(),
                display_name: path.rsplit('/').next().unwrap_or(path).into(),
                path: path.into(),
                kind: if is_dir {
                    RemoteEntryKind::Directory
                } else {
                    RemoteEntryKind::File
                },
                size_bytes: Some("4".into()),
                modified_at: None,
                permissions: Some(if is_dir { "drwxr-xr-x" } else { "-rw-r--r--" }.into()),
                uid: Some(1000),
                gid: Some(1000),
            })
        }
        async fn identity(
            &self,
            path: &str,
        ) -> Result<Option<ubgops_sftp::EntryIdentity>, AppError> {
            if matches!(
                path,
                "/srv/new-dir"
                    | "/srv/new-file.txt"
                    | "/srv/renamed.txt"
                    | "/srv/upload.txt"
                    | "/srv/up-tree"
            ) || path.starts_with("/srv/up-tree/")
            {
                return Ok(None);
            }
            let kind = if matches!(path, "/srv" | "/srv/dir") {
                RemoteEntryKind::Directory
            } else {
                RemoteEntryKind::File
            };
            Ok(Some(ubgops_sftp::EntryIdentity {
                kind,
                size: Some(4),
                modified: Some(1),
            }))
        }
        async fn editor_revision(&self, _: &str) -> Result<ubgops_sftp::EditorRevision, AppError> {
            Ok(ubgops_sftp::EditorRevision {
                identity: ubgops_sftp::EntryIdentity {
                    kind: RemoteEntryKind::File,
                    size: Some(4),
                    modified: Some(1),
                },
                raw_mode: 0o100644,
                uid: 1000,
                gid: 1000,
            })
        }
        async fn read_editor_bytes(&self, _: &str) -> Result<Vec<u8>, AppError> {
            Ok(b"data".to_vec())
        }
        async fn posix_mode(&self, _: &str) -> Result<(ubgops_sftp::EntryIdentity, u32), AppError> {
            Ok((
                ubgops_sftp::EntryIdentity {
                    kind: RemoteEntryKind::File,
                    size: Some(4),
                    modified: Some(1),
                },
                0o100644,
            ))
        }
        async fn set_permissions(&self, _: &str, _: u32) -> Result<(), AppError> {
            Ok(())
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn create_empty_file(&self, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn remove_file(&self, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn remove_dir(&self, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn rename_noclobber(&self, _: &str, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn upload_staged(
            &self,
            _: &mut (dyn AsyncRead + Unpin + Send),
            _: &str,
            ownership: ubgops_sftp::StagingOwnership,
            _: CancellationToken,
            progress: ubgops_sftp::Progress,
        ) -> ubgops_sftp::StagedUploadResult {
            ownership.mark_owned();
            progress(4);
            Ok(4)
        }
        async fn download(
            &self,
            _: &str,
            _: Option<&ubgops_sftp::EntryIdentity>,
            _: u64,
            writer: &mut (dyn AsyncWrite + Unpin + Send),
            _: CancellationToken,
            progress: ubgops_sftp::Progress,
        ) -> Result<u64, AppError> {
            use tokio::io::AsyncWriteExt;
            writer.write_all(b"data").await.unwrap();
            progress(4);
            Ok(4)
        }
        async fn commit_new(&self, _: &str, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn commit_replace(&self, _: &str, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn remove_owned_staging(
            &self,
            _: &str,
        ) -> Result<ubgops_sftp::StagingCleanup, AppError> {
            Ok(ubgops_sftp::StagingCleanup::Removed)
        }
        async fn close(&self) {}
    }

    fn expected_kind_and_risk(kind: FileOperationKind) -> (&'static str, OperationRisk) {
        match kind {
            FileOperationKind::Upload => ("file.transfer.accepted", OperationRisk::Moderate),
            FileOperationKind::UploadTree => ("file.upload_tree", OperationRisk::Moderate),
            FileOperationKind::Download => ("file.transfer.accepted", OperationRisk::Moderate),
            FileOperationKind::DownloadTree => ("file.download_tree", OperationRisk::Moderate),
            FileOperationKind::CreateDirectory => ("file.create_directory", OperationRisk::Low),
            FileOperationKind::CreateFile => ("file.create_file", OperationRisk::Low),
            FileOperationKind::Rename => ("file.rename", OperationRisk::Moderate),
            FileOperationKind::Delete => ("file.delete", OperationRisk::Destructive),
            FileOperationKind::EditText => ("file.editor_save.accepted", OperationRisk::High),
            FileOperationKind::SetPermissions => ("file.set_permissions", OperationRisk::Moderate),
        }
    }

    let (profile, app, _) = setup(false);
    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    app.connect_host(host.id).await.unwrap();
    let slot = app.slot(host.id).await;
    let host_session_id = slot.data.lock().await.connection_id.unwrap();
    let client = Arc::new(AllKindsSftpClient {
        info: LifecycleSftpClient::new(host.id, host_session_id)
            .info
            .clone(),
    });
    let sftp_session_id = client.info.id;
    app.sftp_sessions
        .lock()
        .await
        .insert(host.id, client.clone());

    let local_src = tempfile::tempdir().unwrap();
    let upload_file_path = local_src.path().join("upload.txt");
    std::fs::write(&upload_file_path, b"data").unwrap();
    let local_tree_root = local_src.path().join("up-tree");
    std::fs::create_dir(&local_tree_root).unwrap();
    std::fs::write(local_tree_root.join("child.txt"), b"data").unwrap();
    let local_dst = tempfile::tempdir().unwrap();

    let local_item = ubgops_sftp::open_local_source(
        upload_file_path.canonicalize().unwrap(),
        "upload.txt".into(),
    )
    .unwrap();
    let upload_root = ubgops_sftp::LocalUploadRoot::Directory {
        name: "up-tree".into(),
        directory: ubgops_sftp::open_local_directory(local_tree_root.canonicalize().unwrap())
            .unwrap(),
    };
    let download_dir =
        ubgops_sftp::open_local_directory(local_dst.path().canonicalize().unwrap()).unwrap();

    let doc = app
        .open_remote_text_file(
            host.id,
            host_session_id,
            sftp_session_id,
            "/srv/edit.txt".into(),
        )
        .await
        .unwrap();

    let plans = vec![
        app.plan_upload(
            host.id,
            host_session_id,
            sftp_session_id,
            vec![local_item],
            "/srv".into(),
            ConflictPolicy::Skip,
        )
        .await
        .unwrap(),
        app.plan_upload_tree(
            host.id,
            host_session_id,
            sftp_session_id,
            vec![upload_root],
            "/srv".into(),
            ConflictPolicy::Skip,
        )
        .await
        .unwrap(),
        app.plan_download(
            host.id,
            host_session_id,
            sftp_session_id,
            vec!["/srv/source.txt".into()],
            download_dir.clone(),
            ConflictPolicy::Skip,
        )
        .await
        .unwrap(),
        app.plan_download(
            host.id,
            host_session_id,
            sftp_session_id,
            vec!["/srv/dir".into()],
            download_dir,
            ConflictPolicy::Skip,
        )
        .await
        .unwrap(),
        app.plan_create_directory(
            host.id,
            host_session_id,
            sftp_session_id,
            "/srv".into(),
            "new-dir".into(),
        )
        .await
        .unwrap(),
        app.plan_create_file(
            host.id,
            host_session_id,
            sftp_session_id,
            "/srv".into(),
            "new-file.txt".into(),
        )
        .await
        .unwrap(),
        app.plan_rename(
            host.id,
            host_session_id,
            sftp_session_id,
            "/srv/old.txt".into(),
            "renamed.txt".into(),
        )
        .await
        .unwrap(),
        app.plan_delete(
            host.id,
            host_session_id,
            sftp_session_id,
            "/srv/delete.txt".into(),
        )
        .await
        .unwrap(),
        app.plan_remote_text_save(
            host.id,
            host_session_id,
            sftp_session_id,
            doc.id,
            "updated".into(),
        )
        .await
        .unwrap(),
        app.plan_set_permissions(
            host.id,
            host_session_id,
            sftp_session_id,
            "/srv/chmod.txt".into(),
            0o0600,
        )
        .await
        .unwrap(),
    ];
    assert_eq!(plans.len(), 10);

    let mut seen_kinds = std::collections::HashSet::new();
    for plan in plans {
        let (expected_audit_kind, expected_risk) = expected_kind_and_risk(plan.kind);
        assert_eq!(
            plan.risk, expected_risk,
            "unexpected plan risk for {:?}",
            plan.kind
        );
        assert_eq!(
            crate::application::files::file_operation_audit_kind(plan.kind),
            expected_audit_kind
        );
        let before_count = std::fs::read_to_string(profile.path().join("audit.jsonl"))
            .unwrap()
            .lines()
            .count();
        let res = app
            .execute_file_plan(host.id, host_session_id, sftp_session_id, plan.id)
            .await
            .unwrap_or_else(|e| panic!("plan {:?} failed: {e}", plan.kind));
        assert_eq!(res.audit_status, AuditWriteStatus::Persisted);

        let contents = std::fs::read_to_string(profile.path().join("audit.jsonl")).unwrap();
        let events: Vec<ubgops_audit::AuditEvent> = contents
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(events.len(), before_count + 1);
        let last = events.last().unwrap();
        assert_eq!(last.operation.kind, expected_audit_kind);
        assert_eq!(
            last.operation.risk, plan.risk,
            "audit risk must match plan risk for {:?}",
            plan.kind
        );
        assert_eq!(last.outcome, AuditOutcome::Success);
        seen_kinds.insert(format!("{:?}", plan.kind));
    }
    assert_eq!(seen_kinds.len(), 10);
}

#[tokio::test]
async fn audit_failure_preserves_connect_trust_rotation_refresh_and_disconnect_outcomes() {
    struct AuditSepState {
        connect_error: std::sync::Mutex<Option<AppError>>,
        fail_discover: AtomicBool,
        connect_calls: AtomicUsize,
        discover_calls: AtomicUsize,
    }

    struct AuditSepProvider {
        state: Arc<AuditSepState>,
    }

    struct AuditSepSession {
        state: Arc<AuditSepState>,
        cancel: CancellationToken,
    }

    #[async_trait]
    impl ConnectionProvider for AuditSepProvider {
        async fn connect(
            &self,
            _: &Host,
            _: Credential,
            cancel: CancellationToken,
        ) -> Result<Arc<dyn ConnectedTransport>, AppError> {
            self.state.connect_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(err) = self.state.connect_error.lock().unwrap().take() {
                return Err(err);
            }
            Ok(Arc::new(AuditSepSession {
                state: self.state.clone(),
                cancel,
            }))
        }
    }

    #[async_trait]
    impl RemoteSession for AuditSepSession {
        async fn execute(
            &self,
            command: ReadOnlyCommand,
            _: CancellationToken,
        ) -> Result<String, AppError> {
            if command == ReadOnlyCommand::Hostname {
                self.state.discover_calls.fetch_add(1, Ordering::SeqCst);
                if self.state.fail_discover.load(Ordering::SeqCst) {
                    return Err(AppError::new(
                        ErrorCode::Discovery,
                        "Controlled discovery failure.",
                    ));
                }
            }
            Ok(match command {
                ReadOnlyCommand::Hostname => "audit-sep-host\n",
                ReadOnlyCommand::OsRelease => "NAME=Linux\nVERSION_ID=1\n",
                ReadOnlyCommand::Kernel => "6.8.0\n",
                ReadOnlyCommand::Architecture => "x86_64\n",
                _ => "",
            }
            .into())
        }
        async fn disconnect(&self) -> Result<(), AppError> {
            self.cancel.cancel();
            Ok(())
        }
        fn is_closed(&self) -> bool {
            self.cancel.is_cancelled()
        }
    }

    #[async_trait]
    impl MutationTransport<SystemdResetFailed> for AuditSepSession {
        async fn dispatch(
            &self,
            _: &ConsumedAuthority<SystemdResetFailed>,
            _: CancellationToken,
        ) -> MutationTransportOutcome {
            MutationTransportOutcome::CompletionConfirmed { success: true }
        }
    }
    #[async_trait]
    impl MutationTransport<SystemdTryRestart> for AuditSepSession {
        async fn dispatch(
            &self,
            _: &ConsumedAuthority<SystemdTryRestart>,
            _: CancellationToken,
        ) -> MutationTransportOutcome {
            MutationTransportOutcome::CompletionConfirmed { success: true }
        }
    }
    #[async_trait]
    impl MutationTransport<SystemdReload> for AuditSepSession {
        async fn dispatch(
            &self,
            _: &ConsumedAuthority<SystemdReload>,
            _: CancellationToken,
        ) -> MutationTransportOutcome {
            MutationTransportOutcome::CompletionConfirmed { success: true }
        }
    }
    #[async_trait]
    impl MutationTransport<SystemdStart> for AuditSepSession {
        async fn dispatch(
            &self,
            _: &ConsumedAuthority<SystemdStart>,
            _: CancellationToken,
        ) -> MutationTransportOutcome {
            MutationTransportOutcome::CompletionConfirmed { success: true }
        }
    }
    #[async_trait]
    impl TerminalConnector for AuditSepSession {
        async fn open_terminal(
            &self,
            _: TerminalSize,
            _: CancellationToken,
        ) -> Result<Arc<dyn TerminalChannel>, AppError> {
            Err(AppError::new(ErrorCode::TerminalUnavailable, "unused"))
        }
    }
    #[async_trait]
    impl ubgops_sftp::SftpConnector for AuditSepSession {
        async fn open_sftp(
            &self,
            _: HostId,
            _: HostSessionId,
        ) -> Result<Arc<dyn ubgops_sftp::SftpClient>, AppError> {
            Err(AppError::new(ErrorCode::SftpUnavailable, "unused"))
        }
    }

    let state = Arc::new(AuditSepState {
        connect_error: std::sync::Mutex::new(None),
        fail_discover: AtomicBool::new(false),
        connect_calls: AtomicUsize::new(0),
        discover_calls: AtomicUsize::new(0),
    });
    let (profile, mut app, _) = setup(false);
    Arc::get_mut(&mut app).expect("unique application").provider = Arc::new(AuditSepProvider {
        state: state.clone(),
    });

    let host = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;

    // Force every subsequent audit write to fail with Persistence.
    let audit_path = profile.path().join("audit.jsonl");
    std::fs::remove_file(&audit_path).unwrap();
    std::fs::create_dir(&audit_path).unwrap();

    let old_fp = HostFingerprint {
        algorithm: "ssh-ed25519".into(),
        sha256: format!("SHA256:{}", "A".repeat(43)),
    };
    let new_fp = HostFingerprint {
        algorithm: "ssh-ed25519".into(),
        sha256: format!("SHA256:{}", "B".repeat(43)),
    };
    let unknown_err = app
        .known_hosts
        .verify("localhost", 22, &old_fp)
        .expect_err("first contact");
    assert_eq!(unknown_err.code, ErrorCode::UnknownHostKey);
    let challenge = (*unknown_err.host_key.clone().expect("challenge")).clone();

    // 1. connect_host primary failure (UnknownHostKey) is preserved when audit fails.
    *state.connect_error.lock().unwrap() = Some(unknown_err);
    let connect_err = app.connect_host(host.id).await.unwrap_err();
    assert_eq!(connect_err.code, ErrorCode::UnknownHostKey);
    assert_eq!(state.connect_calls.load(Ordering::SeqCst), 1);
    let awaiting = app.get_session(host.id).await.unwrap();
    assert_eq!(awaiting.state, ConnectionState::AwaitingTrust);
    assert_eq!(
        awaiting.error.as_ref().and_then(|e| e.host_key.as_deref()),
        Some(&challenge)
    );

    // 2. trust_host_key returns Ok(()) even when audit fails, and updates known_hosts once.
    app.trust_host_key(host.id, challenge.clone())
        .await
        .expect("audit failure must not mask applied host key trust");
    assert_eq!(
        app.known_hosts.fingerprint("localhost", 22).unwrap(),
        Some(old_fp.clone())
    );
    let after_trust = app.get_session(host.id).await.unwrap();
    assert_eq!(after_trust.state, ConnectionState::Disconnected);
    assert!(after_trust.error.is_none());
    assert_eq!(
        app.trust_host_key(host.id, challenge)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );

    // 3. connect_host success is preserved when audit fails.
    app.connect_host(host.id)
        .await
        .expect("audit failure must not hide live connected session");
    assert_eq!(state.connect_calls.load(Ordering::SeqCst), 2);
    let connected = app.get_session(host.id).await.unwrap();
    assert_eq!(connected.state, ConnectionState::Connected);
    assert!(connected.host_session_id.is_some());
    assert!(connected.discovery.is_some());

    // 4. refresh_host success and primary failure are both preserved when audit fails.
    let discovers_before = state.discover_calls.load(Ordering::SeqCst);
    app.refresh_host(host.id)
        .await
        .expect("audit failure must not mask successful discovery refresh");
    assert_eq!(
        state.discover_calls.load(Ordering::SeqCst),
        discovers_before + 1
    );
    assert_eq!(
        app.get_session(host.id).await.unwrap().state,
        ConnectionState::Connected
    );

    state.fail_discover.store(true, Ordering::SeqCst);
    app.refresh_host(host.id)
        .await
        .expect("optional probe failure becomes a warning and audit failure must not mask it");
    assert_eq!(
        state.discover_calls.load(Ordering::SeqCst),
        discovers_before + 2
    );
    assert!(!app.slot(host.id).await.data.lock().await.refreshing);
    assert!(
        !app.get_session(host.id)
            .await
            .unwrap()
            .discovery
            .unwrap()
            .warnings
            .is_empty()
    );

    // 4b. refresh_host cancellation preserves ErrorCode::Cancelled rather than audit Persistence error.
    let cancel_err_res = {
        let slot = app.slot(host.id).await;
        let cancel_token = slot.data.lock().await.cancel.clone();
        cancel_token.cancel();
        app.refresh_host(host.id).await.unwrap_err()
    };
    assert_eq!(cancel_err_res.code, ErrorCode::Cancelled);

    // 5. disconnect_host succeeds cleanly even when audit fails.
    app.disconnect_host(host.id)
        .await
        .expect("audit failure must not mask disconnect outcome");
    let disconnected = app.get_session(host.id).await.unwrap();
    assert_eq!(disconnected.state, ConnectionState::Disconnected);
    assert!(disconnected.host_session_id.is_none());

    // 6. execute_host_key_rotation preserves both primary Conflict error and applied Ok(()).
    let changed_err = app
        .known_hosts
        .verify("localhost", 22, &new_fp)
        .expect_err("changed key");
    assert_eq!(changed_err.code, ErrorCode::ChangedHostKey);
    {
        let slot = app.slot(host.id).await;
        let mut data = slot.data.lock().await;
        data.view = HostSession::disconnected(host.id);
        data.view.state = ConnectionState::Failed;
        data.view.error = Some(changed_err);
    }
    let stale_plan = app.plan_host_key_rotation(host.id).await.unwrap();
    app.slot(host.id).await.data.lock().await.generation += 1;
    let rot_err = app
        .execute_host_key_rotation(host.id, stale_plan.id)
        .await
        .unwrap_err();
    assert_eq!(rot_err.code, ErrorCode::Conflict);
    assert_eq!(
        app.known_hosts.fingerprint("localhost", 22).unwrap(),
        Some(old_fp)
    );

    let live_plan = app.plan_host_key_rotation(host.id).await.unwrap();
    app.execute_host_key_rotation(host.id, live_plan.id)
        .await
        .expect("audit failure must not mask applied host key rotation");
    assert_eq!(
        app.known_hosts.fingerprint("localhost", 22).unwrap(),
        Some(new_fp)
    );
    let after_rotate = app.get_session(host.id).await.unwrap();
    assert_eq!(after_rotate.state, ConnectionState::Disconnected);
    assert!(after_rotate.error.is_none());
    assert_eq!(
        app.execute_host_key_rotation(host.id, live_plan.id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
}

#[tokio::test]
async fn remove_secret_failure_preserves_host_save_delete_audit_and_cleanup() {
    struct FailDeleteSecretStore {
        inner: Arc<dyn SecretStore>,
        fail_delete: AtomicBool,
        delete_calls: AtomicUsize,
    }

    impl SecretStore for FailDeleteSecretStore {
        fn put(&self, id: HostId, credential: &Credential) -> Result<(), AppError> {
            self.inner.put(id, credential)
        }
        fn get(&self, id: HostId) -> Result<Credential, AppError> {
            self.inner.get(id)
        }
        fn delete(&self, id: HostId) -> Result<(), AppError> {
            self.delete_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_delete.load(Ordering::SeqCst) {
                return Err(AppError::new(
                    ErrorCode::SecureStorage,
                    "Simulated secret cleanup failure.",
                ));
            }
            self.inner.delete(id)
        }
    }

    let (profile, mut app, _) = setup(false);
    let real_secrets = app.secrets.clone();
    let failing_secrets = Arc::new(FailDeleteSecretStore {
        inner: real_secrets,
        fail_delete: AtomicBool::new(false),
        delete_calls: AtomicUsize::new(0),
    });
    Arc::get_mut(&mut app).expect("unique application").secrets = failing_secrets.clone();

    let saved = app
        .save_host(input(), Some(credential()))
        .await
        .unwrap()
        .host;
    let initial_cred_id = app.repository.get(saved.id).unwrap().credential_id;

    // 1. save_host with credential replacement succeeds, warns on failed cleanup, and audits.
    failing_secrets.fail_delete.store(true, Ordering::SeqCst);
    let mut updated_input = input();
    updated_input.id = Some(saved.id);
    updated_input.display_name = "Updated Host".into();
    let save_res = app
        .save_host(updated_input, Some(credential()))
        .await
        .expect("secret cleanup failure must not fail committed host save");
    assert_eq!(save_res.host.display_name, "Updated Host");
    assert_eq!(save_res.audit_status, AuditWriteStatus::Persisted);
    assert!(save_res.cleanup_warning.is_some());
    assert_eq!(failing_secrets.delete_calls.load(Ordering::SeqCst), 1);
    let stored_after_save = app.repository.get(saved.id).unwrap();
    assert_eq!(stored_after_save.host.display_name, "Updated Host");
    assert_ne!(stored_after_save.credential_id, initial_cred_id);
    let save_events = audit_events(profile.path());
    assert!(save_events.iter().any(|e| e.host == saved.id
        && e.operation.kind == "host.save"
        && e.operation.risk == OperationRisk::Low
        && e.outcome == AuditOutcome::Success));

    // 2. delete_host populates monitor + terminal, then fails remove_secret: metadata, cleanup, and audit all complete.
    app.connect_host(saved.id).await.unwrap();
    let host_session_id = app
        .get_session(saved.id)
        .await
        .unwrap()
        .host_session_id
        .unwrap();
    app.sample_host_monitor(saved.id, host_session_id)
        .await
        .unwrap();
    app.open_terminal(saved.id, terminal_size()).await.unwrap();
    assert!(app.monitor_baselines.lock().await.contains_key(&saved.id));
    assert!(!app.terminals.list(saved.id).await.is_empty());

    let delete_res = app
        .delete_host(saved.id)
        .await
        .expect("secret cleanup failure must not abort host deletion or cleanup");
    assert_eq!(delete_res.audit_status, AuditWriteStatus::Persisted);
    assert!(delete_res.cleanup_warning.is_some());
    assert_eq!(failing_secrets.delete_calls.load(Ordering::SeqCst), 2);
    assert!(app.list_hosts().unwrap().is_empty());
    assert!(!app.monitor_baselines.lock().await.contains_key(&saved.id));
    assert!(!app.monitor_gates.lock().await.contains_key(&saved.id));
    assert!(app.terminals.list(saved.id).await.is_empty());
    assert!(!app.sessions.lock().await.contains_key(&saved.id));
    let delete_events = audit_events(profile.path());
    assert!(delete_events.iter().any(|e| e.host == saved.id
        && e.operation.kind == "host.delete"
        && e.operation.risk == OperationRisk::Low
        && e.outcome == AuditOutcome::Success));
}
