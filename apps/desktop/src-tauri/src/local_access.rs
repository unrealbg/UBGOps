use std::{
    collections::HashMap,
    io::Read as _,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use ubgops_model::{
    AppError, ErrorCode, FilePlanId, HostId, HostSessionId, LocalGrantId, LocalGrantKind,
    LocalSelectionGrant, LocalSelectionItem, PendingDropId, PrivateKeyImportGrant, SftpSessionId,
};
use ubgops_secrets::Zeroizing;
use ubgops_sftp::{LocalDirectory, LocalItem, LocalUploadRoot};

const GRANT_LIFETIME: Duration = Duration::from_secs(10 * 60);
const GRANT_CAP: usize = 64;
const FILE_CAP: usize = 32;
const KEY_IMPORT_LIFETIME: Duration = Duration::from_secs(5 * 60);
const KEY_IMPORT_CAP: usize = 8;
const MAX_PRIVATE_KEY_BYTES: u64 = 65_536;
const PENDING_DROP_LIFETIME: Duration = Duration::from_secs(15);
const PENDING_DROP_CAP: usize = 8;

enum GrantValue {
    Upload(Vec<LocalItem>),
    UploadTree(Vec<LocalUploadRoot>),
    DownloadDirectory(LocalDirectory),
}

pub enum UploadGrant {
    Files(Vec<LocalItem>),
    Tree(Vec<LocalUploadRoot>),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GrantScope {
    pub host_id: HostId,
    pub host_session_id: HostSessionId,
    pub sftp_session_id: SftpSessionId,
}
struct StoredGrant {
    value: GrantValue,
    scope: GrantScope,
    expires: Instant,
    in_use: bool,
    conflict_replan_count: u8,
    conflict_target: Option<String>,
    bound_plan_id: Option<FilePlanId>,
}

struct StoredPrivateKey {
    material: Zeroizing<String>,
    expires: Instant,
}

struct StoredPendingDrop {
    paths: Vec<PathBuf>,
    created: Instant,
    expires: Instant,
}

pub struct LocalAccessService {
    grants: Arc<Mutex<HashMap<LocalGrantId, StoredGrant>>>,
    private_keys: Arc<Mutex<HashMap<LocalGrantId, StoredPrivateKey>>>,
    pending_drops: Arc<Mutex<HashMap<PendingDropId, StoredPendingDrop>>>,
    lifetime: Duration,
}

impl Default for LocalAccessService {
    fn default() -> Self {
        Self {
            grants: Arc::default(),
            private_keys: Arc::default(),
            pending_drops: Arc::default(),
            lifetime: GRANT_LIFETIME,
        }
    }
}

impl LocalAccessService {
    pub async fn choose_upload_files(
        &self,
        scope: GrantScope,
    ) -> Result<Option<LocalSelectionGrant>, AppError> {
        let Some(handles) = rfd::AsyncFileDialog::new()
            .set_title("Choose files to upload")
            .pick_files()
            .await
        else {
            return Ok(None);
        };
        if handles.is_empty() || handles.len() > FILE_CAP {
            return Err(local_error("Choose between 1 and 32 regular files."));
        }
        let mut items = Vec::with_capacity(handles.len());
        let mut views = Vec::with_capacity(handles.len());
        for handle in handles {
            let path = handle.path().to_path_buf();
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .ok_or_else(|| {
                    local_error("A selected filename cannot be represented losslessly.")
                })?
                .to_owned();
            ubgops_sftp::validate_child_name(&name)?;
            let item = ubgops_sftp::open_local_source(path, name.clone())?;
            views.push(LocalSelectionItem {
                display_name: ubgops_sftp::display_name(&name),
                size_bytes: Some(item.size.to_string()),
            });
            items.push(item);
        }
        self.insert(
            LocalGrantKind::UploadFiles,
            views,
            GrantValue::Upload(items),
            scope,
        )
    }

    pub async fn choose_upload_folder(
        &self,
        scope: GrantScope,
    ) -> Result<Option<LocalSelectionGrant>, AppError> {
        let Some(handle) = rfd::AsyncFileDialog::new()
            .set_title("Choose folder to upload")
            .pick_folder()
            .await
        else {
            return Ok(None);
        };
        let path = handle.path().to_path_buf();
        let meta = std::fs::symlink_metadata(&path)
            .map_err(|_| local_error("The selected folder is unavailable."))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err(AppError::new(
                ErrorCode::FilePolicy,
                "Select an ordinary non-symlink directory to upload.",
            ));
        }
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| {
                local_error("The selected folder name cannot be represented losslessly.")
            })?
            .to_owned();
        ubgops_sftp::validate_child_name(&name)?;
        let directory = ubgops_sftp::open_local_directory(path)?;
        self.insert(
            LocalGrantKind::UploadTree,
            vec![LocalSelectionItem {
                display_name: ubgops_sftp::display_name(&name),
                size_bytes: None,
            }],
            GrantValue::UploadTree(vec![LocalUploadRoot::Directory { name, directory }]),
            scope,
        )
    }

    pub async fn choose_download_directory(
        &self,
        scope: GrantScope,
    ) -> Result<Option<LocalSelectionGrant>, AppError> {
        let Some(handle) = rfd::AsyncFileDialog::new()
            .set_title("Choose download destination")
            .pick_folder()
            .await
        else {
            return Ok(None);
        };
        let path = handle.path().to_path_buf();
        let directory = ubgops_sftp::open_local_directory(path.clone())?;
        self.insert(
            LocalGrantKind::DownloadDirectory,
            vec![LocalSelectionItem {
                display_name: path.display().to_string(),
                size_bytes: None,
            }],
            GrantValue::DownloadDirectory(directory),
            scope,
        )
    }

    pub async fn choose_private_key_file(&self) -> Result<Option<PrivateKeyImportGrant>, AppError> {
        let mut dialog = rfd::AsyncFileDialog::new().set_title("Import SSH private key");
        if let Some(ssh_dir) = default_ssh_directory()
            && ubgops_sftp::validate_local_directory(&ssh_dir).is_ok()
        {
            dialog = dialog.set_directory(ssh_dir);
        }
        let Some(handle) = dialog.pick_file().await else {
            return Ok(None);
        };
        let path = handle.path().to_path_buf();
        let (text, key_format, encrypted, display_name) =
            tokio::task::spawn_blocking(move || read_verified_private_key_file(&path))
                .await
                .map_err(|_| local_error("The selected private key file could not be read."))??;
        self.insert_private_key_grant(text, key_format, encrypted, display_name)
            .map(Some)
    }

    #[cfg(test)]
    pub(crate) fn import_private_key_from_path(
        &self,
        path: &Path,
    ) -> Result<PrivateKeyImportGrant, AppError> {
        let (text, key_format, encrypted, display_name) = read_verified_private_key_file(path)?;
        self.insert_private_key_grant(text, key_format, encrypted, display_name)
    }

    fn insert_private_key_grant(
        &self,
        text: Zeroizing<String>,
        key_format: ubgops_model::PrivateKeyFormat,
        encrypted: bool,
        display_name: String,
    ) -> Result<PrivateKeyImportGrant, AppError> {
        let id = LocalGrantId::new();
        let expires = Instant::now() + KEY_IMPORT_LIFETIME;
        let mut keys = self
            .private_keys
            .lock()
            .map_err(|_| local_error("Private key import grants are unavailable."))?;
        let now = Instant::now();
        keys.retain(|_, grant| grant.expires > now);
        if keys.len() >= KEY_IMPORT_CAP {
            return Err(local_error(
                "Too many imported private keys are awaiting save.",
            ));
        }
        keys.insert(
            id,
            StoredPrivateKey {
                material: text,
                expires,
            },
        );
        schedule_private_key_expiry(Arc::downgrade(&self.private_keys), id, expires);
        let expires_at = (chrono::Utc::now()
            + chrono::Duration::from_std(KEY_IMPORT_LIFETIME)
                .map_err(|_| local_error("The private key import lifetime is invalid."))?)
        .to_rfc3339();
        Ok(PrivateKeyImportGrant {
            id,
            display_name,
            key_format,
            encrypted,
            expires_at,
        })
    }

    pub fn consume_private_key_import(
        &self,
        id: LocalGrantId,
    ) -> Result<Zeroizing<String>, AppError> {
        let mut keys = self
            .private_keys
            .lock()
            .map_err(|_| local_error("Private key import grants are unavailable."))?;
        let grant = keys.remove(&id).ok_or_else(|| {
            local_error("The imported private key grant is missing or was already used.")
        })?;
        if Instant::now() > grant.expires {
            return Err(local_error("The imported private key grant expired."));
        }
        Ok(grant.material)
    }

    pub fn discard_private_key_import(&self, id: LocalGrantId) -> Result<(), AppError> {
        let mut keys = self
            .private_keys
            .lock()
            .map_err(|_| local_error("Private key import grants are unavailable."))?;
        keys.remove(&id);
        Ok(())
    }

    pub fn stage_drag_drop(&self, paths: Vec<PathBuf>) -> Option<(PendingDropId, Vec<String>)> {
        if paths.is_empty() {
            return None;
        }
        let display_names: Vec<String> = paths
            .iter()
            .take(FILE_CAP)
            .filter_map(|path| path.file_name().and_then(|value| value.to_str()))
            .map(ubgops_sftp::display_name)
            .collect();
        let id = PendingDropId::new();
        let now = Instant::now();
        let expires = now + PENDING_DROP_LIFETIME;
        let Ok(mut drops) = self.pending_drops.lock() else {
            return None;
        };
        drops.retain(|_, drop_entry| drop_entry.expires > now);
        while drops.len() >= PENDING_DROP_CAP {
            let Some(oldest_id) = drops
                .iter()
                .min_by_key(|(_, entry)| entry.created)
                .map(|(entry_id, _)| *entry_id)
            else {
                break;
            };
            drops.remove(&oldest_id);
        }
        drops.insert(
            id,
            StoredPendingDrop {
                paths,
                created: now,
                expires,
            },
        );
        schedule_drop_expiry(Arc::downgrade(&self.pending_drops), id, expires);
        Some((id, display_names))
    }

    pub fn claim_drag_drop_upload(
        &self,
        drop_id: PendingDropId,
        scope: GrantScope,
    ) -> Result<LocalSelectionGrant, AppError> {
        let staged = {
            let mut drops = self
                .pending_drops
                .lock()
                .map_err(|_| local_error("Pending drag-and-drop uploads are unavailable."))?;
            drops.remove(&drop_id).ok_or_else(|| {
                local_error("The dropped file selection expired or was already used.")
            })?
        };
        if Instant::now() > staged.expires {
            return Err(local_error("The dropped file selection expired."));
        }
        if staged.paths.is_empty() || staged.paths.len() > FILE_CAP {
            return Err(local_error("Drop between 1 and 32 files or folders."));
        }
        let mut has_directory = false;
        for path in &staged.paths {
            let meta = std::fs::symlink_metadata(path)
                .map_err(|_| local_error("A dropped item is unavailable."))?;
            if meta.file_type().is_symlink() {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "Symbolic links cannot be uploaded via drag-and-drop.",
                ));
            }
            if meta.file_type().is_dir() {
                has_directory = true;
            } else if !meta.file_type().is_file() {
                return Err(AppError::new(
                    ErrorCode::FilePolicy,
                    "Only regular files and directories can be dropped to upload.",
                ));
            }
        }
        if has_directory {
            let mut roots = Vec::with_capacity(staged.paths.len());
            let mut views = Vec::with_capacity(staged.paths.len());
            for path in staged.paths {
                let meta = std::fs::symlink_metadata(&path)
                    .map_err(|_| local_error("A dropped item is unavailable."))?;
                let name = path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .ok_or_else(|| {
                        local_error("A dropped item name cannot be represented losslessly.")
                    })?
                    .to_owned();
                ubgops_sftp::validate_child_name(&name)?;
                if meta.file_type().is_dir() {
                    let directory = ubgops_sftp::open_local_directory(path)?;
                    views.push(LocalSelectionItem {
                        display_name: ubgops_sftp::display_name(&name),
                        size_bytes: None,
                    });
                    roots.push(LocalUploadRoot::Directory { name, directory });
                } else {
                    let item = ubgops_sftp::open_local_source(path, name.clone())?;
                    views.push(LocalSelectionItem {
                        display_name: ubgops_sftp::display_name(&name),
                        size_bytes: Some(item.size.to_string()),
                    });
                    roots.push(LocalUploadRoot::File(item));
                }
            }
            return self
                .insert(
                    LocalGrantKind::UploadTree,
                    views,
                    GrantValue::UploadTree(roots),
                    scope,
                )?
                .ok_or_else(|| local_error("Could not create upload grant from dropped items."));
        }
        let mut items = Vec::with_capacity(staged.paths.len());
        let mut views = Vec::with_capacity(staged.paths.len());
        for path in staged.paths {
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .ok_or_else(|| local_error("A dropped filename cannot be represented losslessly."))?
                .to_owned();
            ubgops_sftp::validate_child_name(&name)?;
            let item = ubgops_sftp::open_local_source(path, name.clone())?;
            views.push(LocalSelectionItem {
                display_name: ubgops_sftp::display_name(&name),
                size_bytes: Some(item.size.to_string()),
            });
            items.push(item);
        }
        self.insert(
            LocalGrantKind::UploadFiles,
            views,
            GrantValue::Upload(items),
            scope,
        )?
        .ok_or_else(|| local_error("Could not create upload grant from dropped files."))
    }

    pub fn discard_drag_drop(&self, drop_id: PendingDropId) -> Result<(), AppError> {
        let mut drops = self
            .pending_drops
            .lock()
            .map_err(|_| local_error("Pending drag-and-drop uploads are unavailable."))?;
        drops.remove(&drop_id);
        Ok(())
    }

    pub fn begin_upload_plan_lease(
        &self,
        id: LocalGrantId,
        scope: GrantScope,
        target_key: &str,
    ) -> Result<UploadGrant, AppError> {
        match self.begin_lease(id, scope, target_key)? {
            GrantValue::Upload(items) => Ok(UploadGrant::Files(items)),
            GrantValue::UploadTree(roots) => Ok(UploadGrant::Tree(roots)),
            GrantValue::DownloadDirectory(_) => {
                self.finish_plan_lease(id, scope, target_key, None);
                Err(local_error("The local grant has the wrong scope."))
            }
        }
    }

    pub fn consume_upload_any(
        &self,
        id: LocalGrantId,
        scope: GrantScope,
    ) -> Result<UploadGrant, AppError> {
        match self.consume(id, scope)? {
            GrantValue::Upload(items) => Ok(UploadGrant::Files(items)),
            GrantValue::UploadTree(roots) => Ok(UploadGrant::Tree(roots)),
            GrantValue::DownloadDirectory(_) => {
                Err(local_error("The local grant has the wrong scope."))
            }
        }
    }

    pub fn begin_download_plan_lease(
        &self,
        id: LocalGrantId,
        scope: GrantScope,
        target_key: &str,
    ) -> Result<LocalDirectory, AppError> {
        match self.begin_lease(id, scope, target_key)? {
            GrantValue::DownloadDirectory(directory) => Ok(directory),
            _ => {
                self.finish_plan_lease(id, scope, target_key, None);
                Err(local_error("The local grant has the wrong scope."))
            }
        }
    }

    pub fn finish_plan_lease(
        &self,
        id: LocalGrantId,
        scope: GrantScope,
        target_key: &str,
        retained_plan_id: Option<FilePlanId>,
    ) {
        let Ok(mut grants) = self.grants.lock() else {
            return;
        };
        let keep = matches!(
            (grants.get(&id), retained_plan_id),
            (Some(grant), Some(_))
                if grant.scope == scope
                    && Instant::now() <= grant.expires
                    && grant.conflict_replan_count == 0
        );
        if keep && let (Some(grant), Some(plan_id)) = (grants.get_mut(&id), retained_plan_id) {
            grant.in_use = false;
            grant.conflict_replan_count = 1;
            grant.conflict_target = Some(target_key.to_owned());
            grant.bound_plan_id = Some(plan_id);
        } else {
            grants.remove(&id);
        }
    }

    pub fn revoke_plan_grant(&self, plan_id: FilePlanId) {
        if let Ok(mut grants) = self.grants.lock() {
            grants.retain(|_, grant| grant.bound_plan_id != Some(plan_id));
        }
    }

    #[cfg(test)]
    pub fn consume_upload(
        &self,
        id: LocalGrantId,
        scope: GrantScope,
    ) -> Result<Vec<LocalItem>, AppError> {
        match self.consume(id, scope)? {
            GrantValue::Upload(items) => Ok(items),
            _ => Err(local_error("The local grant has the wrong scope.")),
        }
    }
    pub fn consume_download_directory(
        &self,
        id: LocalGrantId,
        scope: GrantScope,
    ) -> Result<LocalDirectory, AppError> {
        match self.consume(id, scope)? {
            GrantValue::DownloadDirectory(path) => Ok(path),
            _ => Err(local_error("The local grant has the wrong scope.")),
        }
    }
    pub fn revoke_all(&self) -> Result<(), AppError> {
        self.grants
            .lock()
            .map_err(|_| local_error("Local access grants are unavailable."))?
            .clear();
        self.private_keys
            .lock()
            .map_err(|_| local_error("Private key import grants are unavailable."))?
            .clear();
        self.pending_drops
            .lock()
            .map_err(|_| local_error("Pending drag-and-drop uploads are unavailable."))?
            .clear();
        Ok(())
    }
    pub fn revoke_session(&self, host_id: HostId, host_session_id: HostSessionId) {
        if let Ok(mut grants) = self.grants.lock() {
            grants.retain(|_, grant| {
                grant.scope.host_id != host_id || grant.scope.host_session_id != host_session_id
            });
        }
    }
    pub fn revoke_host(&self, host_id: HostId) {
        if let Ok(mut grants) = self.grants.lock() {
            grants.retain(|_, grant| grant.scope.host_id != host_id);
        }
    }

    /// Discards only the named unused grant. If consumption won the mutex race,
    /// the returned value is already owned by planning and is left untouched.
    pub fn discard(&self, id: LocalGrantId, scope: GrantScope) -> Result<(), AppError> {
        let mut grants = self
            .grants
            .lock()
            .map_err(|_| local_error("Local access grants are unavailable."))?;
        let Some(grant) = grants.get(&id) else {
            return Ok(());
        };
        if grant.scope != scope {
            return Err(local_error(
                "The local selection grant belongs to a different SFTP session.",
            ));
        }
        grants.remove(&id);
        Ok(())
    }

    fn insert(
        &self,
        kind: LocalGrantKind,
        items: Vec<LocalSelectionItem>,
        value: GrantValue,
        scope: GrantScope,
    ) -> Result<Option<LocalSelectionGrant>, AppError> {
        let id = LocalGrantId::new();
        let mut grants = self
            .grants
            .lock()
            .map_err(|_| local_error("Local access grants are unavailable."))?;
        grants.retain(|_, grant| grant.expires > Instant::now());
        if grants.len() >= GRANT_CAP {
            return Err(local_error(
                "Too many local selections are awaiting approval.",
            ));
        }
        grants.insert(
            id,
            StoredGrant {
                value,
                scope,
                expires: Instant::now() + self.lifetime,
                in_use: false,
                conflict_replan_count: 0,
                conflict_target: None,
                bound_plan_id: None,
            },
        );
        let expires = grants.get(&id).expect("inserted grant").expires;
        schedule_grant_expiry(Arc::downgrade(&self.grants), id, expires);
        Ok(Some(LocalSelectionGrant {
            id,
            kind,
            items,
            expires_at: (chrono::Utc::now()
                + chrono::Duration::from_std(self.lifetime)
                    .map_err(|_| local_error("The local selection lifetime is invalid."))?)
            .to_rfc3339(),
        }))
    }
    fn begin_lease(
        &self,
        id: LocalGrantId,
        scope: GrantScope,
        target_key: &str,
    ) -> Result<GrantValue, AppError> {
        let mut grants = self
            .grants
            .lock()
            .map_err(|_| local_error("Local access grants are unavailable."))?;
        let grant = grants.get_mut(&id).ok_or_else(|| {
            local_error("The local selection grant is missing or was already used.")
        })?;
        if Instant::now() > grant.expires {
            grants.remove(&id);
            return Err(local_error("The local selection grant expired."));
        }
        if grant.scope != scope {
            return Err(local_error(
                "The local selection grant belongs to a different SFTP session.",
            ));
        }
        if grant.in_use {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "The local selection grant is already being planned.",
            ));
        }
        if grant.conflict_replan_count >= 1 && grant.conflict_target.as_deref() != Some(target_key)
        {
            return Err(AppError::new(
                ErrorCode::Policy,
                "A retained conflict grant cannot be reused for a different target.",
            ));
        }
        grant.in_use = true;
        Ok(match &grant.value {
            GrantValue::Upload(items) => GrantValue::Upload(items.clone()),
            GrantValue::UploadTree(roots) => GrantValue::UploadTree(roots.clone()),
            GrantValue::DownloadDirectory(directory) => {
                GrantValue::DownloadDirectory(directory.clone())
            }
        })
    }

    fn consume(&self, id: LocalGrantId, scope: GrantScope) -> Result<GrantValue, AppError> {
        let mut grants = self
            .grants
            .lock()
            .map_err(|_| local_error("Local access grants are unavailable."))?;
        let grant = grants.remove(&id).ok_or_else(|| {
            local_error("The local selection grant is missing or was already used.")
        })?;
        if Instant::now() > grant.expires {
            return Err(local_error("The local selection grant expired."));
        }
        if grant.scope != scope {
            return Err(local_error(
                "The local selection grant belongs to a different SFTP session.",
            ));
        }
        Ok(grant.value)
    }
}

