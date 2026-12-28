import type { DiscoverySnapshot } from '@ubgops/protocol';
import { Icon } from '../../components/Icon';
import { bytes, bytesPerSecond, percentage, uptime } from './format';
import { useHostMonitoring, type MonitoringProps } from './useHostMonitoring';

interface DiskMountSummary {
  readonly mount: string;
  readonly usedBytes: number | null;
  readonly totalBytes: number | null;
  readonly percent: number | null;
  readonly unavailable: boolean;
}

function thresholdTone(percent: number | null | undefined): '' | 'compact-monitor-item--warn' | 'compact-monitor-item--danger' {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return '';
  if (percent >= 90) return 'compact-monitor-item--danger';
  if (percent >= 80) return 'compact-monitor-item--warn';
  return '';
}

function MicroBar({ percent }: { percent: number | null | undefined }) {
  const valid = percent !== null && percent !== undefined && Number.isFinite(percent);
  const clamped = valid ? Math.min(100, Math.max(0, percent)) : 0;
  const toneClass = valid
    ? clamped >= 90
      ? 'compact-microbar-fill--danger'
      : clamped >= 80
        ? 'compact-microbar-fill--warn'
        : ''
    : '';
  return (
    <span className="compact-microbar" aria-hidden="true">
      <span className={`compact-microbar-fill ${toneClass}`} style={{ width: `${clamped}%` }} />
    </span>
  );
}

function formatCompactRate(value: number | null | undefined, unavailable: boolean): string {
  if (unavailable) return 'n/a';
  if (value === null || value === undefined || !Number.isFinite(value)) return '…';
  return bytesPerSecond(value);
}

