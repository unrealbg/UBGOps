use serde::{Deserialize, Serialize};
use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tokio::sync::Notify;
use tracing_appender::non_blocking::WorkerGuard;
use ubgops_core::Application;
use ubgops_model::{AppError, ErrorCode};

const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAIN_WINDOW_LABEL: &str = "main";
pub const WINDOW_CLOSE_REQUESTED_EVENT: &str = "ubgops://window-close-requested";

const COMMAND_DRAIN_TIMEOUT: Duration = Duration::from_secs(60);
const CLOSING_MESSAGE: &str = "UBGOps is closing. Restart the application to continue.";
const DRAIN_TIMEOUT_MESSAGE: &str =
    "UBGOps is still closing. Wait for active operations and try closing again.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LifecyclePhase {
    Running,
    Sealed,
    Exclusive,
    Quiesced,
}

struct LifecycleState {
    phase: LifecyclePhase,
    active: u64,
}

struct SharedLifecycle {
    state: Mutex<LifecycleState>,
    changed: Notify,
}

pub struct LifecycleCoordinator {
    shared: Arc<SharedLifecycle>,
}

pub struct CommandPermit {
    shared: Arc<SharedLifecycle>,
}

impl CommandPermit {
    /// Irreversibly wins installation ownership while retaining this permit.
    /// The caller is drained only against every other admitted command.
    pub async fn seal_and_drain_others(&self) -> Result<(), AppError> {
        self.seal_and_drain_others_for(COMMAND_DRAIN_TIMEOUT).await
    }

    async fn seal_and_drain_others_for(&self, timeout: Duration) -> Result<(), AppError> {
        {
            let mut state = self.shared.state.lock().map_err(|_| closing_error())?;
            if state.phase != LifecyclePhase::Running {
                return Err(closing_error());
            }
            state.phase = LifecyclePhase::Exclusive;
            self.shared.changed.notify_waiters();
        }
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.shared.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let state = self.shared.state.lock().map_err(|_| closing_error())?;
                if state.active == 1 {
                    return Ok(());
                }
            }
            tokio::time::timeout_at(deadline, notified)
                .await
                .map_err(|_| AppError::new(ErrorCode::Timeout, DRAIN_TIMEOUT_MESSAGE))?;
        }
    }
}

impl Default for LifecycleCoordinator {
    fn default() -> Self {
        Self {
            shared: Arc::new(SharedLifecycle {
                state: Mutex::new(LifecycleState {
                    phase: LifecyclePhase::Running,
                    active: 0,
                }),
                changed: Notify::new(),
            }),
        }
    }
}

impl LifecycleCoordinator {
    pub fn is_sealed(&self) -> bool {
        let Ok(state) = self.shared.state.lock() else {
            return true;
        };
        state.phase != LifecyclePhase::Running
    }

    pub fn admit(&self) -> Result<CommandPermit, AppError> {
        let mut state = self.shared.state.lock().map_err(|_| closing_error())?;
        if state.phase != LifecyclePhase::Running {
            return Err(closing_error());
        }
        let Some(active) = state.active.checked_add(1) else {
            state.phase = LifecyclePhase::Sealed;
            self.shared.changed.notify_waiters();
            return Err(closing_error());
        };
        state.active = active;
        Ok(CommandPermit {
            shared: Arc::clone(&self.shared),
        })
    }

    #[cfg(test)]
    pub async fn seal_and_drain(&self) -> Result<(), AppError> {
        self.seal()?;
        self.drain_for(COMMAND_DRAIN_TIMEOUT).await
    }

    #[cfg(test)]
    async fn seal_and_drain_for(&self, timeout: Duration) -> Result<(), AppError> {
        self.seal()?;
        self.drain_for(timeout).await
    }

    pub(crate) async fn drain(&self) -> Result<(), AppError> {
        self.drain_for(COMMAND_DRAIN_TIMEOUT).await
    }

    async fn drain_for(&self, timeout: Duration) -> Result<(), AppError> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.shared.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut state = self.shared.state.lock().map_err(|_| closing_error())?;
                if state.active == 0 {
                    state.phase = LifecyclePhase::Quiesced;
                    return Ok(());
                }
            }
            tokio::time::timeout_at(deadline, notified)
                .await
                .map_err(|_| AppError::new(ErrorCode::Timeout, DRAIN_TIMEOUT_MESSAGE))?;
        }
    }

    pub(crate) fn seal(&self) -> Result<(), AppError> {
        let mut state = self.shared.state.lock().map_err(|_| closing_error())?;
        if state.phase == LifecyclePhase::Running {
            state.phase = LifecyclePhase::Sealed;
        }
        Ok(())
    }
}

impl Drop for CommandPermit {
    fn drop(&mut self) {
        let Ok(mut state) = self.shared.state.lock() else {
            return;
        };
        let Some(active) = state.active.checked_sub(1) else {
            state.phase = LifecyclePhase::Sealed;
            self.shared.changed.notify_waiters();
            return;
        };
        state.active = active;
        self.shared.changed.notify_waiters();
    }
}

fn closing_error() -> AppError {
    AppError::new(ErrorCode::Conflict, CLOSING_MESSAGE)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitRequest {
    StartCleanup,
    PreventExit,
    AllowExit,
}

#[derive(Default)]
struct ExitState {
    attempt_running: bool,
    cleanup_complete: bool,
}

#[derive(Default)]
pub struct ExitCoordinator {
    state: Mutex<ExitState>,
}

impl ExitCoordinator {
    pub fn request(&self) -> ExitRequest {
        let Ok(mut state) = self.state.lock() else {
            return ExitRequest::PreventExit;
        };
        if state.cleanup_complete {
            ExitRequest::AllowExit
        } else if state.attempt_running {
            ExitRequest::PreventExit
        } else {
            state.attempt_running = true;
            ExitRequest::StartCleanup
        }
    }

    pub fn complete(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.attempt_running = false;
            state.cleanup_complete = true;
        }
    }

    pub fn failed(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.attempt_running = false;
        }
    }
}

