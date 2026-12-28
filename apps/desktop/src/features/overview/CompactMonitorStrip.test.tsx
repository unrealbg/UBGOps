import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import type { DiscoverySnapshot, HostMonitorSample } from '@ubgops/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompactMonitorStrip } from './CompactMonitorStrip';
import { LiveMonitoring } from './LiveMonitoring';

const mocks = vi.hoisted(() => ({ sample: vi.fn() }));
vi.mock('../../api/client', () => ({
  monitorApi: { sample: mocks.sample },
  applicationError: () => ({ message: 'Monitoring failed.' }),
}));

const props = { hostId: 'host-a', hostSessionId: 'session-a', connected: true, visible: true };
function sample(overrides: Partial<HostMonitorSample> = {}): HostMonitorSample {
  return {
    hostId: 'host-a',
    hostSessionId: 'session-a',
    observedAt: new Date().toISOString(),
    cpuUsagePercent: 0,
    memoryUsedBytes: 0,
    memoryTotalBytes: 100,
    rootUsedBytes: 0,
    rootTotalBytes: 100,
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    networkRxBytesPerSecond: 0,
    networkTxBytesPerSecond: 0,
    diskIo: null,
    warnings: [],
    ...overrides,
  };
}
async function flush() { await act(async () => { await Promise.resolve(); }); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-22T12:00:00Z'));
  mocks.sample.mockReset().mockResolvedValue(sample());
});
afterEach(() => vi.useRealTimers());