export function CompactMonitorStrip({
  discovery = null,
  hostLabel,
  ...props
}: MonitoringProps & {
  discovery?: DiscoverySnapshot | null;
  hostLabel?: string;
}) {
  const monitor = useHostMonitoring(props);
  if (!props.visible) return null;
  const { sample } = monitor;
  const activeDiscovery = props.connected ? discovery : null;

  const hostname = activeDiscovery?.hostname ?? hostLabel ?? null;
  const cpuPercent = sample?.cpuUsagePercent ?? null;
  const cpuText = monitor.cpuUnavailable
    ? 'n/a'
    : cpuPercent === null
      ? '…'
      : `${cpuPercent.toFixed(1)}%`;

  const memUsed = sample?.memoryUsedBytes ?? activeDiscovery?.memoryUsedBytes ?? null;
  const memTotal = sample?.memoryTotalBytes ?? activeDiscovery?.memoryTotalBytes ?? null;
  const memPercent = percentage(memUsed, memTotal);
  const memText = monitor.memoryUnavailable
    ? 'n/a'
    : memUsed !== null && memTotal !== null && memPercent !== null
      ? `${bytes(memUsed)} / ${bytes(memTotal)} (${Math.round(memPercent)}%)`
      : '…';

  const swapTotal = sample?.swapTotalBytes ?? null;
  const swapUsed = sample?.swapUsedBytes ?? null;
  const swapPercent = percentage(swapUsed, swapTotal);
  const showSwap = !monitor.swapUnavailable && swapTotal !== null && swapTotal > 0 && swapPercent !== null;

  const rootUsed = sample?.rootUsedBytes ?? activeDiscovery?.rootUsedBytes ?? null;
  const rootTotal = sample?.rootTotalBytes ?? activeDiscovery?.rootTotalBytes ?? null;
  const rootPercent = percentage(rootUsed, rootTotal);
  const mounts: readonly DiskMountSummary[] =
    sample?.filesystems && sample.filesystems.length > 0
      ? sample.filesystems.map((fs) => ({
          mount: fs.mountPoint,
          usedBytes: fs.usedBytes,
          totalBytes: fs.totalBytes,
          percent: percentage(fs.usedBytes, fs.totalBytes),
          unavailable: false,
        }))
      : [
          {
            mount: '/',
            usedBytes: rootUsed,
            totalBytes: rootTotal,
            percent: rootPercent,
            unavailable: monitor.diskUnavailable,
          },
        ];

  const connections = sample?.activeConnections ?? [];
  const visibleConnections = connections.reduce((sum, bucket) => sum + bucket.count, 0);
  const totalConnections = sample?.totalActiveConnections ?? visibleConnections;
  const displayedConnections = connections
    .slice(0, 3)
    .reduce((sum, bucket) => sum + bucket.count, 0);
  const hiddenConnectionsCount = Math.max(0, totalConnections - displayedConnections);
  const users = sample?.loggedInUsers ?? [];
  const visibleUsers = users.length;
  const visibleUserSessions = users.reduce((sum, user) => sum + user.sessions, 0);
  const totalUsers = sample?.totalLoggedInUsers ?? visibleUsers;
  const totalUserSessions = sample?.totalLoggedInSessions ?? visibleUserSessions;
  const hiddenUsersCount = Math.max(0, totalUsers - Math.min(2, visibleUsers));

  const txText = formatCompactRate(sample?.networkTxBytesPerSecond, monitor.networkUnavailable);
  const rxText = formatCompactRate(sample?.networkRxBytesPerSecond, monitor.networkUnavailable);

  const discoveryObservedMs = activeDiscovery?.observedAt ? Date.parse(activeDiscovery.observedAt) : NaN;
  const sampleObservedMs = sample?.observedAt ? Date.parse(sample.observedAt) : NaN;
  const refNowMs = Math.max(
    monitor.now,
    Number.isFinite(sampleObservedMs) ? sampleObservedMs : 0,
  );
  const uptimeSeconds =
    activeDiscovery?.uptimeSeconds !== null && activeDiscovery?.uptimeSeconds !== undefined
      ? Number.isFinite(discoveryObservedMs) && refNowMs >= discoveryObservedMs
        ? activeDiscovery.uptimeSeconds + Math.floor((refNowMs - discoveryObservedMs) / 1000)
        : activeDiscovery.uptimeSeconds
      : null;
  const loadOne = activeDiscovery?.loadOne ?? null;
  const loadAgeSeconds =
    Number.isFinite(discoveryObservedMs) && monitor.now >= discoveryObservedMs
      ? Math.floor((monitor.now - discoveryObservedMs) / 1000)
      : null;
  const loadTitle =
    loadAgeSeconds !== null
      ? `1-minute load average (discovery snapshot, updated ${loadAgeSeconds} ${loadAgeSeconds === 1 ? 'second' : 'seconds'} ago)`
      : '1-minute load average';

  const dotClass = monitor.error
    ? 'compact-monitor-dot--error'
    : sample
      ? monitor.age > 15_000
        ? 'compact-monitor-dot--stale'
        : 'compact-monitor-dot--live'
      : 'compact-monitor-dot--warming';

  return (
    <section
      className="compact-monitor"
      aria-label="SSH workspace monitoring"
      title={monitor.freshness}
      tabIndex={0}
    >
      <span className="sr-only" role="status">
        {monitor.freshness}
      </span>
      <span className={`compact-monitor-dot ${dotClass}`} title={monitor.freshness} aria-hidden="true" />

      {hostname && (
        <span className="compact-monitor-item compact-monitor-item--host" title={`Host: ${hostname}`}>
          <Icon name="server" size={12} />
          <strong>{hostname}</strong>
        </span>
      )}

      <span
        className={`compact-monitor-item ${thresholdTone(cpuPercent)}`}
        title={`CPU utilization (${monitor.freshness})`}
      >
        <Icon name="cpu" size={12} />
        <span className="compact-monitor-label">CPU</span>
        <MicroBar percent={monitor.cpuUnavailable ? null : cpuPercent} />
        <strong>{cpuText}</strong>
      </span>

      <span
        className={`compact-monitor-item ${thresholdTone(memPercent)}`}
        title={
          memUsed !== null && memTotal !== null
            ? `RAM: ${bytes(memUsed)} / ${bytes(memTotal)}`
            : 'RAM usage'
        }
      >
        <Icon name="memory" size={12} />
        <span className="compact-monitor-label">RAM</span>
        <MicroBar percent={monitor.memoryUnavailable ? null : memPercent} />
        <strong>{memText}</strong>
      </span>

      {showSwap && (
        <span
          className={`compact-monitor-item ${thresholdTone(swapPercent)}`}
          title={`Swap: ${bytes(swapUsed)} / ${bytes(swapTotal)}`}
        >
          <span className="compact-monitor-label">Swap</span>
          <strong>{Math.round(swapPercent)}%</strong>
        </span>
      )}

      <span
        className="compact-monitor-item"
        title={`Network throughput: TX ${txText} / RX ${rxText}`}
      >
        <Icon name="activity" size={12} />
        <strong className="compact-monitor-net">
          <span className="compact-monitor-tx">↑ {txText}</span>{' '}
          <span className="compact-monitor-rx">↓ {rxText}</span>
        </strong>
      </span>

      {mounts.map((item) => {
        const text = item.unavailable
          ? 'n/a'
          : item.percent === null
            ? '…'
            : `${Math.round(item.percent)}%`;
        const title =
          item.usedBytes !== null && item.totalBytes !== null
            ? `${item.mount}: ${bytes(item.usedBytes)} / ${bytes(item.totalBytes)}`
            : `${item.mount} usage`;
        return (
          <span
            key={item.mount}
            className={`compact-monitor-item ${thresholdTone(item.percent)}`}
            title={title}
          >
            <Icon name="disk" size={12} />
            <span className="compact-monitor-label">{item.mount}:</span>
            <MicroBar percent={item.unavailable ? null : item.percent} />
            <strong>{text}</strong>
          </span>
        );
      })}

      {uptimeSeconds !== null && (
        <span
          className="compact-monitor-item"
          data-testid="compact-monitor-uptime"
          title={`System uptime: ${uptime(uptimeSeconds)}${Number.isFinite(discoveryObservedMs) ? ' (live projection from discovery)' : ''}`}
        >
          <span className="compact-monitor-label">Up</span>
          <strong>{uptime(uptimeSeconds)}</strong>
        </span>
      )}

      {connections.length > 0 && (
        <span
          className="compact-monitor-item"
          data-testid="compact-monitor-connections"
          title={`Established connections (${totalConnections}): ${connections.map((b) => `${b.count} on port ${b.port}`).join(', ')}${totalConnections > visibleConnections ? ` (showing top ${connections.length} port groups; ${visibleConnections} of ${totalConnections} connections)` : ''}`}
        >
          <span className="compact-monitor-label">Conn</span>
          <strong>
            {connections
              .slice(0, 3)
              .map((b) => `${b.count}(:${b.port})`)
              .join(' ')}
            {hiddenConnectionsCount > 0 ? ` +${hiddenConnectionsCount}` : ''}
          </strong>
        </span>
      )}

      {users.length > 0 && (
        <span
          className="compact-monitor-item"
          data-testid="compact-monitor-users"
          title={`Logged-in: ${totalUsers} ${totalUsers === 1 ? 'user' : 'users'} (${totalUserSessions} ${totalUserSessions === 1 ? 'session' : 'sessions'}): ${users.map((u) => `${u.username} × ${u.sessions}`).join(', ')}${totalUsers > visibleUsers ? ` (showing top ${visibleUsers} of ${totalUsers} users)` : ''}`}
        >
          <span className="compact-monitor-label">Users</span>
          <strong>
            {users
              .slice(0, 2)
              .map((u) => (u.sessions > 1 ? `${u.username}×${u.sessions}` : u.username))
              .join(', ')}
            {hiddenUsersCount > 0 ? ` +${hiddenUsersCount}` : ''}
          </strong>
        </span>
      )}

      {loadOne !== null && Number.isFinite(loadOne) && (
        <span
          className="compact-monitor-item"
          data-testid="compact-monitor-load"
          title={loadTitle}
        >
          <span className="compact-monitor-label">Load</span>
          <strong>{loadOne.toFixed(2)}</strong>
        </span>
      )}

      {monitor.error && (
        <span className="compact-monitor-item compact-monitor-item--danger" role="status" title={monitor.error}>
          {monitor.error}
        </span>
      )}
    </section>
  );
}
