use crate::{AppError, HostId, HostSessionId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// High-level storage layer classification derived from kernel sysfs metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DiskDeviceKind {
    PhysicalDisk,
    VirtualDisk,
    Partition,
    DeviceMapper,
    MdRaid,
    Unknown,
}

/// Throughput counters and verified kernel identity for one block device.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiskIoDeviceSample {
    pub name: String,
    pub major: u32,
    pub minor: u32,
    pub kind: DiskDeviceKind,
    #[ts(as = "f64")]
    pub size_sectors: u64,
    pub sysfs_path: String,
    pub disk_seq: Option<String>,
    pub device_id: Option<String>,
    pub is_root_backing: bool,
    pub read_bytes_per_second: f64,
    pub write_bytes_per_second: f64,
}

/// Primary storage I/O throughput sample without double-counting stacked devices.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiskIoSample {
    pub primary_device: Option<String>,
    pub primary_major: u32,
    pub primary_minor: u32,
    pub primary_kind: DiskDeviceKind,
    #[ts(as = "f64")]
    pub primary_size_sectors: u64,
    pub primary_sysfs_path: String,
    pub primary_disk_seq: Option<String>,
    pub primary_device_id: Option<String>,
    pub is_root_backing: bool,
    pub read_bytes_per_second: f64,
    pub write_bytes_per_second: f64,
    pub devices: Vec<DiskIoDeviceSample>,
}

/// Usage summary for one real mounted filesystem.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemMountSample {
    pub mount_point: String,
    #[ts(as = "f64")]
    pub total_bytes: u64,
    #[ts(as = "f64")]
    pub used_bytes: u64,
}

/// Aggregated session count for one logged-in username.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LoggedInUserCount {
    pub username: String,
    pub sessions: u32,
}

/// Aggregated established connection count bucketed by local port.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ActiveConnectionBucket {
    pub port: u16,
    pub count: u32,
}

/// One bounded, read-only observation for a single connected SSH session.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostMonitorSample {
    pub host_id: HostId,
    pub host_session_id: HostSessionId,
    pub observed_at: String,
    pub cpu_usage_percent: Option<f64>,
    #[ts(as = "Option<f64>")]
    pub memory_total_bytes: Option<u64>,
    #[ts(as = "Option<f64>")]
    pub memory_used_bytes: Option<u64>,
    #[ts(as = "Option<f64>")]
    pub swap_total_bytes: Option<u64>,
    #[ts(as = "Option<f64>")]
    pub swap_used_bytes: Option<u64>,
    #[ts(as = "Option<f64>")]
    pub root_total_bytes: Option<u64>,
    #[ts(as = "Option<f64>")]
    pub root_used_bytes: Option<u64>,
    pub network_rx_bytes_per_second: Option<f64>,
    pub network_tx_bytes_per_second: Option<f64>,
    pub disk_io: Option<DiskIoSample>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub filesystems: Option<Vec<FilesystemMountSample>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub logged_in_users: Option<Vec<LoggedInUserCount>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub active_connections: Option<Vec<ActiveConnectionBucket>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub total_logged_in_users: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub total_logged_in_sessions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub total_active_connections: Option<u32>,
    pub warnings: Vec<AppError>,
}