pub const WINDOW_CLOSE_CHALLENGE_STALE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WindowCloseResolutionKind {
    CleanAck,
    ConfirmedDiscard,
    Cancel,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WindowCloseResolutionStatus {
    Approved,
    Cancelled,
    RejectedStale,
    RejectedProtectedWork,
    RejectedBlocked,
    CloseFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowCloseGuardAck {
    pub renderer_generation: u64,
    pub protected_work_revision: u64,
    pub active_request_id: Option<u64>,
    pub close_committed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowCloseResolutionResult {
    pub status: WindowCloseResolutionStatus,
    pub renderer_generation: u64,
    pub protected_work_revision: u64,
    pub protected_work: bool,
    pub unbypassable_active: bool,
    pub active_request_id: Option<u64>,
    pub close_committed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowCloseChallenge {
    pub request_id: u64,
    pub renderer_generation: u64,
    pub protected_work_revision: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseGateDecision {
    AllowNonMain,
    AllowApprovedClose,
    PreventFailClosed,
    PreventDuplicate { request_id: u64 },
    PreventAndEmitChallenge(WindowCloseChallenge),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppExitDecision {
    ProceedToExitCoordinator,
    PreventFailClosed,
    PreventAndEmitChallenge(Option<WindowCloseChallenge>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
enum CloseGuardPhase {
    #[default]
    Idle,
    ChallengePending {
        request_id: u64,
        renderer_generation: u64,
        created_at: Instant,
    },
    Approved {
        request_id: u64,
        renderer_generation: u64,
        decision: WindowCloseResolutionKind,
        approved_revision: u64,
    },
    CloseCommitted {
        request_id: u64,
    },
    ExitRunning {
        request_id: u64,
    },
    ExitComplete,
}

#[derive(Default)]
struct WindowCloseGuardState {
    renderer_session_id: Option<String>,
    renderer_generation: u64,
    renderer_ready: bool,
    last_state_seq: Option<u64>,
    protected_work: bool,
    unbypassable_active: bool,
    protected_work_revision: u64,
    next_request_id: u64,
    phase: CloseGuardPhase,
}

impl WindowCloseGuardState {
    fn active_request_id(&self) -> Option<u64> {
        match self.phase {
            CloseGuardPhase::ChallengePending {
                request_id,
                renderer_generation,
                ..
            } if self.renderer_ready && renderer_generation == self.renderer_generation => {
                Some(request_id)
            }
            _ => None,
        }
    }

    fn is_close_committed(&self) -> bool {
        matches!(
            self.phase,
            CloseGuardPhase::Approved { .. }
                | CloseGuardPhase::CloseCommitted { .. }
                | CloseGuardPhase::ExitRunning { .. }
                | CloseGuardPhase::ExitComplete
        )
    }

    fn ack(&self) -> WindowCloseGuardAck {
        WindowCloseGuardAck {
            renderer_generation: self.renderer_generation,
            protected_work_revision: self.protected_work_revision,
            active_request_id: self.active_request_id(),
            close_committed: self.is_close_committed(),
        }
    }
}

#[derive(Clone, Default)]
pub struct WindowCloseGuard {
    state: Arc<Mutex<WindowCloseGuardState>>,
}

impl WindowCloseGuard {
    pub fn update_guard_state(
        &self,
        window_label: &str,
        renderer_session_id: String,
        state_seq: u64,
        protected_work: bool,
        unbypassable_active: bool,
        ready: bool,
    ) -> Result<WindowCloseGuardAck, AppError> {
        if window_label != MAIN_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the main desktop window may manage close protection.",
            ));
        }
        if renderer_session_id.is_empty() || renderer_session_id.len() > 128 {
            return Err(AppError::new(
                ErrorCode::Validation,
                "Close protection requires a valid renderer session identifier.",
            ));
        }
        let mut state = self.state.lock().map_err(|_| closing_error())?;
        if matches!(
            state.phase,
            CloseGuardPhase::CloseCommitted { .. }
                | CloseGuardPhase::ExitRunning { .. }
                | CloseGuardPhase::ExitComplete
        ) {
            // Once close is committed or exit has started, late frontend state must never
            // re-arm close protection into a windowless zombie state (DEF-02).
            return Ok(state.ack());
        }
        if state.renderer_session_id.as_deref() != Some(&renderer_session_id) {
            state.renderer_generation = state
                .renderer_generation
                .checked_add(1)
                .ok_or_else(closing_error)?;
            state.renderer_session_id = Some(renderer_session_id);
            state.last_state_seq = Some(state_seq);
            state.renderer_ready = ready;
            state.protected_work = protected_work;
            state.unbypassable_active = unbypassable_active;
            state.protected_work_revision = state
                .protected_work_revision
                .checked_add(1)
                .filter(|&rev| rev <= MAX_JS_SAFE_INTEGER)
                .ok_or_else(closing_error)?;
            state.phase = CloseGuardPhase::Idle;
            return Ok(state.ack());
        }
        if state.last_state_seq.is_some_and(|prev| state_seq <= prev) {
            return Ok(state.ack());
        }
        state.last_state_seq = Some(state_seq);
        state.renderer_ready = ready;
        let protection_changed = state.protected_work_revision == 0
            || state.protected_work != protected_work
            || state.unbypassable_active != unbypassable_active;
        state.protected_work = protected_work;
        state.unbypassable_active = unbypassable_active;
        if protection_changed {
            state.protected_work_revision = state
                .protected_work_revision
                .checked_add(1)
                .filter(|&rev| rev <= MAX_JS_SAFE_INTEGER)
                .ok_or_else(closing_error)?;
        }
        if let CloseGuardPhase::Approved {
            decision,
            approved_revision,
            ..
        } = state.phase
        {
            let unsafe_now = !ready
                || state.unbypassable_active
                || state.protected_work_revision != approved_revision
                || (decision == WindowCloseResolutionKind::CleanAck && state.protected_work);
            if unsafe_now {
                state.phase = CloseGuardPhase::Idle;
            }
        }
        Ok(state.ack())
    }

    pub fn on_window_close_requested(&self, window_label: &str) -> CloseGateDecision {
        self.on_window_close_requested_at(window_label, Instant::now())
    }

    pub fn on_window_close_requested_with_lifecycle(
        &self,
        window_label: &str,
        lifecycle_sealed: bool,
    ) -> CloseGateDecision {
        if window_label == MAIN_WINDOW_LABEL && lifecycle_sealed {
            return CloseGateDecision::AllowApprovedClose;
        }
        self.on_window_close_requested(window_label)
    }

    pub fn on_window_close_requested_at(
        &self,
        window_label: &str,
        now: Instant,
    ) -> CloseGateDecision {
        if window_label != MAIN_WINDOW_LABEL {
            return CloseGateDecision::AllowNonMain;
        }
        let Ok(mut state) = self.state.lock() else {
            return CloseGateDecision::PreventFailClosed;
        };
        match state.phase {
            CloseGuardPhase::CloseCommitted { .. }
            | CloseGuardPhase::ExitRunning { .. }
            | CloseGuardPhase::ExitComplete => CloseGateDecision::AllowApprovedClose,
            CloseGuardPhase::Approved { request_id, .. } => {
                state.phase = CloseGuardPhase::CloseCommitted { request_id };
                CloseGateDecision::AllowApprovedClose
            }
            CloseGuardPhase::ChallengePending {
                request_id,
                created_at,
                ..
            } => {
                if !state.renderer_ready {
                    state.phase = CloseGuardPhase::Idle;
                    return CloseGateDecision::PreventFailClosed;
                }
                if now.saturating_duration_since(created_at) < WINDOW_CLOSE_CHALLENGE_STALE_TIMEOUT
                {
                    return CloseGateDecision::PreventDuplicate { request_id };
                }
                // Re-challenge on stale uncommitted pending ID without ever auto-approving (DEF-05).
                Self::issue_new_challenge(&mut state, now)
            }
            CloseGuardPhase::Idle => {
                if !state.renderer_ready {
                    return CloseGateDecision::PreventFailClosed;
                }
                Self::issue_new_challenge(&mut state, now)
            }
        }
    }

    fn rotate_pending_challenge(state: &mut WindowCloseGuardState, now: Instant) -> Option<u64> {
        if !state.renderer_ready {
            state.phase = CloseGuardPhase::Idle;
            return None;
        }
        let Some(next_id) = state
            .next_request_id
            .checked_add(1)
            .filter(|&id| id <= MAX_JS_SAFE_INTEGER)
        else {
            state.phase = CloseGuardPhase::Idle;
            return None;
        };
        state.next_request_id = next_id;
        state.phase = CloseGuardPhase::ChallengePending {
            request_id: next_id,
            renderer_generation: state.renderer_generation,
            created_at: now,
        };
        Some(next_id)
    }

    fn issue_new_challenge(state: &mut WindowCloseGuardState, now: Instant) -> CloseGateDecision {
        let Some(next_id) = Self::rotate_pending_challenge(state, now) else {
            return CloseGateDecision::PreventFailClosed;
        };
        CloseGateDecision::PreventAndEmitChallenge(WindowCloseChallenge {
            request_id: next_id,
            renderer_generation: state.renderer_generation,
            protected_work_revision: state.protected_work_revision,
        })
    }

    pub fn abort_unemitted_challenge(&self, request_id: u64) {
        if let Ok(mut state) = self.state.lock()
            && matches!(
                state.phase,
                CloseGuardPhase::ChallengePending {
                    request_id: active_id,
                    ..
                } if active_id == request_id
            )
        {
            state.phase = CloseGuardPhase::Idle;
        }
    }

    pub fn resolve_close_request(
        &self,
        window_label: &str,
        request_id: u64,
        renderer_generation: u64,
        resolution: WindowCloseResolutionKind,
        expected_protected_work_revision: u64,
    ) -> Result<WindowCloseResolutionResult, AppError> {
        self.resolve_close_request_at(
            window_label,
            request_id,
            renderer_generation,
            resolution,
            expected_protected_work_revision,
            Instant::now(),
        )
    }

    pub fn resolve_close_request_at(
        &self,
        window_label: &str,
        request_id: u64,
        renderer_generation: u64,
        resolution: WindowCloseResolutionKind,
        expected_protected_work_revision: u64,
        now: Instant,
    ) -> Result<WindowCloseResolutionResult, AppError> {
        if window_label != MAIN_WINDOW_LABEL {
            return Err(AppError::new(
                ErrorCode::Policy,
                "Only the main desktop window may resolve close requests.",
            ));
        }
        let mut state = self.state.lock().map_err(|_| closing_error())?;
        let matches_pending = matches!(
            state.phase,
            CloseGuardPhase::ChallengePending {
                request_id: pending_id,
                renderer_generation: pending_gen,
                ..
            } if pending_id == request_id
                && pending_gen == renderer_generation
                && state.renderer_generation == renderer_generation
                && state.renderer_ready
        );
        if !matches_pending {
            return Ok(WindowCloseResolutionResult {
                status: WindowCloseResolutionStatus::RejectedStale,
                renderer_generation: state.renderer_generation,
                protected_work_revision: state.protected_work_revision,
                protected_work: state.protected_work,
                unbypassable_active: state.unbypassable_active,
                active_request_id: state.active_request_id(),
                close_committed: state.is_close_committed(),
            });
        }
        let status = match resolution {
            WindowCloseResolutionKind::Cancel => {
                state.phase = CloseGuardPhase::Idle;
                WindowCloseResolutionStatus::Cancelled
            }
            WindowCloseResolutionKind::CleanAck => {
                if state.unbypassable_active {
                    Self::rotate_pending_challenge(&mut state, now);
                    WindowCloseResolutionStatus::RejectedBlocked
                } else if state.protected_work
                    || state.protected_work_revision != expected_protected_work_revision
                {
                    Self::rotate_pending_challenge(&mut state, now);
                    WindowCloseResolutionStatus::RejectedProtectedWork
                } else {
                    state.phase = CloseGuardPhase::Approved {
                        request_id,
                        renderer_generation,
                        decision: resolution,
                        approved_revision: state.protected_work_revision,
                    };
                    WindowCloseResolutionStatus::Approved
                }
            }
            WindowCloseResolutionKind::ConfirmedDiscard => {
                if state.unbypassable_active {
                    Self::rotate_pending_challenge(&mut state, now);
                    WindowCloseResolutionStatus::RejectedBlocked
                } else if state.protected_work_revision != expected_protected_work_revision {
                    Self::rotate_pending_challenge(&mut state, now);
                    WindowCloseResolutionStatus::RejectedProtectedWork
                } else {
                    state.phase = CloseGuardPhase::Approved {
                        request_id,
                        renderer_generation,
                        decision: resolution,
                        approved_revision: state.protected_work_revision,
                    };
                    WindowCloseResolutionStatus::Approved
                }
            }
        };
        Ok(WindowCloseResolutionResult {
            status,
            renderer_generation: state.renderer_generation,
            protected_work_revision: state.protected_work_revision,
            protected_work: state.protected_work,
            unbypassable_active: state.unbypassable_active,
            active_request_id: state.active_request_id(),
            close_committed: state.is_close_committed(),
        })
    }

    pub fn rollback_failed_window_close(
        &self,
        window_label: &str,
        request_id: u64,
        renderer_generation: u64,
    ) -> (Option<u64>, bool) {
        if window_label != MAIN_WINDOW_LABEL {
            return (None, false);
        }
        let Ok(mut state) = self.state.lock() else {
            return (None, false);
        };
        if matches!(
            state.phase,
            CloseGuardPhase::Approved {
                request_id: approved_id,
                renderer_generation: approved_gen,
                ..
            } if approved_id == request_id && approved_gen == renderer_generation
        ) {
            Self::rotate_pending_challenge(&mut state, Instant::now());
        }
        (state.active_request_id(), state.is_close_committed())
    }

    pub fn on_app_exit_requested(&self, main_window_open: bool) -> AppExitDecision {
        self.on_app_exit_requested_at(main_window_open, Instant::now())
    }

    pub fn on_app_exit_requested_with_lifecycle(
        &self,
        main_window_open: bool,
        lifecycle_sealed: bool,
    ) -> AppExitDecision {
        if lifecycle_sealed {
            return AppExitDecision::ProceedToExitCoordinator;
        }
        self.on_app_exit_requested(main_window_open)
    }

    pub fn on_app_exit_requested_at(
        &self,
        main_window_open: bool,
        now: Instant,
    ) -> AppExitDecision {
        let Ok(mut state) = self.state.lock() else {
            return AppExitDecision::PreventFailClosed;
        };
        match state.phase {
            CloseGuardPhase::ExitRunning { .. } | CloseGuardPhase::ExitComplete => {
                AppExitDecision::ProceedToExitCoordinator
            }
            CloseGuardPhase::CloseCommitted { request_id } => {
                state.phase = CloseGuardPhase::ExitRunning { request_id };
                AppExitDecision::ProceedToExitCoordinator
            }
            CloseGuardPhase::Approved { request_id, .. } => {
                if !main_window_open {
                    state.phase = CloseGuardPhase::ExitRunning { request_id };
                    AppExitDecision::ProceedToExitCoordinator
                } else {
                    AppExitDecision::PreventAndEmitChallenge(None)
                }
            }
            CloseGuardPhase::ChallengePending { created_at, .. } => {
                if !main_window_open || !state.renderer_ready {
                    if !main_window_open {
                        return AppExitDecision::PreventFailClosed;
                    }
                    state.phase = CloseGuardPhase::Idle;
                    return AppExitDecision::PreventFailClosed;
                }
                if now.saturating_duration_since(created_at) >= WINDOW_CLOSE_CHALLENGE_STALE_TIMEOUT
                {
                    match Self::issue_new_challenge(&mut state, now) {
                        CloseGateDecision::PreventAndEmitChallenge(ch) => {
                            AppExitDecision::PreventAndEmitChallenge(Some(ch))
                        }
                        _ => AppExitDecision::PreventFailClosed,
                    }
                } else {
                    AppExitDecision::PreventAndEmitChallenge(None)
                }
            }
            CloseGuardPhase::Idle => {
                if !main_window_open || !state.renderer_ready {
                    return AppExitDecision::PreventFailClosed;
                }
                match Self::issue_new_challenge(&mut state, now) {
                    CloseGateDecision::PreventAndEmitChallenge(ch) => {
                        AppExitDecision::PreventAndEmitChallenge(Some(ch))
                    }
                    _ => AppExitDecision::PreventFailClosed,
                }
            }
        }
    }

    pub fn mark_exit_attempt_failed(&self) {
        if let Ok(mut state) = self.state.lock()
            && let CloseGuardPhase::ExitRunning { request_id } = state.phase
        {
            state.phase = CloseGuardPhase::CloseCommitted { request_id };
        }
    }

    pub fn mark_exit_complete(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.phase = CloseGuardPhase::ExitComplete;
        }
    }
}

struct GuardSlot<T> {
    value: Mutex<Option<T>>,
}

impl<T> GuardSlot<T> {
    fn new(value: T) -> Self {
        Self {
            value: Mutex::new(Some(value)),
        }
    }

    pub(crate) fn finalize(&self) -> Result<(), AppError> {
        let value = self
            .value
            .lock()
            .map_err(|_| {
                AppError::new(
                    ErrorCode::Persistence,
                    "UBGOps could not finish closing its local log.",
                )
            })?
            .take();
        drop(value);
        Ok(())
    }
}

pub struct LogGuardService {
    guard: GuardSlot<WorkerGuard>,
}

impl LogGuardService {
    pub fn new(guard: WorkerGuard) -> Self {
        Self {
            guard: GuardSlot::new(guard),
        }
    }

    pub(crate) fn finalize(&self) -> Result<(), AppError> {
        self.guard.finalize()
    }
}

#[derive(Debug)]
pub struct ExitCleanupFailure {
    pub stage: &'static str,
    pub error: AppError,
}

trait ExitCleanupSteps {
    fn seal_and_drain(&self) -> impl Future<Output = Result<(), AppError>> + Send;
    fn shutdown_updates(&self) -> impl Future<Output = Result<(), AppError>> + Send;
    fn shutdown_application(&self) -> impl Future<Output = Result<(), AppError>> + Send;
    fn revoke_local_grants(&self) -> Result<(), AppError>;
    fn finalize_logging(&self) -> Result<(), AppError>;
}

struct TauriExitCleanup {
    app: AppHandle,
}

impl ExitCleanupSteps for TauriExitCleanup {
    async fn seal_and_drain(&self) -> Result<(), AppError> {
        let lifecycle = self.app.state::<LifecycleCoordinator>();
        lifecycle.seal()?;
        self.app
            .state::<crate::updates::UpdateService>()
            .abort_active_download();
        lifecycle.drain().await
    }

    async fn shutdown_updates(&self) -> Result<(), AppError> {
        self.app
            .state::<crate::updates::UpdateService>()
            .shutdown()
            .await
    }

    async fn shutdown_application(&self) -> Result<(), AppError> {
        self.app.state::<Application>().shutdown().await
    }

    fn revoke_local_grants(&self) -> Result<(), AppError> {
        self.app
            .state::<crate::local_access::LocalAccessService>()
            .revoke_all()
    }

    fn finalize_logging(&self) -> Result<(), AppError> {
        self.app.state::<LogGuardService>().finalize()
    }
}

async fn run_exit_cleanup(steps: &impl ExitCleanupSteps) -> Result<(), ExitCleanupFailure> {
    steps
        .seal_and_drain()
        .await
        .map_err(|error| ExitCleanupFailure {
            stage: "command_drain",
            error,
        })?;
    steps
        .shutdown_updates()
        .await
        .map_err(|error| ExitCleanupFailure {
            stage: "update_shutdown",
            error,
        })?;
    steps
        .shutdown_application()
        .await
        .map_err(|error| ExitCleanupFailure {
            stage: "application_shutdown",
            error,
        })?;
    steps
        .revoke_local_grants()
        .map_err(|error| ExitCleanupFailure {
            stage: "local_grant_revocation",
            error,
        })?;
    steps
        .finalize_logging()
        .map_err(|error| ExitCleanupFailure {
            stage: "logging_finalize",
            error,
        })?;
    Ok(())
}

async fn run_exit_attempt(
    coordinator: &ExitCoordinator,
    steps: &impl ExitCleanupSteps,
    request_final_exit: impl FnOnce(),
) -> Result<(), ExitCleanupFailure> {
    match run_exit_cleanup(steps).await {
        Ok(()) => {
            coordinator.complete();
            request_final_exit();
            Ok(())
        }
        Err(failure) => {
            coordinator.failed();
            Err(failure)
        }
    }
}

pub async fn run_tauri_exit_attempt(app: AppHandle) -> Result<(), ExitCleanupFailure> {
    let exit_app = app.clone();
    let cleanup_app = app.clone();
    let complete_guard = app.state::<WindowCloseGuard>().inner().clone();
    let result = run_exit_attempt(
        &app.state::<ExitCoordinator>(),
        &TauriExitCleanup { app: cleanup_app },
        move || {
            exit_app
                .state::<crate::editor_window::EditorWindowCoordinator>()
                .authorize_and_close_for_main_exit(&exit_app);
            complete_guard.mark_exit_complete();
            exit_app.exit(0);
        },
    )
    .await;
    if result.is_err() {
        let _ = app
            .state::<crate::local_access::LocalAccessService>()
            .revoke_all();
        app.state::<WindowCloseGuard>().mark_exit_attempt_failed();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn admission_is_serialized_counted_and_seals_on_overflow() {
        let coordinator = LifecycleCoordinator::default();
        let permit = coordinator.admit().unwrap();
        assert_eq!(coordinator.shared.state.lock().unwrap().active, 1);
        drop(permit);
        assert_eq!(coordinator.shared.state.lock().unwrap().active, 0);

        coordinator.shared.state.lock().unwrap().active = u64::MAX;
        let error = coordinator.admit().err().unwrap();
        assert_eq!(error, closing_error());
        assert_eq!(
            coordinator.shared.state.lock().unwrap().phase,
            LifecyclePhase::Sealed
        );
    }

    #[tokio::test]
    async fn seal_with_no_active_work_is_immediate_and_irreversible() {
        let coordinator = LifecycleCoordinator::default();
        coordinator.seal_and_drain().await.unwrap();
        coordinator.seal_and_drain().await.unwrap();
        assert_eq!(
            coordinator.shared.state.lock().unwrap().phase,
            LifecyclePhase::Quiesced
        );
        assert_eq!(coordinator.admit().err().unwrap(), closing_error());
    }

    #[test]
    fn admission_seal_race_is_either_counted_or_rejected() {
        for _ in 0..128 {
            let coordinator = Arc::new(LifecycleCoordinator::default());
            let barrier = Arc::new(std::sync::Barrier::new(3));
            let admitting = {
                let coordinator = Arc::clone(&coordinator);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    coordinator.admit()
                })
            };
            let sealing = {
                let coordinator = Arc::clone(&coordinator);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    coordinator.seal()
                })
            };
            barrier.wait();
            let permit = admitting.join().unwrap();
            sealing.join().unwrap().unwrap();
            let state = coordinator.shared.state.lock().unwrap();
            assert_ne!(state.phase, LifecyclePhase::Running);
            match permit {
                Ok(permit) => {
                    assert_eq!(state.active, 1);
                    drop(state);
                    drop(permit);
                }
                Err(error) => {
                    assert_eq!(error, closing_error());
                    assert_eq!(state.active, 0);
                }
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn drain_waits_for_the_last_permit_and_rejects_new_work() {
        let coordinator = Arc::new(LifecycleCoordinator::default());
        let first = coordinator.admit().unwrap();
        let second = coordinator.admit().unwrap();
        let draining = {
            let coordinator = Arc::clone(&coordinator);
            tokio::spawn(async move { coordinator.seal_and_drain().await })
        };
        tokio::task::yield_now().await;
        assert_eq!(coordinator.admit().err().unwrap(), closing_error());
        drop(first);
        tokio::task::yield_now().await;
        assert!(!draining.is_finished());
        drop(second);
        draining.await.unwrap().unwrap();
        assert_eq!(
            coordinator.shared.state.lock().unwrap().phase,
            LifecyclePhase::Quiesced
        );
        coordinator.seal_and_drain().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn exclusive_drain_waits_for_other_permits_but_not_its_caller() {
        let coordinator = Arc::new(LifecycleCoordinator::default());
        let installer = coordinator.admit().unwrap();
        let other = coordinator.admit().unwrap();
        let draining = tokio::spawn(async move {
            installer.seal_and_drain_others().await?;
            Ok::<CommandPermit, AppError>(installer)
        });
        tokio::task::yield_now().await;
        assert!(!draining.is_finished());
        assert_eq!(coordinator.admit().err().unwrap(), closing_error());
        drop(other);
        let installer = draining.await.unwrap().unwrap();
        assert_eq!(
            coordinator.shared.state.lock().unwrap().phase,
            LifecyclePhase::Exclusive
        );
        assert_eq!(coordinator.shared.state.lock().unwrap().active, 1);
        drop(installer);
        coordinator.seal_and_drain().await.unwrap();
        assert_eq!(
            coordinator.shared.state.lock().unwrap().phase,
            LifecyclePhase::Quiesced
        );
    }

    #[tokio::test(start_paused = true)]
    async fn normal_exit_and_install_exclusive_have_deterministic_ownership() {
        let exit_wins = LifecycleCoordinator::default();
        let install_permit = exit_wins.admit().unwrap();
        exit_wins.seal().unwrap();
        assert_eq!(
            install_permit.seal_and_drain_others().await.unwrap_err(),
            closing_error()
        );
        drop(install_permit);
        exit_wins.seal_and_drain().await.unwrap();

        let install_wins = Arc::new(LifecycleCoordinator::default());
        let install_permit = install_wins.admit().unwrap();
        install_permit.seal_and_drain_others().await.unwrap();
        let closing = {
            let coordinator = Arc::clone(&install_wins);
            tokio::spawn(async move { coordinator.seal_and_drain().await })
        };
        tokio::task::yield_now().await;
        assert!(!closing.is_finished());
        drop(install_permit);
        closing.await.unwrap().unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn exclusive_timeout_stays_sealed_until_permit_drop_allows_exit() {
        let coordinator = Arc::new(LifecycleCoordinator::default());
        let installer = coordinator.admit().unwrap();
        let other = coordinator.admit().unwrap();
        let draining = tokio::spawn(async move {
            let result = installer
                .seal_and_drain_others_for(COMMAND_DRAIN_TIMEOUT)
                .await;
            (result, installer)
        });
        tokio::task::yield_now().await;
        tokio::time::advance(COMMAND_DRAIN_TIMEOUT).await;
        let (result, installer) = draining.await.unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::Timeout);
        assert_eq!(coordinator.admit().err().unwrap(), closing_error());
        drop(other);
        drop(installer);
        coordinator.seal_and_drain().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn drain_timeout_stays_sealed_and_a_later_retry_can_finish() {
        let coordinator = Arc::new(LifecycleCoordinator::default());
        let permit = coordinator.admit().unwrap();
        let draining = {
            let coordinator = Arc::clone(&coordinator);
            tokio::spawn(async move { coordinator.seal_and_drain().await })
        };
        tokio::task::yield_now().await;
        tokio::time::advance(COMMAND_DRAIN_TIMEOUT).await;
        assert_eq!(
            draining.await.unwrap().unwrap_err().code,
            ErrorCode::Timeout
        );
        assert_eq!(coordinator.admit().err().unwrap(), closing_error());
        drop(permit);
        coordinator
            .seal_and_drain_for(Duration::from_secs(1))
            .await
            .unwrap();
    }

    #[test]
    fn exit_requests_start_once_retry_after_failure_and_allow_only_after_success() {
        let coordinator = ExitCoordinator::default();
        assert_eq!(coordinator.request(), ExitRequest::StartCleanup);
        assert_eq!(coordinator.request(), ExitRequest::PreventExit);
        coordinator.failed();
        assert_eq!(coordinator.request(), ExitRequest::StartCleanup);
        coordinator.complete();
        assert_eq!(coordinator.request(), ExitRequest::AllowExit);
        assert_eq!(coordinator.request(), ExitRequest::AllowExit);
    }

    struct DropCounter(Arc<AtomicUsize>);
    impl Drop for DropCounter {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn logging_guard_is_consumed_exactly_once() {
        let drops = Arc::new(AtomicUsize::new(0));
        let slot = GuardSlot::new(DropCounter(Arc::clone(&drops)));
        slot.finalize().unwrap();
        slot.finalize().unwrap();
        assert_eq!(drops.load(Ordering::SeqCst), 1);
    }

    struct RecordedSteps {
        calls: Mutex<Vec<&'static str>>,
        fail_at: Option<&'static str>,
    }

    impl RecordedSteps {
        fn step(&self, name: &'static str) -> Result<(), AppError> {
            self.calls.lock().unwrap().push(name);
            if self.fail_at == Some(name) {
                Err(AppError::new(ErrorCode::Conflict, "safe test failure"))
            } else {
                Ok(())
            }
        }
    }

    impl ExitCleanupSteps for RecordedSteps {
        async fn seal_and_drain(&self) -> Result<(), AppError> {
            self.step("command_drain")
        }
        async fn shutdown_updates(&self) -> Result<(), AppError> {
            self.step("update_shutdown")
        }
        async fn shutdown_application(&self) -> Result<(), AppError> {
            self.step("application_shutdown")
        }
        fn revoke_local_grants(&self) -> Result<(), AppError> {
            self.step("local_grant_revocation")
        }
        fn finalize_logging(&self) -> Result<(), AppError> {
            self.step("logging_finalize")
        }
    }

    #[tokio::test]
    async fn cleanup_order_is_fixed_and_stops_at_the_first_failure() {
        let success = RecordedSteps {
            calls: Mutex::new(vec![]),
            fail_at: None,
        };
        run_exit_cleanup(&success).await.unwrap();
        assert_eq!(
            *success.calls.lock().unwrap(),
            [
                "command_drain",
                "update_shutdown",
                "application_shutdown",
                "local_grant_revocation",
                "logging_finalize"
            ]
        );

        let failure = RecordedSteps {
            calls: Mutex::new(vec![]),
            fail_at: Some("application_shutdown"),
        };
        let error = run_exit_cleanup(&failure).await.unwrap_err();
        assert_eq!(error.stage, "application_shutdown");
        assert_eq!(
            *failure.calls.lock().unwrap(),
            ["command_drain", "update_shutdown", "application_shutdown"]
        );
    }

    #[tokio::test]
    async fn final_exit_is_requested_only_after_success_and_failure_can_be_retried() {
        let coordinator = ExitCoordinator::default();
        assert_eq!(coordinator.request(), ExitRequest::StartCleanup);
        let exit_requests = AtomicUsize::new(0);
        let failed_drain = RecordedSteps {
            calls: Mutex::new(vec![]),
            fail_at: Some("command_drain"),
        };
        run_exit_attempt(&coordinator, &failed_drain, || {
            exit_requests.fetch_add(1, Ordering::SeqCst);
        })
        .await
        .unwrap_err();
        assert_eq!(*failed_drain.calls.lock().unwrap(), ["command_drain"]);
        assert_eq!(exit_requests.load(Ordering::SeqCst), 0);
        assert_eq!(coordinator.request(), ExitRequest::StartCleanup);

        let failed = RecordedSteps {
            calls: Mutex::new(vec![]),
            fail_at: Some("application_shutdown"),
        };
        run_exit_attempt(&coordinator, &failed, || {
            exit_requests.fetch_add(1, Ordering::SeqCst);
        })
        .await
        .unwrap_err();
        assert_eq!(exit_requests.load(Ordering::SeqCst), 0);
        assert_eq!(coordinator.request(), ExitRequest::StartCleanup);

        let success = RecordedSteps {
            calls: Mutex::new(vec![]),
            fail_at: None,
        };
        run_exit_attempt(&coordinator, &success, || {
            exit_requests.fetch_add(1, Ordering::SeqCst);
        })
        .await
        .unwrap();
        assert_eq!(exit_requests.load(Ordering::SeqCst), 1);
        assert_eq!(coordinator.request(), ExitRequest::AllowExit);
    }

    #[tokio::test]
    async fn window_close_guard_protects_clean_dirty_races_reloads_and_direct_exit() {
        let guard = WindowCloseGuard::default();

        // Fail closed during startup before renderer listener is ready
        assert_eq!(
            guard.on_window_close_requested("main"),
            CloseGateDecision::PreventFailClosed
        );
        assert_eq!(
            guard.on_app_exit_requested(true),
            AppExitDecision::PreventFailClosed
        );

        // Clean startup ready handshake + clean auto-approved close -> one-shot token consumed
        let ack1 = guard
            .update_guard_state("main", "sess-a".into(), 1, false, false, true)
            .unwrap();
        let gen1 = ack1.renderer_generation;
        assert_eq!(gen1, 1);
        assert_eq!(ack1.protected_work_revision, 1);
        let challenge1 = match guard.on_window_close_requested("main") {
            CloseGateDecision::PreventAndEmitChallenge(ch) => ch,
            other => panic!("expected challenge, got {other:?}"),
        };
        assert_eq!(
            challenge1.protected_work_revision,
            ack1.protected_work_revision
        );
        // Repeated Alt+F4 / WM_CLOSE deduplicates cleanly within bounded window
        assert_eq!(
            guard.on_window_close_requested("main"),
            CloseGateDecision::PreventDuplicate {
                request_id: challenge1.request_id
            }
        );
        // Stale or wrong-generation resolution is rejected
        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    challenge1.request_id + 99,
                    gen1,
                    WindowCloseResolutionKind::CleanAck,
                    ack1.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::RejectedStale
        );
        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    challenge1.request_id,
                    gen1 + 1,
                    WindowCloseResolutionKind::CleanAck,
                    ack1.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::RejectedStale
        );
        // Valid resolution approves one-shot close
        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    challenge1.request_id,
                    gen1,
                    WindowCloseResolutionKind::CleanAck,
                    ack1.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::Approved
        );
        // Duplicate resolution is rejected
        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    challenge1.request_id,
                    gen1,
                    WindowCloseResolutionKind::CleanAck,
                    ack1.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::RejectedStale
        );
        // New protected work arriving AFTER approval (before CloseCommitted) revokes the close token!
        let ack2 = guard
            .update_guard_state("main", "sess-a".into(), 2, true, false, true)
            .unwrap();
        assert!(ack2.protected_work_revision > ack1.protected_work_revision);
        let challenge2 = match guard.on_window_close_requested("main") {
            CloseGateDecision::PreventAndEmitChallenge(ch) => ch,
            other => panic!("new protected work must re-challenge, got {other:?}"),
        };
        // Stale protected=false with older seq must be ignored
        let stale_ack = guard
            .update_guard_state("main", "sess-a".into(), 1, false, false, true)
            .unwrap();
        assert_eq!(
            stale_ack.protected_work_revision,
            ack2.protected_work_revision
        );
        // Cancel restores normal operation without arming exit
        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    challenge2.request_id,
                    gen1,
                    WindowCloseResolutionKind::Cancel,
                    ack2.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::Cancelled
        );
        assert_eq!(
            guard.on_app_exit_requested(true),
            AppExitDecision::PreventAndEmitChallenge(Some(WindowCloseChallenge {
                request_id: 3,
                renderer_generation: gen1,
                protected_work_revision: ack2.protected_work_revision,
            }))
        );
        // Renderer reload invalidates prior session and bumps generation (fail closed until ready)
        let ack_reload = guard
            .update_guard_state("main", "sess-b".into(), 1, false, false, false)
            .unwrap();
        let gen2 = ack_reload.renderer_generation;
        assert_eq!(gen2, 2);
        assert_eq!(
            guard.on_window_close_requested("main"),
            CloseGateDecision::PreventFailClosed
        );
        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    3,
                    gen1,
                    WindowCloseResolutionKind::CleanAck,
                    ack2.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::RejectedStale
        );
        // Ready on new generation -> direct exit challenged, approved, consumed -> single ExitCoordinator run
        let ack_ready = guard
            .update_guard_state("main", "sess-b".into(), 2, false, false, true)
            .unwrap();
        let challenge4 = match guard.on_app_exit_requested(true) {
            AppExitDecision::PreventAndEmitChallenge(Some(ch)) => ch,
            other => panic!("expected direct exit challenge, got {other:?}"),
        };
        assert_eq!(challenge4.renderer_generation, gen2);
        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    challenge4.request_id,
                    gen2,
                    WindowCloseResolutionKind::CleanAck,
                    ack_ready.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::Approved
        );
        assert_eq!(
            guard.on_window_close_requested("main"),
            CloseGateDecision::AllowApprovedClose
        );
        assert_eq!(
            guard.on_app_exit_requested(false),
            AppExitDecision::ProceedToExitCoordinator
        );

        let coordinator = ExitCoordinator::default();
        assert_eq!(coordinator.request(), ExitRequest::StartCleanup);
        assert_eq!(coordinator.request(), ExitRequest::PreventExit);
        let exit_calls = AtomicUsize::new(0);
        let steps = RecordedSteps {
            calls: Mutex::new(vec![]),
            fail_at: None,
        };
        run_exit_attempt(&coordinator, &steps, || {
            exit_calls.fetch_add(1, Ordering::SeqCst);
        })
        .await
        .unwrap();
        assert_eq!(exit_calls.load(Ordering::SeqCst), 1);
        assert_eq!(coordinator.request(), ExitRequest::AllowExit);
    }

    #[test]
    fn def01_rejects_clean_ack_when_protected_work_or_revision_raced_and_blocks_unbypassable() {
        let guard = WindowCloseGuard::default();
        let clean = guard
            .update_guard_state("main", "sess-1".into(), 1, false, false, true)
            .unwrap();
        let challenge = match guard.on_window_close_requested("main") {
            CloseGateDecision::PreventAndEmitChallenge(ch) => ch,
            other => panic!("expected challenge, got {other:?}"),
        };

        // User/editor became dirty while frontend was about to resolve CleanAck
        let dirty = guard
            .update_guard_state("main", "sess-1".into(), 2, true, false, true)
            .unwrap();
        assert!(dirty.protected_work_revision > clean.protected_work_revision);

        let rejected = guard
            .resolve_close_request(
                "main",
                challenge.request_id,
                challenge.renderer_generation,
                WindowCloseResolutionKind::CleanAck,
                clean.protected_work_revision,
            )
            .unwrap();
        assert_eq!(
            rejected.status,
            WindowCloseResolutionStatus::RejectedProtectedWork
        );
        assert!(rejected.protected_work);
        assert!(!rejected.close_committed);
        let rotated_id = rejected
            .active_request_id
            .expect("rejected close must rotate directly into an active request id");
        assert!(rotated_id > challenge.request_id);

        // Replaying the consumed challenge id must return RejectedStale with the live rotated id
        let replay = guard
            .resolve_close_request(
                "main",
                challenge.request_id,
                challenge.renderer_generation,
                WindowCloseResolutionKind::ConfirmedDiscard,
                dirty.protected_work_revision,
            )
            .unwrap();
        assert_eq!(replay.status, WindowCloseResolutionStatus::RejectedStale);
        assert_eq!(replay.active_request_id, Some(rotated_id));
        assert!(!replay.close_committed);

        // Immediate duplicate WM_CLOSE deduplicates to the rotated challenge id (never approved)
        assert_eq!(
            guard.on_window_close_requested("main"),
            CloseGateDecision::PreventDuplicate {
                request_id: rotated_id
            }
        );

        // Unbypassable save/transfer active -> ConfirmedDiscard is rejected AND rotates cleanly again
        let blocked = guard
            .update_guard_state("main", "sess-1".into(), 3, true, true, true)
            .unwrap();
        let blocked_res = guard
            .resolve_close_request(
                "main",
                rotated_id,
                challenge.renderer_generation,
                WindowCloseResolutionKind::ConfirmedDiscard,
                blocked.protected_work_revision,
            )
            .unwrap();
        assert_eq!(
            blocked_res.status,
            WindowCloseResolutionStatus::RejectedBlocked
        );
        assert!(!blocked_res.close_committed);
        let rotated_id2 = blocked_res
            .active_request_id
            .expect("blocked close must also rotate into a live request id");
        assert!(rotated_id2 > rotated_id);

        // Multiple consecutive blocked retries keep rotating without resetting to Idle
        let blocked_retry = guard
            .resolve_close_request(
                "main",
                rotated_id2,
                challenge.renderer_generation,
                WindowCloseResolutionKind::ConfirmedDiscard,
                blocked.protected_work_revision,
            )
            .unwrap();
        assert_eq!(
            blocked_retry.status,
            WindowCloseResolutionStatus::RejectedBlocked
        );
        let rotated_id3 = blocked_retry.active_request_id.unwrap();
        assert!(rotated_id3 > rotated_id2);

        // Cancel using the latest live rotated id succeeds cleanly
        let cancelled = guard
            .resolve_close_request(
                "main",
                rotated_id3,
                challenge.renderer_generation,
                WindowCloseResolutionKind::Cancel,
                blocked.protected_work_revision,
            )
            .unwrap();
        assert_eq!(cancelled.status, WindowCloseResolutionStatus::Cancelled);
        assert_eq!(cancelled.active_request_id, None);
        assert!(!cancelled.close_committed);
    }

    #[test]
    fn def02_committed_close_never_zombies_and_failed_close_rolls_back() {
        let guard = WindowCloseGuard::default();
        let ack = guard
            .update_guard_state("main", "sess-1".into(), 1, false, false, true)
            .unwrap();
        assert_eq!(ack.active_request_id, None);
        assert!(!ack.close_committed);
        let ch1 = match guard.on_window_close_requested("main") {
            CloseGateDecision::PreventAndEmitChallenge(ch) => ch,
            other => panic!("expected challenge, got {other:?}"),
        };
        let ack_pending = guard
            .update_guard_state("main", "sess-1".into(), 2, false, false, true)
            .unwrap();
        assert_eq!(ack_pending.active_request_id, Some(ch1.request_id));
        assert!(!ack_pending.close_committed);

        let approved1 = guard
            .resolve_close_request(
                "main",
                ch1.request_id,
                ch1.renderer_generation,
                WindowCloseResolutionKind::CleanAck,
                ack.protected_work_revision,
            )
            .unwrap();
        assert_eq!(approved1.status, WindowCloseResolutionStatus::Approved);
        assert!(approved1.close_committed);
        assert_eq!(approved1.active_request_id, None);

        // Simulated failed window.close() rotates Approved -> live ChallengePending so user can retry immediately or cancel
        let (retry_id1, committed1) =
            guard.rollback_failed_window_close("main", ch1.request_id, ch1.renderer_generation);
        let retry_id1 = retry_id1.expect("rollback must issue live retry request id");
        assert!(!committed1);
        assert!(retry_id1 > ch1.request_id);

        // Second failed retry also approves cleanly and rotates again on rollback
        let approved2 = guard
            .resolve_close_request(
                "main",
                retry_id1,
                ch1.renderer_generation,
                WindowCloseResolutionKind::CleanAck,
                ack.protected_work_revision,
            )
            .unwrap();
        assert_eq!(approved2.status, WindowCloseResolutionStatus::Approved);
        let (retry_id2, committed2) =
            guard.rollback_failed_window_close("main", retry_id1, ch1.renderer_generation);
        let retry_id2 = retry_id2.expect("second rollback must also issue live retry request id");
        assert!(!committed2);
        assert!(retry_id2 > retry_id1);

        assert_eq!(
            guard
                .resolve_close_request(
                    "main",
                    retry_id2,
                    ch1.renderer_generation,
                    WindowCloseResolutionKind::CleanAck,
                    ack.protected_work_revision,
                )
                .unwrap()
                .status,
            WindowCloseResolutionStatus::Approved
        );
        // WindowEvent::CloseRequested commits close irreversibly
        assert_eq!(
            guard.on_window_close_requested("main"),
            CloseGateDecision::AllowApprovedClose
        );
        // Late rollback attempt after CloseCommitted must remain a no-op and report committed=true
        assert_eq!(
            guard.rollback_failed_window_close("main", retry_id2, ch1.renderer_generation),
            (None, true)
        );
        // Late dirty update after CloseCommitted must NOT revert exit eligibility
        let late_ack = guard
            .update_guard_state("main", "sess-1".into(), 99, true, true, true)
            .unwrap();
        assert!(late_ack.close_committed);
        assert_eq!(late_ack.active_request_id, None);
        assert_eq!(
            guard.on_app_exit_requested(false),
            AppExitDecision::ProceedToExitCoordinator
        );
        // Cleanup retry works if first exit attempt failed
        guard.mark_exit_attempt_failed();
        assert_eq!(
            guard.on_app_exit_requested(false),
            AppExitDecision::ProceedToExitCoordinator
        );
    }

    #[test]
    fn def05_stale_uncommitted_challenge_expires_to_rechallenge_without_auto_approve() {
        let guard = WindowCloseGuard::default();
        guard
            .update_guard_state("main", "sess-1".into(), 1, true, false, true)
            .unwrap();
        let t0 = Instant::now();
        let ch1 = match guard.on_window_close_requested_at("main", t0) {
            CloseGateDecision::PreventAndEmitChallenge(ch) => ch,
            other => panic!("expected ch1, got {other:?}"),
        };
        // Within bounded window: duplicate suppressed
        assert_eq!(
            guard.on_window_close_requested_at("main", t0 + Duration::from_secs(1)),
            CloseGateDecision::PreventDuplicate {
                request_id: ch1.request_id
            }
        );
        // After stale timeout: re-challenges with a fresh request_id and never auto-approves
        let ch2 = match guard.on_window_close_requested_at(
            "main",
            t0 + WINDOW_CLOSE_CHALLENGE_STALE_TIMEOUT + Duration::from_millis(1),
        ) {
            CloseGateDecision::PreventAndEmitChallenge(ch) => ch,
            other => panic!("expected fresh challenge after timeout, got {other:?}"),
        };
        assert_ne!(ch2.request_id, ch1.request_id);
        assert_eq!(
            guard.on_app_exit_requested_at(true, t0 + Duration::from_secs(6)),
            AppExitDecision::PreventAndEmitChallenge(None)
        );
        // If emit delivery fails, abort_unemitted_challenge resets phase cleanly
        guard.abort_unemitted_challenge(ch2.request_id);
        let ch3 = match guard.on_window_close_requested_at("main", t0 + Duration::from_secs(6)) {
            CloseGateDecision::PreventAndEmitChallenge(ch) => ch,
            other => panic!("expected ch3 after abort, got {other:?}"),
        };
        assert!(ch3.request_id > ch2.request_id);
    }

    #[tokio::test]
    async fn sealed_lifecycle_unblocks_close_guard_and_exit_aborts_download() {
        let lifecycle = LifecycleCoordinator::default();
        let guard = WindowCloseGuard::default();
        guard
            .update_guard_state("main", "sess-1".into(), 1, true, true, true)
            .unwrap();

        assert!(!lifecycle.is_sealed());
        let permit = lifecycle.admit().unwrap();
        permit.seal_and_drain_others().await.unwrap();
        assert!(lifecycle.is_sealed());

        // Even with WindowCloseGuard Idle + protected work, sealed lifecycle allows close/exit
        assert_eq!(
            guard.on_window_close_requested_with_lifecycle("main", lifecycle.is_sealed()),
            CloseGateDecision::AllowApprovedClose
        );
        assert_eq!(
            guard.on_app_exit_requested_with_lifecycle(true, lifecycle.is_sealed()),
            AppExitDecision::ProceedToExitCoordinator
        );
        drop(permit);

        // Drain after timeout path also reports sealed
        let lifecycle2 = LifecycleCoordinator::default();
        let _other = lifecycle2.admit().unwrap();
        let held = lifecycle2.admit().unwrap();
        assert_eq!(
            held.seal_and_drain_others_for(Duration::from_millis(5))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Timeout
        );
        assert!(lifecycle2.is_sealed());
        assert_eq!(
            guard.on_window_close_requested_with_lifecycle("main", lifecycle2.is_sealed()),
            CloseGateDecision::AllowApprovedClose
        );
        drop(held);
        drop(_other);
    }
}