fn schedule_grant_expiry(
    grants: Weak<Mutex<HashMap<LocalGrantId, StoredGrant>>>,
    id: LocalGrantId,
    expires: Instant,
) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    runtime.spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(expires)).await;
        let Some(grants) = grants.upgrade() else {
            return;
        };
        if let Ok(mut grants) = grants.lock()
            && grants
                .get(&id)
                .is_some_and(|grant| grant.expires == expires)
        {
            grants.remove(&id);
        }
    });
}
fn schedule_private_key_expiry(
    keys: Weak<Mutex<HashMap<LocalGrantId, StoredPrivateKey>>>,
    id: LocalGrantId,
    expires: Instant,
) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    runtime.spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(expires)).await;
        let Some(keys) = keys.upgrade() else {
            return;
        };
        if let Ok(mut keys) = keys.lock()
            && keys.get(&id).is_some_and(|grant| grant.expires == expires)
        {
            keys.remove(&id);
        }
    });
}
fn schedule_drop_expiry(
    drops: Weak<Mutex<HashMap<PendingDropId, StoredPendingDrop>>>,
    id: PendingDropId,
    expires: Instant,
) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    runtime.spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(expires)).await;
        let Some(drops) = drops.upgrade() else {
            return;
        };
        if let Ok(mut drops) = drops.lock()
            && drops.get(&id).is_some_and(|grant| grant.expires == expires)
        {
            drops.remove(&id);
        }
    });
}
fn default_ssh_directory() -> Option<PathBuf> {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE")?;
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME")?;
    let candidate = PathBuf::from(home).join(".ssh");
    candidate.is_dir().then_some(candidate)
}
fn read_verified_private_key_file(
    path: &Path,
) -> Result<
    (
        Zeroizing<String>,
        ubgops_model::PrivateKeyFormat,
        bool,
        String,
    ),
    AppError,
