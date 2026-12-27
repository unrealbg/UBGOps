#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod commands;
mod editor_window;
mod lifecycle;
mod local_access;
mod update_download;
mod update_install;
mod updates;
use tauri::{DragDropEvent, Emitter, Manager};
use ubgops_core::Application;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SftpDragHoverPayload {
    phase: &'static str,
    x: f64,
    y: f64,
    item_count: usize,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SftpDragDropPayload {
    drop_id: ubgops_model::PendingDropId,
    x: f64,
    y: f64,
    item_count: usize,
    display_names: Vec<String>,
}

fn ensure_private_directory(path: &std::path::Path) -> Result<(), Box<dyn std::error::Error>> {
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        return Err("Profile directory must not be a symlink".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !path.exists() {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(path)?;
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path)?;
    }
    Ok(())
}

pub(crate) fn is_allowed_window_navigation(window_label: &str, url: &tauri::Url) -> bool {
    is_allowed_window_navigation_for_mode(window_label, url, cfg!(debug_assertions))
}

fn is_allowed_window_navigation_for_mode(
    window_label: &str,
    url: &tauri::Url,
    allow_dev_origin: bool,
) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let allowed_origin = match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) => true,
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("http", Some("localhost"), Some(1420)) if allow_dev_origin => true,
        _ => false,
    };
    if !allowed_origin {
        return false;
    }
    match window_label {
        editor_window::MAIN_WINDOW_LABEL => matches!(url.path(), "/" | "/index.html"),
        editor_window::EDITOR_WINDOW_LABEL => url.path() == "/editor.html",
        _ => false,
    }
}

#[cfg(any(debug_assertions, feature = "isolated-test-profile"))]
fn read_isolated_profile_marker(
    path: &std::path::Path,
) -> Result<String, Box<dyn std::error::Error>> {
    use std::io::Read as _;
    let marker = path.join(".ubgops-isolated-test-profile");
    let file = std::fs::File::open(marker)?;
    let mut text = String::new();
    file.take(64).read_to_string(&mut text)?;
    Ok(text)
}

