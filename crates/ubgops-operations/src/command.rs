use ubgops_model::{Operation, OperationRisk};

/// Reviewed, fixed commands. Intentionally not deserializable through IPC.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReadOnlyCommand {
    Hostname,
    OsRelease,
    Kernel,
    Architecture,
    Uptime,
    LoadAverage,
    Memory,
    RootFilesystem,
    MountedFilesystems,
    LoggedInUsers,
    LoggedInUsersLoginctl,
    EstablishedConnections,
    CpuStat,
    NetworkDevices,
    DiskStats,
    BlockDeviceMetadata,
    NetworkAddresses,
    NetworkRoutesV4,
    NetworkRoutesV6,
    ListeningPorts,
    DnsConfiguration,
    SystemServices,
    SystemJournal,
    DockerContainers,
}

impl ReadOnlyCommand {
    /// Exact remote shell input. Remote values are never interpolated here.
    pub const fn command(self) -> &'static str {
        match self {
            Self::Hostname => "uname -n",
            Self::OsRelease => "cat /etc/os-release",
            Self::Kernel => "uname -r",
            Self::Architecture => "uname -m",
            Self::Uptime => "cat /proc/uptime",
            Self::LoadAverage => "cat /proc/loadavg",
            Self::Memory => "cat /proc/meminfo",
            Self::RootFilesystem => "LC_ALL=C df -Pk /",
            Self::MountedFilesystems => "LC_ALL=C df -Pk",
            Self::LoggedInUsers => "LC_ALL=C who",
            Self::LoggedInUsersLoginctl => "LC_ALL=C loginctl list-sessions --no-legend",
            Self::EstablishedConnections => "LC_ALL=C ss -H -ntu state established",
            Self::CpuStat => "cat /proc/stat",
            Self::NetworkDevices => "cat /proc/net/dev",
            Self::DiskStats => "cat /proc/diskstats",
            Self::BlockDeviceMetadata => {
                r#"LC_ALL=C sh -c 'i=0; for d in /sys/class/block/*; do [ -e "$d" ] || continue; n=${d##*/}; case "$n" in loop*|ram*|zram*|sr*|fd*) continue;; esac; i=$((i+1)); [ "$i" -le 64 ] || break; dv=$(cat "$d/dev" 2>/dev/null || true); sz=$(cat "$d/size" 2>/dev/null || true); pt=0; [ -e "$d/partition" ] && pt=1; dm=0; [ -d "$d/dm" ] && dm=1; dmn=$([ -r "$d/dm/name" ] && tr -d "\t\r\n" <"$d/dm/name" 2>/dev/null || true); md=0; [ -d "$d/md" ] && md=1; hl=0; for x in "$d"/holders/*; do [ -e "$x" ] && { hl=1; break; }; done; tg=$(readlink "$d" 2>/dev/null | tr -d "\t\r\n" || true); vr=$([ -r "$d/device/vendor" ] && tr -d "\t\r\n" <"$d/device/vendor" 2>/dev/null || true); ml=$([ -r "$d/device/model" ] && tr -d "\t\r\n" <"$d/device/model" 2>/dev/null || true); ds=$(if [ -r "$d/diskseq" ]; then tr -d "\t\r\n" <"$d/diskseq" 2>/dev/null || true; elif [ -r "$d/../diskseq" ]; then tr -d "\t\r\n" <"$d/../diskseq" 2>/dev/null || true; fi); id=$(if [ -r "$d/dm/uuid" ]; then tr -d "\t\r\n" <"$d/dm/uuid" 2>/dev/null || true; elif [ -r "$d/device/wwid" ]; then tr -d "\t\r\n" <"$d/device/wwid" 2>/dev/null || true; elif [ -r "$d/device/serial" ]; then tr -d "\t\r\n" <"$d/device/serial" 2>/dev/null || true; fi); printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n" "$n" "$dv" "$sz" "$pt" "$dm" "$dmn" "$md" "$hl" "$tg" "$vr" "$ml" "$ds" "$id"; done'"#
            }
            Self::NetworkAddresses => "LC_ALL=C ip -j address show",
            Self::NetworkRoutesV4 => "LC_ALL=C ip -j -4 route show table main",
            Self::NetworkRoutesV6 => "LC_ALL=C ip -j -6 route show table main",
            Self::ListeningPorts => "LC_ALL=C ss -H -lntu",
            Self::DnsConfiguration => "LC_ALL=C cat /etc/resolv.conf",
            Self::SystemJournal => {
                "LC_ALL=C SYSTEMD_COLORS=0 SYSTEMD_URLIFY=0 journalctl --system --no-pager --quiet --boot=0 --reverse --lines=10 --output=json --output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER"
            }
            Self::DockerContainers => {
                r#"LC_ALL=C docker --host unix:///var/run/docker.sock container ls --last 64 --no-trunc --format '{"id":{{json .ID}},"image":{{json .Image}},"name":{{json .Names}},"state":{{json .State}},"status":{{json .Status}},"ports":{{json .Ports}},"networks":{{json .Networks}}}'"#
            }
            Self::SystemServices => {
                "LC_ALL=C SYSTEMD_COLORS=0 SYSTEMD_URLIFY=0 systemctl --system --no-pager --all --type=service --property=Id --property=LoadState --property=ActiveState --property=SubState --property=CanStart --property=CanReload --property=Description show -- '*.service'"
            }
        }
    }

    pub const fn kind(self) -> &'static str {
        match self {
            Self::Hostname => "discovery.hostname",
            Self::OsRelease => "discovery.os_release",
            Self::Kernel => "discovery.kernel",
            Self::Architecture => "discovery.architecture",
            Self::Uptime => "discovery.uptime",
            Self::LoadAverage => "discovery.load",
            Self::Memory => "discovery.memory",
            Self::RootFilesystem => "discovery.root_filesystem",
            Self::MountedFilesystems => "monitor.filesystems",
            Self::LoggedInUsers => "monitor.users",
            Self::LoggedInUsersLoginctl => "monitor.users_loginctl",
            Self::EstablishedConnections => "monitor.connections",
            Self::CpuStat => "monitor.cpu",
            Self::NetworkDevices => "monitor.network",
            Self::DiskStats => "monitor.disk_io",
            Self::BlockDeviceMetadata => "monitor.block_devices",
            Self::NetworkAddresses => "network.list",
            Self::NetworkRoutesV4 => "network.routes_v4",
            Self::NetworkRoutesV6 => "network.routes_v6",
            Self::ListeningPorts => "network.listening_ports",
            Self::DnsConfiguration => "network.dns_configuration",
            Self::SystemServices => "services.list",
            Self::SystemJournal => "logs.list",
            Self::DockerContainers => "containers.list",
        }
    }

    pub fn operation(self) -> Operation {
        Operation {
            id: uuid::Uuid::new_v4().to_string(),
            kind: self.kind().into(),
            risk: OperationRisk::ReadOnly,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::OperationEngine;
    use ubgops_model::ErrorCode;

    #[test]
    fn docker_inventory_is_one_fixed_read_only_operation() {
        let command = ReadOnlyCommand::DockerContainers;
        assert_eq!(
            command.command(),
            r#"LC_ALL=C docker --host unix:///var/run/docker.sock container ls --last 64 --no-trunc --format '{"id":{{json .ID}},"image":{{json .Image}},"name":{{json .Names}},"state":{{json .State}},"status":{{json .Status}},"ports":{{json .Ports}},"networks":{{json .Networks}}}'"#
        );
        assert_eq!(command.kind(), "containers.list");
        assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
        let engine = OperationEngine::default();
        let mut plan = engine.plan(command);
        plan.operation.kind = "logs.list".into();
        assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
        plan.operation.kind = command.kind().into();
        for risk in [
            OperationRisk::Low,
            OperationRisk::Moderate,
            OperationRisk::High,
            OperationRisk::Destructive,
        ] {
            plan.operation.risk = risk;
            assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
        }
    }

    #[test]
    fn journal_is_one_fixed_read_only_operation() {
        let command = ReadOnlyCommand::SystemJournal;
        assert_eq!(
            command.command(),
            "LC_ALL=C SYSTEMD_COLORS=0 SYSTEMD_URLIFY=0 journalctl --system --no-pager --quiet --boot=0 --reverse --lines=10 --output=json --output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER"
        );
        assert_eq!(command.kind(), "logs.list");
        assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
    }

    #[test]
    fn service_inventory_is_one_fixed_read_only_operation() {
        let command = ReadOnlyCommand::SystemServices;
        assert_eq!(
            command.command(),
            "LC_ALL=C SYSTEMD_COLORS=0 SYSTEMD_URLIFY=0 systemctl --system --no-pager --all --type=service --property=Id --property=LoadState --property=ActiveState --property=SubState --property=CanStart --property=CanReload --property=Description show -- '*.service'"
        );
        assert_eq!(command.kind(), "services.list");
        assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
        let engine = OperationEngine::default();
        let mut plan = engine.plan(command);
        plan.operation.kind = "discovery.hostname".into();
        assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
        plan.operation.kind = command.kind().into();
        plan.operation.risk = OperationRisk::Low;
        assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
    }

    #[test]
    fn network_inventory_is_one_fixed_read_only_operation() {
        let command = ReadOnlyCommand::NetworkAddresses;
        assert_eq!(command.command(), "LC_ALL=C ip -j address show");
        assert_eq!(command.kind(), "network.list");
        assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
        let engine = OperationEngine::default();
        let mut plan = engine.plan(command);
        plan.operation.kind = "monitor.network".into();
        assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
        plan.operation.kind = command.kind().into();
        plan.operation.risk = OperationRisk::Low;
        assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
    }

    #[test]
    fn disk_io_monitoring_commands_are_fixed_readonly_operations() {
        let engine = OperationEngine::default();
        for (command, kind) in [
            (ReadOnlyCommand::DiskStats, "monitor.disk_io"),
            (
                ReadOnlyCommand::BlockDeviceMetadata,
                "monitor.block_devices",
            ),
        ] {
            assert_eq!(command.kind(), kind);
            assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
            let mut plan = engine.plan(command);
            assert!(engine.validate(&plan).is_ok());
            plan.operation.kind = "monitor.cpu".into();
            assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
            plan.operation.kind = kind.into();
            plan.operation.risk = OperationRisk::Low;
            assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
        }
        assert_eq!(ReadOnlyCommand::DiskStats.command(), "cat /proc/diskstats");
    }
}

#[cfg(test)]
mod route_tests {
    use super::*;
    use crate::OperationEngine;
    use ubgops_model::ErrorCode;

    #[test]
    fn route_commands_have_exact_identity_readonly_policy_and_output_bounds() {
        let engine = OperationEngine::default();
        for (command, text, kind) in [
            (
                ReadOnlyCommand::NetworkRoutesV4,
                "LC_ALL=C ip -j -4 route show table main",
                "network.routes_v4",
            ),
            (
                ReadOnlyCommand::NetworkRoutesV6,
                "LC_ALL=C ip -j -6 route show table main",
                "network.routes_v6",
            ),
        ] {
            assert_eq!(command.command(), text);
            assert_eq!(command.kind(), kind);
            assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
            let mut plan = engine.plan(command);
            plan.operation.kind = "network.list".into();
            assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
            plan.operation.kind = kind.into();
            for risk in [
                OperationRisk::Low,
                OperationRisk::Moderate,
                OperationRisk::High,
                OperationRisk::Destructive,
            ] {
                plan.operation.risk = risk;
                assert_eq!(engine.validate(&plan).unwrap_err().code, ErrorCode::Policy);
            }
            let plan = engine.plan(command);
            assert!(engine.verify(&plan, &" ".repeat(64 * 1024)).is_ok());
            assert!(engine.verify(&plan, &" ".repeat(64 * 1024 + 1)).is_err());
            assert!(engine.verify(&plan, "\0").is_err());
        }
    }
}

#[cfg(test)]
mod listening_port_tests {
    use super::*;
    use crate::OperationEngine;
    #[test]
    fn exact_fixed_command_and_unchanged_readonly_policy_bounds() {
        let command = ReadOnlyCommand::ListeningPorts;
        assert_eq!(command.command(), "LC_ALL=C ss -H -lntu");
        assert_eq!(command.kind(), "network.listening_ports");
        assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
        let engine = OperationEngine::default();
        let mut plan = engine.plan(command);
        plan.operation.kind = "network.list".into();
        assert!(engine.validate(&plan).is_err());
        plan.operation.kind = command.kind().into();
        for risk in [
            OperationRisk::Low,
            OperationRisk::Moderate,
            OperationRisk::High,
            OperationRisk::Destructive,
        ] {
            plan.operation.risk = risk;
            assert!(engine.validate(&plan).is_err());
        }
        let plan = engine.plan(command);
        assert!(engine.verify(&plan, &" ".repeat(64 * 1024)).is_ok());
        assert!(engine.verify(&plan, &" ".repeat(64 * 1024 + 1)).is_err());
        assert!(engine.verify(&plan, "\0").is_err());
    }
}

#[cfg(test)]
mod dns_configuration_tests {
    use super::*;
    use crate::OperationEngine;

    #[test]
    fn exact_fixed_command_and_unchanged_readonly_policy_bounds() {
        let command = ReadOnlyCommand::DnsConfiguration;
        assert_eq!(command.command(), "LC_ALL=C cat /etc/resolv.conf");
        assert_eq!(command.kind(), "network.dns_configuration");
        assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
        let engine = OperationEngine::default();
        let mut plan = engine.plan(command);
        plan.operation.kind = "network.list".into();
        assert!(engine.validate(&plan).is_err());
        plan.operation.kind = command.kind().into();
        for risk in [
            OperationRisk::Low,
            OperationRisk::Moderate,
            OperationRisk::High,
            OperationRisk::Destructive,
        ] {
            plan.operation.risk = risk;
            assert!(engine.validate(&plan).is_err());
        }
        let plan = engine.plan(command);
        assert!(engine.verify(&plan, &" ".repeat(64 * 1024)).is_ok());
        assert!(engine.verify(&plan, &" ".repeat(64 * 1024 + 1)).is_err());
        assert!(engine.verify(&plan, "\0").is_err());
    }
}

#[cfg(test)]
mod monitor_probe_tests {
    use super::*;
    use crate::OperationEngine;

    #[test]
    fn mobaxterm_monitor_probes_are_fixed_readonly_operations() {
        let engine = OperationEngine::default();
        for (command, text, kind) in [
            (
                ReadOnlyCommand::MountedFilesystems,
                "LC_ALL=C df -Pk",
                "monitor.filesystems",
            ),
            (
                ReadOnlyCommand::LoggedInUsers,
                "LC_ALL=C who",
                "monitor.users",
            ),
            (
                ReadOnlyCommand::LoggedInUsersLoginctl,
                "LC_ALL=C loginctl list-sessions --no-legend",
                "monitor.users_loginctl",
            ),
            (
                ReadOnlyCommand::EstablishedConnections,
                "LC_ALL=C ss -H -ntu state established",
                "monitor.connections",
            ),
        ] {
            assert_eq!(command.command(), text);
            assert_eq!(command.kind(), kind);
            assert_eq!(command.operation().risk, OperationRisk::ReadOnly);
            let mut plan = engine.plan(command);
            assert!(engine.validate(&plan).is_ok());
            plan.operation.kind = "monitor.cpu".into();
            assert!(engine.validate(&plan).is_err());
            plan.operation.kind = kind.into();
            plan.operation.risk = OperationRisk::Low;
            assert!(engine.validate(&plan).is_err());
        }
    }
}