> {
    ubgops_sftp::validate_local_path_syntax(path)?;
    if let Some(parent) = path.parent() {
        ubgops_sftp::validate_local_directory(parent)?;
    }
    let path_meta = std::fs::symlink_metadata(path)
        .map_err(|_| local_error("The selected private key file is unavailable."))?;
    if !path_meta.file_type().is_file() || is_reparse_point(&path_meta) {
        return Err(local_error(
            "SSH private key import accepts only regular non-symlink files.",
        ));
    }
    if path_meta.len() == 0 || path_meta.len() > MAX_PRIVATE_KEY_BYTES {
        return Err(AppError::new(
            ErrorCode::Validation,
            "The selected private key file must be non-empty and at most 64 KiB.",
        ));
    }
    let (file, file_meta) = ubgops_sftp::open_verified_local_file(path)?;
    if !file_meta.file_type().is_file()
        || is_reparse_point(&file_meta)
        || file_meta.len() == 0
        || file_meta.len() > MAX_PRIVATE_KEY_BYTES
    {
        return Err(AppError::new(
            ErrorCode::Validation,
            "The selected private key file must be a regular file up to 64 KiB.",
        ));
    }
    let mut raw = Zeroizing::new(Vec::with_capacity(MAX_PRIVATE_KEY_BYTES as usize + 1));
    file.take(MAX_PRIVATE_KEY_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| local_error("The selected private key file could not be read."))?;
    if raw.is_empty() || raw.len() as u64 > MAX_PRIVATE_KEY_BYTES {
        return Err(AppError::new(
            ErrorCode::Validation,
            "The selected private key file must be non-empty and at most 64 KiB.",
        ));
    }
    if raw.contains(&0) {
        return Err(AppError::new(
            ErrorCode::Validation,
            "The selected private key file contains binary NUL bytes.",
        ));
    }
    let text = match std::str::from_utf8(&raw) {
        Ok(valid) => Zeroizing::new(valid.to_owned()),
        Err(_) => {
            return Err(AppError::new(
                ErrorCode::Validation,
                "The selected private key file must be valid UTF-8 text.",
            ));
        }
    };
    let (key_format, encrypted) = ubgops_core::inspect_private_key(&text)?;
    let display_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .map(ubgops_sftp::display_name)
        .unwrap_or_else(|| "private-key".into());
    Ok((text, key_format, encrypted, display_name))
}