fn resolve_app_data_directory(
    app: &tauri::App,
) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    #[cfg(any(debug_assertions, feature = "isolated-test-profile"))]
    if let Some(value) = std::env::var_os("UBGOPS_TEST_APP_DATA_DIR") {
        let candidate = std::path::PathBuf::from(value);
        ubgops_sftp::validate_local_directory(&candidate)?;
        let marker = read_isolated_profile_marker(&candidate)?;
        if !matches!(
            marker.as_str(),
            "ubgops-goal-01a-isolated\n" | "ubgops-goal-02a-isolated\n"
        ) {
            return Err("Invalid isolated test profile directory".into());
        }
        return Ok(candidate);
    }
    Ok(app.path().app_data_dir()?)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let application = tauri::Builder::default()
        .setup(|app| {
            let directory = resolve_app_data_directory(app)?;
            ensure_private_directory(&directory)?;
            let log_directory = directory.join("logs");
            ensure_private_directory(&log_directory)?;
            let log=tracing_appender::rolling::Builder::new()
                .rotation(tracing_appender::rolling::Rotation::DAILY)
                .filename_prefix("ubgops").filename_suffix("jsonl").max_log_files(7)
                .build(log_directory)?;
            let (writer,guard)=tracing_appender::non_blocking(log);
            // Third-party debug logging is deliberately disabled, regardless of RUST_LOG.
            tracing_subscriber::fmt().json().with_ansi(false)
                .with_env_filter("off,ubgops_core=info,ubgops_ssh=info,ubgops_discovery=info,ubgops_operations=info,ubgops_desktop=info")
                .with_writer(writer).try_init().map_err(|_|"Cannot initialize local logging")?;
            app.manage(lifecycle::LogGuardService::new(guard));
            app.manage(lifecycle::LifecycleCoordinator::default());
            app.manage(lifecycle::ExitCoordinator::default());
            app.manage(lifecycle::WindowCloseGuard::default());
            app.manage(editor_window::EditorWindowCoordinator::default());
            app.manage(Application::open(&directory)?);
            app.manage(local_access::LocalAccessService::default());
            app.manage(updates::UpdateService::default());
            tauri::WebviewWindowBuilder::new(
                app,
                editor_window::MAIN_WINDOW_LABEL,
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("UBGOps")
            .inner_size(1320.0, 860.0)
            .min_inner_size(960.0, 640.0)
            .background_color(tauri::window::Color(0x10, 0x14, 0x18, 0xff))
            .on_navigation(|url| is_allowed_window_navigation(editor_window::MAIN_WINDOW_LABEL, url))
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build()?;
            tracing::info!(version=env!("CARGO_PKG_VERSION"),"UBGOps application ready");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == editor_window::EDITOR_WINDOW_LABEL {
                    let editor_coord = window
                        .app_handle()
                        .state::<editor_window::EditorWindowCoordinator>();
                    match editor_coord.on_editor_close_requested(window.label()) {
                        editor_window::EditorCloseGateDecision::AllowNonEditor
                        | editor_window::EditorCloseGateDecision::AllowAuthorizedClose
                        | editor_window::EditorCloseGateDecision::AllowUninitializedClose { .. } => {}
                        editor_window::EditorCloseGateDecision::PreventDuplicate { .. } => {
                            api.prevent_close();
                        }
                        editor_window::EditorCloseGateDecision::PreventAndNotify {
                            window_epoch,
                        } => {
                            api.prevent_close();
                            if let Err(error) = window.emit_to(
                                editor_window::EDITOR_WINDOW_LABEL,
                                editor_window::EDITOR_WINDOW_CLOSE_REQUESTED_EVENT,
                                editor_window::EditorWindowCloseRequestedPayload { window_epoch },
                            ) {
                                tracing::error!(?error, "Failed to deliver detached editor close request");
                                editor_coord.clear_close_request(window_epoch);
                            } else {
                                let _ = window.app_handle().emit_to(
                                    editor_window::MAIN_WINDOW_LABEL,
                                    editor_window::EDITOR_WINDOW_LIFECYCLE_EVENT,
                                    editor_window::EditorWindowLifecycleEvent {
                                        window_epoch,
                                        kind: editor_window::EditorWindowLifecycleKind::CloseRequested,
                                    },
                                );
                            }
                        }
                    }
                    return;
                }
                let guard = window.app_handle().state::<lifecycle::WindowCloseGuard>();
                let lifecycle_sealed = window
                    .app_handle()
                    .state::<lifecycle::LifecycleCoordinator>()
                    .is_sealed();
                match guard.on_window_close_requested_with_lifecycle(window.label(), lifecycle_sealed)
                {
                    lifecycle::CloseGateDecision::AllowNonMain
                    | lifecycle::CloseGateDecision::AllowApprovedClose => {}
                    lifecycle::CloseGateDecision::PreventFailClosed
                    | lifecycle::CloseGateDecision::PreventDuplicate { .. } => {
                        api.prevent_close();
                    }
                    lifecycle::CloseGateDecision::PreventAndEmitChallenge(challenge) => {
                        api.prevent_close();
                        if let Err(error) = window.emit_to(
                            window.label(),
                            lifecycle::WINDOW_CLOSE_REQUESTED_EVENT,
                            challenge,
                        ) {
                            tracing::error!(?error, "Failed to deliver window close challenge");
                            guard.abort_unemitted_challenge(challenge.request_id);
                        }
                    }
                }
            } else if let tauri::WindowEvent::DragDrop(drag_event) = event
                && window.label() == editor_window::MAIN_WINDOW_LABEL
            {
                match drag_event {
                    DragDropEvent::Enter { paths, position } => {
                        let _ = window.emit_to(
                            editor_window::MAIN_WINDOW_LABEL,
                            "ubgops://sftp-drag-hover",
                            SftpDragHoverPayload {
                                phase: "enter",
                                x: position.x,
                                y: position.y,
                                item_count: paths.len(),
                            },
                        );
                    }
                    DragDropEvent::Over { position } => {
                        let _ = window.emit_to(
                            editor_window::MAIN_WINDOW_LABEL,
                            "ubgops://sftp-drag-hover",
                            SftpDragHoverPayload {
                                phase: "over",
                                x: position.x,
                                y: position.y,
                                item_count: 0,
                            },
                        );
                    }
                    DragDropEvent::Leave => {
                        let _ = window.emit_to(
                            editor_window::MAIN_WINDOW_LABEL,
                            "ubgops://sftp-drag-hover",
                            SftpDragHoverPayload {
                                phase: "leave",
                                x: 0.0,
                                y: 0.0,
                                item_count: 0,
                            },
                        );
                    }
                    DragDropEvent::Drop { paths, position } => {
                        let local = window.app_handle().state::<local_access::LocalAccessService>();
                        if let Some((drop_id, display_names)) = local.stage_drag_drop(paths.clone())
                        {
                            let item_count = display_names.len();
                            let _ = window.emit_to(
                                editor_window::MAIN_WINDOW_LABEL,
                                "ubgops://sftp-drag-drop",
                                SftpDragDropPayload {
                                    drop_id,
                                    x: position.x,
                                    y: position.y,
                                    item_count,
                                    display_names,
                                },
                            );
                        }
                    }
                    _ => {}
                }
            } else if let tauri::WindowEvent::Destroyed = event
                && window.label() == editor_window::MAIN_WINDOW_LABEL
            {
                window
                    .app_handle()
                    .state::<editor_window::EditorWindowCoordinator>()
                    .authorize_and_close_for_main_exit(window.app_handle());
            } else if let tauri::WindowEvent::Destroyed = event
                && window.label() == editor_window::EDITOR_WINDOW_LABEL
            {
                let editor_coord = window
                    .app_handle()
                    .state::<editor_window::EditorWindowCoordinator>();
                if let Some((window_epoch, expected)) =
                    editor_coord.on_editor_destroyed(window.label())
                {
                    let kind = if expected {
                        editor_window::EditorWindowLifecycleKind::Closed
                    } else {
                        editor_window::EditorWindowLifecycleKind::DestroyedUnexpectedly
                    };
                    let _ = window.app_handle().emit_to(
                        editor_window::MAIN_WINDOW_LABEL,
                        editor_window::EDITOR_WINDOW_LIFECYCLE_EVENT,
                        editor_window::EditorWindowLifecycleEvent { window_epoch, kind },
                    );
                }
            }
        })
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![commands::list_hosts,commands::save_host,commands::choose_private_key_file,commands::discard_private_key_import,commands::delete_host,commands::connect_host,commands::disconnect_host,commands::reconnect_host,commands::get_session,commands::get_host_ssh_trust,commands::trust_host_key,commands::plan_host_key_rotation,commands::execute_host_key_rotation,commands::refresh_host,commands::sample_host_monitor,commands::list_host_services,commands::plan_service_reset_failed,commands::discard_service_reset_failed,commands::execute_service_reset_failed,commands::plan_service_try_restart,commands::discard_service_try_restart,commands::execute_service_try_restart,commands::plan_service_reload,commands::discard_service_reload,commands::execute_service_reload,commands::plan_service_start,commands::discard_service_start,commands::execute_service_start,commands::list_host_network,commands::list_host_routes,commands::list_host_listening_ports,commands::list_host_dns_configuration,commands::list_host_logs,commands::list_host_containers,commands::list_terminals,commands::open_terminal,commands::poll_terminal,commands::write_terminal,commands::resize_terminal,commands::rename_terminal,commands::close_terminal,commands::open_sftp,commands::list_remote_directory,commands::remote_properties,commands::open_remote_text_file,commands::open_remote_readonly_document,commands::cancel_remote_readonly_open,commands::plan_remote_text_save,commands::discard_remote_text_document,commands::choose_upload_files,commands::choose_upload_folder,commands::choose_download_directory,commands::claim_drag_drop_upload,commands::discard_drag_drop,commands::plan_upload,commands::plan_download,commands::plan_create_directory,commands::plan_create_file,commands::plan_rename,commands::plan_delete,commands::plan_set_permissions,commands::execute_file_plan,commands::discard_file_plan,commands::discard_local_grant,commands::list_transfers,commands::cancel_transfer,commands::plan_retry_transfer,commands::set_window_close_guard,commands::resolve_window_close,commands::open_detached_editor_window,commands::sync_detached_editor_state,commands::close_detached_editor_window,commands::detached_editor_ready,commands::dispatch_detached_editor_intent,commands::get_update_state,commands::check_for_update,commands::download_announced_update,commands::install_verified_update])
        .build(tauri::generate_context!())?;
    application.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            let main_open = app.get_webview_window("main").is_some();
            let lifecycle_sealed = app.state::<lifecycle::LifecycleCoordinator>().is_sealed();
            match app
                .state::<lifecycle::WindowCloseGuard>()
                .on_app_exit_requested_with_lifecycle(main_open, lifecycle_sealed)
            {
                lifecycle::AppExitDecision::ProceedToExitCoordinator => {}
                lifecycle::AppExitDecision::PreventFailClosed => {
                    api.prevent_exit();
                    return;
                }
                lifecycle::AppExitDecision::PreventAndEmitChallenge(challenge) => {
                    api.prevent_exit();
                    if let Some(challenge) = challenge {
                        let delivered = app
                            .get_webview_window("main")
                            .map(|main_window| {
                                main_window.emit_to(
                                    "main",
                                    lifecycle::WINDOW_CLOSE_REQUESTED_EVENT,
                                    challenge,
                                )
                            })
                            .transpose();
                        if !matches!(delivered, Ok(Some(()))) {
                            app.state::<lifecycle::WindowCloseGuard>()
                                .abort_unemitted_challenge(challenge.request_id);
                        }
                    }
                    return;
                }
            }
            match app.state::<lifecycle::ExitCoordinator>().request() {
                lifecycle::ExitRequest::AllowExit => {}
                lifecycle::ExitRequest::PreventExit => api.prevent_exit(),
                lifecycle::ExitRequest::StartCleanup => {
                    api.prevent_exit();
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        match lifecycle::run_tauri_exit_attempt(app.clone()).await {
                            Ok(()) => {}
                            Err(failure) => {
                                tracing::error!(
                                    stage = failure.stage,
                                    code = ?failure.error.code,
                                    "Application exit cleanup did not complete"
                                );
                            }
                        }
                    });
                }
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_policy_allows_only_bundled_entrypoints_and_blocks_external_and_cross_window() {
        for ok_main in [
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "https://tauri.localhost/",
            "http://tauri.localhost/index.html",
        ] {
            let parsed = tauri::Url::parse(ok_main).unwrap();
            assert!(
                is_allowed_window_navigation_for_mode(
                    editor_window::MAIN_WINDOW_LABEL,
                    &parsed,
                    false
                ),
                "expected allowed main URL: {ok_main}"
            );
        }
        let editor_ok = tauri::Url::parse("tauri://localhost/editor.html").unwrap();
        assert!(is_allowed_window_navigation_for_mode(
            editor_window::EDITOR_WINDOW_LABEL,
            &editor_ok,
            false
        ));
        assert!(is_allowed_window_navigation_for_mode(
            editor_window::MAIN_WINDOW_LABEL,
            &tauri::Url::parse("http://localhost:1420/index.html").unwrap(),
            true
        ));
        assert!(!is_allowed_window_navigation_for_mode(
            editor_window::MAIN_WINDOW_LABEL,
            &tauri::Url::parse("http://localhost:1420/index.html").unwrap(),
            false
        ));

        for bad in [
            "https://example.com/",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,hi",
            "ms-msdt:id",
            "tauri://localhost/editor.html",
            "https://user@tauri.localhost/",
        ] {
            let parsed = tauri::Url::parse(bad).unwrap();
            assert!(
                !is_allowed_window_navigation_for_mode(
                    editor_window::MAIN_WINDOW_LABEL,
                    &parsed,
                    false
                ),
                "expected denied main URL: {bad}"
            );
        }
        assert!(!is_allowed_window_navigation_for_mode(
            editor_window::EDITOR_WINDOW_LABEL,
            &tauri::Url::parse("tauri://localhost/index.html").unwrap(),
            false
        ));
    }
}