describe('compact monitoring ownership and cadence', () => {
  it('shares an in-flight Overview observation with Combined without a second request or retained shared history', async () => {
    let finish!: (value: HostMonitorSample) => void;
    mocks.sample.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = render(<LiveMonitoring {...props} />);
    await flush();
    expect(mocks.sample).toHaveBeenCalledTimes(1);
    view.rerender(<CompactMonitorStrip {...props} />);
    await flush();
    expect(mocks.sample).toHaveBeenCalledTimes(1);
    await act(async () => { finish(sample({ cpuUsagePercent: 17 })); });
    expect(screen.getByRole('region', { name: 'SSH workspace monitoring' })).toHaveTextContent('CPU17.0%');
    view.rerender(<LiveMonitoring {...props} />);
    await flush();
    expect(mocks.sample).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.monitor-chart')).toHaveAttribute('data-point-count', '1');
  });

  it('starts once under StrictMode and never starts when hidden or disconnected', async () => {
    const view = render(<StrictMode><CompactMonitorStrip {...props} visible={false} /></StrictMode>);
    await flush();
    expect(mocks.sample).not.toHaveBeenCalled();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    view.rerender(<StrictMode><CompactMonitorStrip {...props} connected={false} /></StrictMode>);
    await flush();
    expect(screen.getByText('Disconnected')).toBeInTheDocument();
    expect(mocks.sample).not.toHaveBeenCalled();
    view.rerender(<StrictMode><CompactMonitorStrip {...props} /></StrictMode>);
    await flush();
    expect(mocks.sample).toHaveBeenCalledTimes(1);
    expect(mocks.sample).toHaveBeenCalledWith('host-a', 'session-a');
  });

  it('suppresses the discarded initial StrictMode request', async () => {
    render(<StrictMode><CompactMonitorStrip {...props} /></StrictMode>);
    await flush();
    expect(mocks.sample).toHaveBeenCalledTimes(1);
    await advance(4_999);
    expect(mocks.sample).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.sample).toHaveBeenCalledTimes(2);
  });

  it('waits five seconds after completion and stops on hide and unmount', async () => {
    let finish!: (value: HostMonitorSample) => void;
    mocks.sample.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = render(<CompactMonitorStrip {...props} />);
    await flush();
    await advance(20_000);
    expect(mocks.sample).toHaveBeenCalledTimes(1);
    await act(async () => { finish(sample()); });
    await advance(4_999);
    expect(mocks.sample).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.sample).toHaveBeenCalledTimes(2);
    view.rerender(<CompactMonitorStrip {...props} visible={false} />);
    await advance(20_000);
    expect(mocks.sample).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('distinguishes valid zeros, unavailable metrics and stale observations', async () => {
    mocks.sample.mockResolvedValue(sample({
      observedAt: '2026-10-22T11:59:40Z',
      memoryUsedBytes: null,
      warnings: [{ code: 'discovery', message: 'memory unavailable', hostKey: null }],
    }));
    render(<CompactMonitorStrip {...props} />);
    await flush();
    const bar = screen.getByRole('region', { name: 'SSH workspace monitoring' });
    expect(bar.getAttribute('title')).toMatch(/Stale · Updated 20 seconds ago/);
    expect(bar).toHaveTextContent('CPU0.0%');
    expect(bar).toHaveTextContent('RAMn/a');
    expect(bar).toHaveTextContent('/:0%');
    expect(bar).toHaveTextContent('↑ 0 B/s');
    expect(bar).toHaveTextContent('↓ 0 B/s');
  });

  it('reports missing first measurements separately from failures and recovers', async () => {
    mocks.sample
      .mockRejectedValueOnce(new Error('synthetic failure'))
      .mockResolvedValueOnce(sample({ cpuUsagePercent: null, networkRxBytesPerSecond: null }));
    render(<CompactMonitorStrip {...props} />);
    await flush();
    expect(screen.getByText('Monitoring unavailable')).toBeInTheDocument();
    expect(screen.getByText('Monitoring failed.')).toBeInTheDocument();
    await advance(5_000);
    const bar = screen.getByRole('region', { name: 'SSH workspace monitoring' });
    expect(bar).toHaveTextContent('CPU…');
    expect(bar).toHaveTextContent('↓ …');
    expect(screen.queryByText('Monitoring failed.')).not.toBeInTheDocument();
  });

  it('never publishes old host/session responses and clears metrics on disconnect', async () => {
    let finish!: (value: HostMonitorSample) => void;
    mocks.sample
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockImplementation(async (hostId, hostSessionId) => sample({ hostId, hostSessionId, cpuUsagePercent: 7 }));
    const view = render(<CompactMonitorStrip {...props} />);
    await flush();
    view.rerender(<CompactMonitorStrip {...props} hostId="host-b" hostSessionId="session-b" />);
    await flush();
    await act(async () => { finish(sample({ cpuUsagePercent: 99 })); });
    const bar = screen.getByRole('region', { name: 'SSH workspace monitoring' });
    expect(bar).toHaveTextContent('CPU7.0%');
    expect(bar).not.toHaveTextContent('99.0%');
    view.rerender(<CompactMonitorStrip {...props} hostId="host-b" hostSessionId="session-b" connected={false} />);
    await advance(10_000);
    expect(screen.getByText('Disconnected')).toBeInTheDocument();
    expect(bar).not.toHaveTextContent('7.0%');
    expect(mocks.sample).toHaveBeenCalledTimes(2);
  });

  it('ignores mismatched ownership and late completions after unmount', async () => {
    mocks.sample.mockResolvedValue(sample({ hostSessionId: 'wrong-session', cpuUsagePercent: 91 }));
    const view = render(<CompactMonitorStrip {...props} />);
    await flush();
    const bar = screen.getByRole('region', { name: 'SSH workspace monitoring' });
    expect(bar).not.toHaveTextContent('91.0%');
    expect(bar).toHaveTextContent('CPU…');
    view.unmount();
    await advance(20_000);
    expect(mocks.sample).toHaveBeenCalledTimes(1);
  });

  it('renders dense workspace metrics with tooltip freshness and >=80% warning highlights', async () => {
    const discovery: DiscoverySnapshot = {
      hostname: 'edge-01',
      os: 'Ubuntu',
      osVersion: '24.04',
      kernel: '6.8.0',
      architecture: 'x86_64',
      uptimeSeconds: 185_400,
      loadOne: 0.42,
      memoryTotalBytes: 2 * 1024 ** 3,
      memoryUsedBytes: 1.5 * 1024 ** 3,
      rootTotalBytes: 100 * 1024 ** 3,
      rootUsedBytes: 85 * 1024 ** 3,
      observedAt: new Date().toISOString(),
      warnings: [],
    };
    mocks.sample.mockResolvedValue(sample({
      cpuUsagePercent: 18.4,
      memoryTotalBytes: 2 * 1024 ** 3,
      memoryUsedBytes: 1.7 * 1024 ** 3,
      swapTotalBytes: 1024 ** 3,
      swapUsedBytes: 128 * 1024 ** 2,
      rootTotalBytes: 100 * 1024 ** 3,
      rootUsedBytes: 85 * 1024 ** 3,
      networkRxBytesPerSecond: 2048,
      networkTxBytesPerSecond: 4096,
    }));

    render(<CompactMonitorStrip {...props} discovery={discovery} hostLabel="Edge Gateway" />);
    await flush();

    const bar = screen.getByRole('region', { name: 'SSH workspace monitoring' });
    expect(bar).toHaveTextContent('edge-01');
    expect(bar).toHaveTextContent('CPU18.4%');
    expect(bar).toHaveTextContent('1.7 GiB / 2 GiB (85%)');
    expect(bar).toHaveTextContent('Swap13%');
    expect(bar).toHaveTextContent('↑ 4 KiB/s');
    expect(bar).toHaveTextContent('↓ 2 KiB/s');
    expect(bar).toHaveTextContent('/:85%');
    expect(bar).toHaveTextContent('Up2d 3h');
    expect(bar).toHaveTextContent('Load0.42');
    expect(bar.getAttribute('title')).toMatch(/Updated \d+ seconds? ago/);
    expect(bar.querySelectorAll('.compact-monitor-item--warn').length).toBe(2);
    expect(bar.querySelectorAll('.compact-microbar').length).toBe(3);
    expect(mocks.sample).toHaveBeenCalledTimes(1);
  });

  it('renders multi-mount filesystems, established connections, and logged-in users when provided', async () => {
    mocks.sample.mockResolvedValue(sample({
      cpuUsagePercent: 12.5,
      memoryTotalBytes: 2 * 1024 ** 3,
      memoryUsedBytes: 1024 ** 3,
      filesystems: [
        { mountPoint: '/', totalBytes: 100 * 1024 ** 3, usedBytes: 85 * 1024 ** 3 },
        { mountPoint: '/boot', totalBytes: 1024 ** 3, usedBytes: 150 * 1024 ** 2 },
        { mountPoint: '/data', totalBytes: 200 * 1024 ** 3, usedBytes: 106 * 1024 ** 3 },
      ],
      activeConnections: [
        { port: 22, count: 2 },
        { port: 443, count: 4 },
      ],
      loggedInUsers: [
        { username: 'root', sessions: 2 },
        { username: 'deploy', sessions: 1 },
      ],
    }));

    render(<CompactMonitorStrip {...props} hostLabel="Prod" />);
    await flush();

    const bar = screen.getByRole('region', { name: 'SSH workspace monitoring' });
    expect(bar).toHaveTextContent('/:85%');
    expect(bar).toHaveTextContent('/boot:15%');
    expect(bar).toHaveTextContent('/data:53%');
    expect(screen.getByTestId('compact-monitor-connections')).toHaveTextContent('2(:22) 4(:443)');
    expect(screen.getByTestId('compact-monitor-users')).toHaveTextContent('root×2, deploy');
    // CPU + RAM + 3 mountpoints = 5 micro-bars.
    expect(bar.querySelectorAll('.compact-microbar').length).toBe(5);
  });

  it('distinguishes unique users from sessions and displays pre-truncation totals', async () => {
    mocks.sample.mockResolvedValueOnce(
      sample({
        loggedInUsers: [{ username: 'ops', sessions: 3 }],
        totalLoggedInUsers: 1,
        totalLoggedInSessions: 3,
      }),
    );
    const view = render(<CompactMonitorStrip {...props} />);
    await flush();
    const singleUser = screen.getByTestId('compact-monitor-users');
    expect(singleUser.getAttribute('title')).toContain('1 user (3 sessions)');
    expect(singleUser.getAttribute('title')).not.toContain('Logged-in users (3)');
    expect(singleUser).toHaveTextContent('ops×3');

    view.unmount();
    mocks.sample.mockResolvedValueOnce(
      sample({
        loggedInUsers: [
          { username: 'u1', sessions: 3 },
          { username: 'u2', sessions: 1 },
          { username: 'u3', sessions: 1 },
          { username: 'u4', sessions: 1 },
          { username: 'u5', sessions: 1 },
          { username: 'u6', sessions: 1 },
          { username: 'u7', sessions: 1 },
          { username: 'u8', sessions: 1 },
        ],
        totalLoggedInUsers: 9,
        totalLoggedInSessions: 11,
        activeConnections: [
          { port: 22, count: 5 },
          { port: 443, count: 4 },
          { port: 8080, count: 3 },
          { port: 9001, count: 2 },
          { port: 9002, count: 2 },
          { port: 9003, count: 2 },
        ],
        totalActiveConnections: 20,
      }),
    );
    render(<CompactMonitorStrip {...props} />);
    await flush();
    const usersEl = screen.getByTestId('compact-monitor-users');
    expect(usersEl).toHaveTextContent('u1×3, u2 +7');
    expect(usersEl.getAttribute('title')).toContain('9 users (11 sessions)');
    expect(usersEl.getAttribute('title')).toContain('showing top 8 of 9 users');

    const connEl = screen.getByTestId('compact-monitor-connections');
    expect(connEl).toHaveTextContent('5(:22) 4(:443) 3(:8080) +8');
    expect(connEl.getAttribute('title')).toContain('Established connections (20)');
    expect(connEl.getAttribute('title')).toContain('showing top 6 port groups; 18 of 20 connections');
  });

  it('continues polling after ignoring a foreign-session sample and stops on session switch or unmount', async () => {
    mocks.sample
      .mockResolvedValueOnce(sample({ hostSessionId: 'wrong-session', cpuUsagePercent: 91 }))
      .mockResolvedValueOnce(sample({ hostSessionId: 'session-a', cpuUsagePercent: 22 }))
      .mockResolvedValue(sample({ hostSessionId: 'session-b', cpuUsagePercent: 33 }));

    const view = render(<CompactMonitorStrip {...props} />);
    await flush();
    const bar = screen.getByRole('region', { name: 'SSH workspace monitoring' });
    expect(bar).not.toHaveTextContent('91.0%');
    expect(bar).toHaveTextContent('CPU…');
    expect(mocks.sample).toHaveBeenCalledTimes(1);

    await advance(5_000);
    expect(mocks.sample).toHaveBeenCalledTimes(2);
    expect(bar).toHaveTextContent('CPU22.0%');

    view.rerender(<CompactMonitorStrip {...props} hostSessionId="session-b" />);
    await flush();
    expect(bar).toHaveTextContent('CPU33.0%');
    expect(mocks.sample).toHaveBeenCalledTimes(3);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(20_000);
    expect(mocks.sample).toHaveBeenCalledTimes(3);
  });

  it('projects live uptime forward as time advances and reports discovery freshness for load', async () => {
    const discovery: DiscoverySnapshot = {
      hostname: 'edge-01',
      os: 'Ubuntu',
      osVersion: '24.04',
      kernel: '6.8.0',
      architecture: 'x86_64',
      uptimeSeconds: 3_590, // 59m50s at observation time
      loadOne: 0.75,
      memoryTotalBytes: 2 * 1024 ** 3,
      memoryUsedBytes: 1024 ** 3,
      rootTotalBytes: 100 * 1024 ** 3,
      rootUsedBytes: 20 * 1024 ** 3,
      observedAt: '2026-10-22T12:00:00Z',
      warnings: [],
    };
    mocks.sample.mockImplementation(async () => sample({ observedAt: new Date().toISOString() }));

    render(<CompactMonitorStrip {...props} discovery={discovery} />);
    await flush();

    const upEl = screen.getByTestId('compact-monitor-uptime');
    const loadEl = screen.getByTestId('compact-monitor-load');
    expect(upEl).toHaveTextContent('Up59m');
    expect(upEl.getAttribute('title')).toMatch(/live projection from discovery/i);
    expect(loadEl).toHaveTextContent('Load0.75');
    expect(loadEl.getAttribute('title')).toMatch(/discovery snapshot, updated 0 seconds ago/i);

    // Advance 120 seconds -> uptime ticks past 1h and load tooltip reflects elapsed age.
    await advance(120_000);
    expect(upEl).toHaveTextContent('Up1h 1m');
    expect(loadEl.getAttribute('title')).toMatch(/discovery snapshot, updated 120 seconds ago/i);
  });

  it('clears discovery fallbacks when disconnected', async () => {
    const discovery: DiscoverySnapshot = {
      hostname: 'edge-01',
      os: 'Ubuntu',
      osVersion: '24.04',
      kernel: '6.8.0',
      architecture: 'x86_64',
      uptimeSeconds: 185_400,
      loadOne: 0.42,
      memoryTotalBytes: 2 * 1024 ** 3,
      memoryUsedBytes: 1024 ** 3,
      rootTotalBytes: 100 * 1024 ** 3,
      rootUsedBytes: 20 * 1024 ** 3,
      observedAt: '2026-10-22T12:00:00Z',
      warnings: [],
    };

    const view = render(<CompactMonitorStrip {...props} discovery={discovery} hostLabel="Fallback" />);
    await flush();
    expect(screen.getByTestId('compact-monitor-uptime')).toBeInTheDocument();
    expect(screen.getByTestId('compact-monitor-load')).toBeInTheDocument();

    view.rerender(<CompactMonitorStrip {...props} connected={false} discovery={discovery} hostLabel="Fallback" />);
    expect(screen.queryByTestId('compact-monitor-uptime')).not.toBeInTheDocument();
    expect(screen.queryByTestId('compact-monitor-load')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'SSH workspace monitoring' })).not.toHaveTextContent('edge-01');
  });
});