#[cfg(windows)]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
}
#[cfg(not(windows))]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}
fn local_error(message: &'static str) -> AppError {
    AppError::new(ErrorCode::LocalAccess, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grants_are_typed_one_shot_bounded_and_expiring() {
        let service = LocalAccessService::default();
        let directory = tempfile::tempdir().unwrap();
        let selected =
            ubgops_sftp::open_local_directory(directory.path().canonicalize().unwrap()).unwrap();
        let scope = GrantScope {
            host_id: HostId::new(),
            host_session_id: HostSessionId::new(),
            sftp_session_id: SftpSessionId::new(),
        };
        let view = vec![LocalSelectionItem {
            display_name: "Destination".into(),
            size_bytes: None,
        }];
        let grant = service
            .insert(
                LocalGrantKind::DownloadDirectory,
                view.clone(),
                GrantValue::DownloadDirectory(selected.clone()),
                scope,
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            service.consume_upload(grant.id, scope).unwrap_err().code,
            ErrorCode::LocalAccess
        );
        assert_eq!(
            service
                .consume_download_directory(grant.id, scope)
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );

        let expired = service
            .insert(
                LocalGrantKind::DownloadDirectory,
                view.clone(),
                GrantValue::DownloadDirectory(selected.clone()),
                scope,
            )
            .unwrap()
            .unwrap();
        service
            .grants
            .lock()
            .unwrap()
            .get_mut(&expired.id)
            .unwrap()
            .expires = Instant::now() - Duration::from_millis(1);
        assert_eq!(
            service
                .consume_download_directory(expired.id, scope)
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );

        for _ in 0..GRANT_CAP {
            service
                .insert(
                    LocalGrantKind::DownloadDirectory,
                    view.clone(),
                    GrantValue::DownloadDirectory(selected.clone()),
                    scope,
                )
                .unwrap();
        }
        assert_eq!(
            service
                .insert(
                    LocalGrantKind::DownloadDirectory,
                    view,
                    GrantValue::DownloadDirectory(selected.clone()),
                    scope,
                )
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );
        service.revoke_all().unwrap();
        service.revoke_all().unwrap();
        assert!(service.grants.lock().unwrap().is_empty());
    }

    #[test]
    fn grants_are_bound_to_host_connection_and_sftp_session() {
        let service = LocalAccessService::default();
        let temporary = tempfile::tempdir().unwrap();
        let selected =
            ubgops_sftp::open_local_directory(temporary.path().canonicalize().unwrap()).unwrap();
        let scope = GrantScope {
            host_id: HostId::new(),
            host_session_id: HostSessionId::new(),
            sftp_session_id: SftpSessionId::new(),
        };
        let grant = service
            .insert(
                LocalGrantKind::DownloadDirectory,
                vec![],
                GrantValue::DownloadDirectory(selected.clone()),
                scope,
            )
            .unwrap()
            .unwrap();
        let other_host = GrantScope {
            host_id: HostId::new(),
            ..scope
        };
        assert_eq!(
            service
                .consume_download_directory(grant.id, other_host)
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );

        let grant = service
            .insert(
                LocalGrantKind::DownloadDirectory,
                vec![],
                GrantValue::DownloadDirectory(selected),
                scope,
            )
            .unwrap()
            .unwrap();
        service.revoke_session(scope.host_id, scope.host_session_id);
        assert_eq!(
            service
                .consume_download_directory(grant.id, scope)
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );
    }

    #[cfg(windows)]
    #[tokio::test(start_paused = true)]
    async fn scoped_discard_and_idle_expiry_release_only_their_grants() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("selected");
        std::fs::create_dir(&path).unwrap();
        let scope = GrantScope {
            host_id: HostId::new(),
            host_session_id: HostSessionId::new(),
            sftp_session_id: SftpSessionId::new(),
        };
        let service = LocalAccessService {
            grants: Arc::default(),
            private_keys: Arc::default(),
            pending_drops: Arc::default(),
            lifetime: Duration::from_secs(10),
        };
        let first = service
            .insert(
                LocalGrantKind::DownloadDirectory,
                vec![],
                GrantValue::DownloadDirectory(
                    ubgops_sftp::open_local_directory(path.canonicalize().unwrap()).unwrap(),
                ),
                scope,
            )
            .unwrap()
            .unwrap();
        let second = service
            .insert(
                LocalGrantKind::DownloadDirectory,
                vec![],
                GrantValue::DownloadDirectory(
                    ubgops_sftp::open_local_directory(path.canonicalize().unwrap()).unwrap(),
                ),
                scope,
            )
            .unwrap()
            .unwrap();

        service.discard(first.id, scope).unwrap();
        assert!(std::fs::rename(&path, parent.path().join("other-active")).is_err());
        service.discard(second.id, scope).unwrap();
        std::fs::rename(&path, parent.path().join("discard-released")).unwrap();

        let consumed_path = parent.path().join("consumed");
        std::fs::create_dir(&consumed_path).unwrap();
        let consumed_grant = service
            .insert(
                LocalGrantKind::DownloadDirectory,
                vec![],
                GrantValue::DownloadDirectory(
                    ubgops_sftp::open_local_directory(consumed_path.canonicalize().unwrap())
                        .unwrap(),
                ),
                scope,
            )
            .unwrap()
            .unwrap();
        let consumed = service
            .consume_download_directory(consumed_grant.id, scope)
            .unwrap();
        service.discard(consumed_grant.id, scope).unwrap();
        assert!(std::fs::rename(&consumed_path, parent.path().join("active-grant")).is_err());
        drop(consumed);
        std::fs::rename(&consumed_path, parent.path().join("consume-released")).unwrap();

        let expiring_path = parent.path().join("expiring");
        std::fs::create_dir(&expiring_path).unwrap();
        service
            .insert(
                LocalGrantKind::DownloadDirectory,
                vec![],
                GrantValue::DownloadDirectory(
                    ubgops_sftp::open_local_directory(expiring_path.canonicalize().unwrap())
                        .unwrap(),
                ),
                scope,
            )
            .unwrap();
        assert!(std::fs::rename(&expiring_path, parent.path().join("not-yet")).is_err());
        tokio::time::advance(Duration::from_secs(11)).await;
        tokio::task::yield_now().await;
        assert!(service.grants.lock().unwrap().is_empty());
        std::fs::rename(&expiring_path, parent.path().join("expiry-released")).unwrap();
    }

    #[test]
    fn private_key_import_is_bounded_zeroized_one_shot_and_rejects_bad_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let bad_file = root.join("notes.txt");
        std::fs::write(&bad_file, "hello world").unwrap();
        let big_file = root.join("big.pem");
        std::fs::write(&big_file, vec![b'a'; (MAX_PRIVATE_KEY_BYTES + 1) as usize]).unwrap();
        let nul_file = root.join("bin.pem");
        std::fs::write(&nul_file, b"abc\0def").unwrap();
        let enc_pem = format!(
            "{}ENCRYPTED {}{}\nMIIFDjBABgkqhkiG9w0BBQ0w\n{}ENCRYPTED {}{}\n",
            "-----BEGIN ", "PRIVATE KEY", "-----", "-----END ", "PRIVATE KEY", "-----",
        );
        let good_file = root.join("id_ed25519");
        std::fs::write(&good_file, &enc_pem).unwrap();

        let service = LocalAccessService::default();
        assert_eq!(
            service
                .import_private_key_from_path(&bad_file)
                .unwrap_err()
                .code,
            ErrorCode::Validation
        );
        assert_eq!(
            service
                .import_private_key_from_path(&big_file)
                .unwrap_err()
                .code,
            ErrorCode::Validation
        );
        assert_eq!(
            service
                .import_private_key_from_path(&nul_file)
                .unwrap_err()
                .code,
            ErrorCode::Validation
        );

        let grant = service.import_private_key_from_path(&good_file).unwrap();
        assert_eq!(grant.display_name, "id_ed25519");
        assert!(grant.encrypted);
        assert_eq!(
            service
                .consume_private_key_import(grant.id)
                .unwrap()
                .as_str(),
            enc_pem
        );
        assert_eq!(
            service
                .consume_private_key_import(grant.id)
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );

        for _ in 0..KEY_IMPORT_CAP {
            service.import_private_key_from_path(&good_file).unwrap();
        }
        assert_eq!(
            service
                .import_private_key_from_path(&good_file)
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );
        service.revoke_all().unwrap();
        assert!(service.private_keys.lock().unwrap().is_empty());
    }

    #[test]
    fn drag_drop_stage_claim_supports_folders_mixed_items_and_enforces_one_shot_and_peek() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("release.txt");
        std::fs::write(&file, b"payload").unwrap();
        let subdir = root.join("folder");
        std::fs::create_dir(&subdir).unwrap();
        let subdir2 = root.join("folder-b");
        std::fs::create_dir(&subdir2).unwrap();
        let scope = GrantScope {
            host_id: HostId::new(),
            host_session_id: HostSessionId::new(),
            sftp_session_id: SftpSessionId::new(),
        };
        let service = LocalAccessService::default();

        // Single directory drop yields UploadTree grant.
        let (dir_drop, names) = service.stage_drag_drop(vec![subdir.clone()]).unwrap();
        assert_eq!(names, vec!["folder"]);
        let dir_grant = service.claim_drag_drop_upload(dir_drop, scope).unwrap();
        assert_eq!(dir_grant.kind, LocalGrantKind::UploadTree);
        assert!(matches!(
            service
                .begin_upload_plan_lease(dir_grant.id, scope, "/remote")
                .unwrap(),
            UploadGrant::Tree(roots) if roots.len() == 1
        ));
        // Concurrent second lease rejected while in use
        assert_eq!(
            service
                .begin_upload_plan_lease(dir_grant.id, scope, "/remote")
                .err()
                .unwrap()
                .code,
            ErrorCode::Conflict
        );
        // Retaining once binds to target + plan id
        let retained_plan_id = FilePlanId::new();
        service.finish_plan_lease(dir_grant.id, scope, "/remote", Some(retained_plan_id));
        // Different target rejected
        assert_eq!(
            service
                .begin_upload_plan_lease(dir_grant.id, scope, "/other")
                .err()
                .unwrap()
                .code,
            ErrorCode::Policy
        );
        // Executing bound plan revokes retained grant immediately
        service.revoke_plan_grant(retained_plan_id);
        assert_eq!(
            service
                .consume_upload_any(dir_grant.id, scope)
                .err()
                .unwrap()
                .code,
            ErrorCode::LocalAccess
        );

        // Multiple folders + file (mixed drop) yields UploadTree grant.
        let (mixed_drop, names) = service
            .stage_drag_drop(vec![subdir, subdir2, file.clone()])
            .unwrap();
        assert_eq!(names, vec!["folder", "folder-b", "release.txt"]);
        let mixed_grant = service.claim_drag_drop_upload(mixed_drop, scope).unwrap();
        assert_eq!(mixed_grant.kind, LocalGrantKind::UploadTree);
        assert_eq!(mixed_grant.items.len(), 3);
        assert!(matches!(
            service.consume_upload_any(mixed_grant.id, scope).unwrap(),
            UploadGrant::Tree(roots) if roots.len() == 3
        ));

        // Regular file drop succeeds as UploadFiles, is one-shot on drop_id, and supports peek + consume.
        let (file_drop, names) = service.stage_drag_drop(vec![file]).unwrap();
        assert_eq!(names, vec!["release.txt"]);
        let grant = service.claim_drag_drop_upload(file_drop, scope).unwrap();
        assert_eq!(grant.kind, LocalGrantKind::UploadFiles);
        assert_eq!(grant.items.len(), 1);
        assert_eq!(grant.items[0].display_name, "release.txt");
        assert_eq!(
            service
                .claim_drag_drop_upload(file_drop, scope)
                .unwrap_err()
                .code,
            ErrorCode::LocalAccess
        );
        assert!(matches!(
            service
                .begin_upload_plan_lease(grant.id, scope, "/remote")
                .unwrap(),
            UploadGrant::Files(items) if items.len() == 1
        ));
        let p1 = FilePlanId::new();
        service.finish_plan_lease(grant.id, scope, "/remote", Some(p1));
        // Re-plan on same target consumes after finishing (max 1 re-plan)
        assert!(matches!(
            service
                .begin_upload_plan_lease(grant.id, scope, "/remote")
                .unwrap(),
            UploadGrant::Files(items) if items.len() == 1
        ));
        service.finish_plan_lease(grant.id, scope, "/remote", Some(FilePlanId::new()));
        assert_eq!(
            service.consume_upload(grant.id, scope).unwrap_err().code,
            ErrorCode::LocalAccess
        );

        // Cap enforcement keeps most recent PENDING_DROP_CAP entries.
        for i in 0..(PENDING_DROP_CAP + 2) {
            let p = root.join(format!("f{i}.txt"));
            std::fs::write(&p, b"x").unwrap();
            service.stage_drag_drop(vec![p]).unwrap();
        }
        assert_eq!(
            service.pending_drops.lock().unwrap().len(),
            PENDING_DROP_CAP
        );
    }

    #[cfg(windows)]
    #[test]
    fn drag_drop_rejects_windows_reparse_junction() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let link = dir.path().join("junction");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .output()
            .unwrap()
            .status;
        assert!(status.success(), "mklink /J failed");
        let scope = GrantScope {
            host_id: HostId::new(),
            host_session_id: HostSessionId::new(),
            sftp_session_id: SftpSessionId::new(),
        };
        let service = LocalAccessService::default();
        let (drop_id, _) = service.stage_drag_drop(vec![link]).unwrap();
        assert_eq!(
            service
                .claim_drag_drop_upload(drop_id, scope)
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
    }

    #[test]
    fn private_key_import_rejects_bad_syntax_and_symlinks_or_junctions() {
        let service = LocalAccessService::default();
        assert_eq!(
            service
                .import_private_key_from_path(Path::new("relative/id_ed25519"))
                .unwrap_err()
                .code,
            ErrorCode::FilePolicy
        );
        #[cfg(windows)]
        {
            for bad in [
                r"\\attacker\share\id_ed25519",
                r"C:\tmp\id_ed25519:ads",
                r"C:\tmp\CON",
            ] {
                assert_eq!(
                    service
                        .import_private_key_from_path(Path::new(bad))
                        .unwrap_err()
                        .code,
                    ErrorCode::FilePolicy,
                    "expected rejection for {bad}"
                );
            }
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let target = root.join("target");
            std::fs::create_dir(&target).unwrap();
            let enc_pem = format!(
                "{}ENCRYPTED {}{}\nMIIFDjBABgkqhkiG9w0BBQ0w\n{}ENCRYPTED {}{}\n",
                "-----BEGIN ", "PRIVATE KEY", "-----", "-----END ", "PRIVATE KEY", "-----",
            );
            std::fs::write(target.join("id_ed25519"), &enc_pem).unwrap();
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
                service
                    .import_private_key_from_path(&link.join("id_ed25519"))
                    .unwrap_err()
                    .code,
                ErrorCode::FilePolicy
            );
        }
        #[cfg(unix)]
        {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let enc_pem = format!(
                "{}ENCRYPTED {}{}\nMIIFDjBABgkqhkiG9w0BBQ0w\n{}ENCRYPTED {}{}\n",
                "-----BEGIN ", "PRIVATE KEY", "-----", "-----END ", "PRIVATE KEY", "-----",
            );
            let target = root.join("id_ed25519");
            std::fs::write(&target, &enc_pem).unwrap();
            let link = root.join("id_link");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert_eq!(
                service
                    .import_private_key_from_path(&link)
                    .unwrap_err()
                    .code,
                ErrorCode::LocalAccess
            );
        }
    }
}
