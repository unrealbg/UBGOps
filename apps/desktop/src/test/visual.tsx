/** Development-only visual test entry. Never imported by the production app/build. */
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ContainerSnapshot,
  DirectoryListing,
  DnsConfigurationSnapshot,
  FileOperationPlan,
  Host,
  HostMonitorSample,
  HostSession,
  ListeningPortSnapshot,
  NetworkRouteSnapshot,
  NetworkSnapshot,
  RemoteEntry,
  RemoteReadOnlyDocument,
  RemoteTextDocument,
  ServiceSnapshot,
  SftpSessionInfo,
  SshEndpointTrust,
  SystemJournalSnapshot,
  TerminalOutputBatch,
  TerminalSession,
} from '@ubgops/protocol';
import App from '../App';
import type { WorkspaceSection } from '../components/HostSidebar';
import {
  containersApi,
  filesApi,
  hostApi,
  logsApi,
  monitorApi,
  networkApi,
  securityApi,
  servicesApi,
  terminalApi,
  updateApi,
} from '../api/client';
import { useSelection } from '../state/selection';
import { connected, disconnected, host } from './fixtures';
import '@ubgops/ui/styles.css';
import '../styles.css';

if (!import.meta.env.DEV) throw new Error('Visual test entry is development-only.');

const VALID_SECTIONS: ReadonlySet<WorkspaceSection> = new Set([
  'overview',
  'terminal',
  'files',
  'services',
  'network',
  'security',
  'logs',
  'containers',
]);

const params = new URLSearchParams(location.search);
const mode = params.get('state') ?? 'connected';
const rawSection = params.get('section') ?? 'overview';
const initialSection: WorkspaceSection = VALID_SECTIONS.has(rawSection as WorkspaceSection)
  ? (rawSection as WorkspaceSection)
  : 'overview';
const initialTerminalMonitoring = params.get('monitoring') === '1';
const showBanner = params.get('banner') !== '0';

const hosts: Host[] =
  mode === 'empty'
    ? []
    : [
        host,
        {
          ...host,
          id: 'test-host-2',
          displayName: 'Test worker',
          connection: {
            ...host.connection,
            hostname: 'worker.example.test',
            authentication: 'privateKey',
          },
        },
        {
          ...host,
          id: 'test-host-3',
          displayName: 'Primary database replica with very long descriptive label',
          connection: {
            ...host.connection,
            hostname: 'db-replica-01.example.test',
            port: 2222,
            authentication: 'privateKey',
          },
        },
        {
          ...host,
          id: 'test-host-4',
          displayName: 'Edge ingress node',
          connection: {
            ...host.connection,
            hostname: 'edge-01.example.test',
            authentication: 'password',
          },
        },
      ];

const session: HostSession =
  mode === 'unknown' || mode === 'changed'
    ? {
        ...disconnected,
        state: mode === 'unknown' ? 'awaitingTrust' : 'failed',
        error: {
          code: mode === 'unknown' ? 'unknownHostKey' : 'changedHostKey',
          message: 'Visual test host-key challenge.',
          hostKey: {
            hostname: host.connection.hostname,
            port: 22,
            algorithm: 'ssh-ed25519',
            fingerprint: 'SHA256:UHEOcEvPnWsLfATpKNAVBkfrnzBZpcvQQtwLXDeOxlc',
            previousFingerprint:
              mode === 'changed' ? 'SHA256:ORhMQdlQzuYYNkDFefzHAMXlDoKRExqmqETftHrYAcg' : null,
          },
        },
      }
    : {
        ...connected,
        sftpChannel: { state: 'active', sftpSessionId: 'sftp-visual-1' },
      };

const sessionById = (id: string): HostSession => {
  if (id === host.id) return session;
  if (id === 'test-host-3') {
    return { ...disconnected, hostId: id, state: 'awaitingTrust' };
  }
  if (id === 'test-host-4') {
    return {
      ...disconnected,
      hostId: id,
      state: 'failed',
      error: { code: 'refused', message: 'Synthetic connection refused.', hostKey: null },
    };
  }
  return { ...disconnected, hostId: id };
};

hostApi.list = async () => hosts;
hostApi.session = async (id) => sessionById(id);
hostApi.connect = hostApi.reconnect = hostApi.disconnect = hostApi.refresh = async () => undefined;
hostApi.trust = async () => undefined;
hostApi.save = async () => {
  throw {
    code: 'policy',
    message: 'Saving is disabled in this visual test fixture.',
    hostKey: null,
  };
};
hostApi.delete = async () => ({ auditStatus: 'persisted' });

updateApi.state = async () => ({
  currentVersion: '0.2.0',
  phase: 'upToDate',
  availableVersion: null,
  announcementId: null,
  verifiedArtifactId: null,
  installationSupported: false,
});
updateApi.check = updateApi.state;

let sampleStep = 0;
const cpuCurve = [34.2, 41.8, 38.5, 49.4, 53.1, 46.7, 58.2, 44.6];
const idleCpuCurve = [1.4, 1.8, 1.2, 2.3, 1.9, 1.5, 2.1, 1.6];
const memCurve = [4.1, 4.3, 4.6, 4.5, 4.9, 5.1, 4.8, 5.0];
const rxCurve = [420_000, 780_000, 610_000, 1_240_000, 950_000, 1_480_000, 890_000, 1_120_000];
const txCurve = [190_000, 310_000, 275_000, 540_000, 480_000, 620_000, 410_000, 490_000];
const diskReadCurve = [2_400_000, 6_800_000, 4_200_000, 12_400_000, 5_600_000, 9_100_000, 3_800_000, 7_400_000];
const diskWriteCurve = [950_000, 2_100_000, 1_650_000, 4_800_000, 2_900_000, 5_300_000, 1_900_000, 3_400_000];

monitorApi.sample = async (hostId, hostSessionId): Promise<HostMonitorSample> => {
  const step = sampleStep;
  const idx = step % cpuCurve.length;
  sampleStep += 1;

  if (mode === 'zero') {
    return {
      hostId,
      hostSessionId,
      observedAt: new Date().toISOString(),
      cpuUsagePercent: 0,
      memoryTotalBytes: 8 * 1024 ** 3,
      memoryUsedBytes: Math.round(1.6 * 1024 ** 3),
      swapTotalBytes: 2 * 1024 ** 3,
      swapUsedBytes: 0,
      rootTotalBytes: 100 * 1024 ** 3,
      rootUsedBytes: Math.round(24.0 * 1024 ** 3),
      networkRxBytesPerSecond: 0,
      networkTxBytesPerSecond: 0,
      diskIo: {
        primaryDevice: 'sdd',
        primaryMajor: 8,
        primaryMinor: 48,
        primaryKind: 'virtualDisk' as const,
        primaryDiskSeq: '28',
        primaryDeviceId: 'naa.60022480',
        primarySizeSectors: 16_777_216,
        primarySysfsPath: '../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sdd',
        isRootBacking: true,
        readBytesPerSecond: 0,
        writeBytesPerSecond: 0,
        devices: [
          {
            name: 'sdd',
            major: 8,
            minor: 48,
            kind: 'virtualDisk' as const,
            diskSeq: '28',
            deviceId: 'naa.60022480',
            sizeSectors: 16_777_216,
            sysfsPath: '../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sdd',
            isRootBacking: true,
            readBytesPerSecond: 0,
            writeBytesPerSecond: 0,
          },
        ],
      },
      warnings: [],
    };
  }

  if (mode === 'idle') {
    return {
      hostId,
      hostSessionId,
      observedAt: new Date().toISOString(),
      cpuUsagePercent: idleCpuCurve[idx]!,
      memoryTotalBytes: 8 * 1024 ** 3,
      memoryUsedBytes: Math.round((1.2 + (idx % 2) * 0.05) * 1024 ** 3),
      swapTotalBytes: 2 * 1024 ** 3,
      swapUsedBytes: Math.round(0.08 * 1024 ** 3),
      rootTotalBytes: 100 * 1024 ** 3,
      rootUsedBytes: Math.round(18.5 * 1024 ** 3),
      networkRxBytesPerSecond: 1_800 + idx * 450,
      networkTxBytesPerSecond: 900 + idx * 220,
      diskIo: {
        primaryDevice: 'sdd',
        primaryMajor: 8,
        primaryMinor: 48,
        primaryKind: 'virtualDisk' as const,
        primaryDiskSeq: '28',
        primaryDeviceId: 'naa.60022480',
        primarySizeSectors: 16_777_216,
        primarySysfsPath: '../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sdd',
        isRootBacking: true,
        readBytesPerSecond: (idx % 3) * 4_096,
        writeBytesPerSecond: idx % 2 === 0 ? 8_192 : 4_096,
        devices: [
          {
            name: 'sdd',
            major: 8,
            minor: 48,
            kind: 'virtualDisk' as const,
            diskSeq: '28',
            deviceId: 'naa.60022480',
            sizeSectors: 16_777_216,
            sysfsPath: '../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sdd',
            isRootBacking: true,
            readBytesPerSecond: (idx % 3) * 4_096,
            writeBytesPerSecond: idx % 2 === 0 ? 8_192 : 4_096,
          },
        ],
      },
      warnings: [],
    };
  }

  const recoveryGap = mode === 'recovery' && step === 2;
  const deviceSwapped = mode === 'device-change' && step >= 3;
  const deviceGap = mode === 'device-change' && step === 2;
  const warnings =
    mode === 'diskio-unavailable' || recoveryGap
      ? [{ code: 'discovery' as const, message: 'disk I/O monitoring is unavailable.', hostKey: null }]
      : [];
  const diskIo =
    mode === 'diskio-unavailable' || mode === 'diskio-warming' || recoveryGap || deviceGap
      ? null
      : deviceSwapped
        ? {
            primaryDevice: 'nvme0n1',
            primaryMajor: 259,
            primaryMinor: 0,
            primaryKind: 'physicalDisk' as const,
            primaryDiskSeq: '99',
            primaryDeviceId: 'eui.001b448b4',
            primarySizeSectors: 41_943_040,
            primarySysfsPath: '../../devices/pci0000:00/nvme/nvme0/nvme0n1',
            isRootBacking: false,
            readBytesPerSecond: diskReadCurve[idx]! * 2,
            writeBytesPerSecond: diskWriteCurve[idx]! * 2,
            devices: [
              {
                name: 'nvme0n1',
                major: 259,
                minor: 0,
                kind: 'physicalDisk' as const,
                diskSeq: '99',
                deviceId: 'eui.001b448b4',
                sizeSectors: 41_943_040,
                sysfsPath: '../../devices/pci0000:00/nvme/nvme0/nvme0n1',
                isRootBacking: false,
                readBytesPerSecond: diskReadCurve[idx]! * 2,
                writeBytesPerSecond: diskWriteCurve[idx]! * 2,
              },
            ],
          }
        : {
            primaryDevice: 'sdd',
            primaryMajor: 8,
            primaryMinor: 48,
            primaryKind: 'virtualDisk' as const,
            primaryDiskSeq: '28',
            primaryDeviceId: 'naa.60022480',
            primarySizeSectors: 16_777_216,
            primarySysfsPath: '../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sdd',
            isRootBacking: true,
            readBytesPerSecond: diskReadCurve[idx]!,
            writeBytesPerSecond: diskWriteCurve[idx]!,
            devices: [
              {
                name: 'sdd',
                major: 8,
                minor: 48,
                kind: 'virtualDisk' as const,
                diskSeq: '28',
                deviceId: 'naa.60022480',
                sizeSectors: 16_777_216,
                sysfsPath: '../../devices/LNXSYSTM:00/ACPI0004:00/MSFT1000:00/block/sdd',
                isRootBacking: true,
                readBytesPerSecond: diskReadCurve[idx]!,
                writeBytesPerSecond: diskWriteCurve[idx]!,
              },
            ],
          };
  return {
    hostId,
    hostSessionId,
    observedAt: new Date().toISOString(),
    cpuUsagePercent: mode === 'diskio-warming' || recoveryGap ? null : cpuCurve[idx]!,
    memoryTotalBytes: 8 * 1024 ** 3,
    memoryUsedBytes: Math.round(memCurve[idx]! * 1024 ** 3),
    swapTotalBytes: 2 * 1024 ** 3,
    swapUsedBytes: Math.round((0.18 + (idx % 3) * 0.04) * 1024 ** 3),
    rootTotalBytes: 100 * 1024 ** 3,
    rootUsedBytes: Math.round((32.4 + (idx % 4) * 0.3) * 1024 ** 3),
    networkRxBytesPerSecond: mode === 'diskio-warming' || recoveryGap ? null : rxCurve[idx]!,
    networkTxBytesPerSecond: mode === 'diskio-warming' || recoveryGap ? null : txCurve[idx]!,
    diskIo,
    filesystems: [
      {
        mountPoint: '/',
        totalBytes: 100 * 1024 ** 3,
        usedBytes: Math.round((32.4 + (idx % 4) * 0.3) * 1024 ** 3),
      },
      {
        mountPoint: '/srv/data',
        totalBytes: 500 * 1024 ** 3,
        usedBytes: Math.round((184.2 + (idx % 3) * 1.1) * 1024 ** 3),
      },
    ],
    activeConnections: [
      { port: 443, count: 14 },
      { port: 22, count: 2 },
      { port: 5432, count: 4 },
    ],
    loggedInUsers: [
      { username: 'deploy', sessions: 2 },
      { username: 'ops', sessions: 1 },
    ],
    warnings,
  };
};

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

const syntheticTabs: TerminalSession[] = [
  {
    id: 'term-visual-1',
    hostId: host.id,
    hostSessionId: connected.hostSessionId!,
    label: 'deploy@gateway',
    state: 'open',
    size: { columns: 100, rows: 28, pixelWidth: 800, pixelHeight: 500 },
    error: null,
  },
  {
    id: 'term-visual-2',
    hostId: host.id,
    hostSessionId: connected.hostSessionId!,
    label: 'journal-inspect',
    state: 'open',
    size: { columns: 100, rows: 28, pixelWidth: 800, pixelHeight: 500 },
    error: null,
  },
];
const emittedOutput = new Set<string>();

terminalApi.list = async (hostId) => (hostId === host.id ? syntheticTabs : []);
terminalApi.open = async (hostId, size) => ({
  id: `term-visual-${syntheticTabs.length + 1}`,
  hostId,
  hostSessionId: connected.hostSessionId!,
  label: 'Shell',
  state: 'open',
  size,
  error: null,
});
terminalApi.poll = async (sess): Promise<TerminalOutputBatch> => {
  const tab = syntheticTabs.find((item) => item.id === sess.id) ?? syntheticTabs[0]!;
  if (emittedOutput.has(sess.id)) {
    return { session: tab, chunksBase64: [], outputDrained: false };
  }
  emittedOutput.add(sess.id);
  const samplePtyText =
    sess.id === 'term-visual-1'
      ? [
          '\x1b]7;file://gateway.example.test/home/test\x07',
          'deploy@gateway:~$ uname -srm && uptime -p\r\n',
          'Linux 6.12.0-generic x86_64\r\n',
          'up 14 days, 6 hours, 22 minutes\r\n\r\n',
          'deploy@gateway:~$ systemctl status nginx.service --no-pager -l\r\n',
          '● nginx.service - Reverse proxy HTTP server\r\n',
          '     Loaded: loaded (/lib/systemd/system/nginx.service; enabled)\r\n',
          '     Active: active (running) since 2026-09-14 08:12:44 UTC\r\n\r\n',
          'deploy@gateway:~$ curl -sS http://127.0.0.1:8080/healthz\r\n',
          '{"status":"ok","service":"gateway","upstream":"192.0.2.10:8080","latency_ms":4.2}\r\n\r\n',
          'deploy@gateway:~$ tail -n 3 access.log\r\n',
          '2026-09-14T11:58:12Z INFO  GET /api/v1/health 200 OK from 198.51.100.4 3ms\r\n',
          '2026-09-14T11:58:45Z WARN  upstream retry queued for worker.example.test\r\n',
          '2026-09-14T11:59:02Z ERROR timeout connecting to 203.0.113.19:5432\r\n\r\n',
          'deploy@gateway:~$ ss -lnt | head -n 4\r\n',
          'State   Recv-Q Send-Q Local Address:Port  Peer Address:Port\r\n',
          'LISTEN  0      128    192.0.2.10:22       0.0.0.0:*\r\n',
          'LISTEN  0      511    127.0.0.1:8080      0.0.0.0:*\r\n',
          'LISTEN  0      511    192.0.2.10:443      0.0.0.0:*\r\n\r\n',
          showBanner
            ? 'deploy@gateway:~$ # Simulated fixture ready\r\n'
            : 'deploy@gateway:~$ ',
        ].join('')
      : 'deploy@gateway:~$ # Secondary session ready\r\n';
  return { session: tab, chunksBase64: [toBase64(samplePtyText)], outputDrained: false };
};
terminalApi.write = async () => undefined;
terminalApi.resize = async () => undefined;
terminalApi.rename = async (sess, label) => ({
  ...(syntheticTabs.find((t) => t.id === sess.id) ?? syntheticTabs[0]!),
  label,
});
terminalApi.close = async () => undefined;

const sftpSession: SftpSessionInfo = {
  id: 'sftp-visual-1',
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
  protocolVersion: 3,
  rootPath: '/home/test',
  extensions: [{ name: 'posix-rename@openssh.com', version: '1' }],
  limits: {
    maxPacketBytes: '262144',
    maxReadBytes: '65536',
    maxWriteBytes: '65536',
    maxOpenHandles: '64',
    clientChunkBytes: '65536',
    listingEntryCap: 5000,
  },
  observationRevision: connected.observationRevision,
};

const SYNTHETIC_FILE_CONTENTS: Record<string, string> = {
  'gateway.conf': [
    '# UBGOps gateway reverse-proxy configuration (example.test)',
    'upstream app_backend {',
    '    server 127.0.0.1:8080 max_fails=3 fail_timeout=15s;',
    '    server 192.0.2.11:8080 backup;',
    '    keepalive 32;',
    '}',
    '',
    'server {',
    '    listen 443 ssl http2;',
    '    server_name gateway.example.test;',
    '',
    '    ssl_certificate     /etc/ssl/certs/gateway.example.test.pem;',
    '    ssl_certificate_key /etc/ssl/private/gateway.example.test.key;',
    '    ssl_protocols       TLSv1.3;',
    '',
    '    access_log /srv/app/logs/access.log main;',
    '    error_log  /srv/app/logs/error.log warn;',
    '',
    '    location /healthz {',
    '        proxy_pass http://app_backend/healthz;',
    '        proxy_set_header Host $host;',
    '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '    }',
    '',
    '    location /api/ {',
    '        proxy_pass http://app_backend;',
    '        proxy_http_version 1.1;',
    '        proxy_set_header Connection "";',
    '        proxy_read_timeout 30s;',
    '    }',
    '}',
    '',
  ].join('\n'),
  'config.yaml': [
    '# Service configuration for gateway.example.test',
    'service:',
    '  name: edge-gateway',
    '  environment: staging',
    '  listen: "192.0.2.10:8080"',
    '  workers: 4',
    '',
    'upstream:',
    '  endpoint: "http://worker.example.test:9000"',
    '  timeout_ms: 5000',
    '  retries: 2',
    '',
    'logging:',
    '  level: info',
    '  format: json',
    '  path: /srv/app/logs/gateway.log',
    '',
    'metrics:',
    '  enabled: true',
    '  bind: "127.0.0.1:9100"',
    '',
  ].join('\n'),
  'deploy.sh': [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    'APP_DIR="/srv/app/current"',
    'echo "Reloading gateway configuration from ${APP_DIR}"',
    'systemctl reload nginx.service',
    'curl -fsS http://127.0.0.1:8080/healthz',
    '',
  ].join('\n'),
  'server.ts': [
    "import { createServer } from 'node:http';",
    '',
    'const PORT = 8080;',
    'const HOST = "127.0.0.1";',
    '',
    'const server = createServer((req, res) => {',
    '  if (req.url === "/healthz") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ status: "ok", host: "gateway.example.test" }));',
    '    return;',
    '  }',
    '  res.writeHead(404);',
    '  res.end("Not found");',
    '});',
    '',
    'server.listen(PORT, HOST);',
    '',
  ].join('\n'),
  'metrics.json': [
    '{',
    '  "host": "gateway.example.test",',
    '  "observedAt": "2026-09-14T12:00:00Z",',
    '  "cpuPercent": 38.5,',
    '  "memoryUsedGiB": 4.6,',
    '  "memoryTotalGiB": 8.0,',
    '  "activeConnections": { "443": 14, "22": 2, "5432": 4 }',
    '}',
    '',
  ].join('\n'),
};

function buildEntries(basePath: string): RemoteEntry[] {
  const prefix = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
  return [
    {
      name: 'configs',
      displayName: 'configs',
      path: `${prefix}/configs`,
      kind: 'directory',
      sizeBytes: null,
      modifiedAt: '2026-09-14T11:20:00Z',
      permissions: 'drwxr-xr-x',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'releases',
      displayName: 'releases',
      path: `${prefix}/releases`,
      kind: 'directory',
      sizeBytes: null,
      modifiedAt: '2026-09-14T10:45:00Z',
      permissions: 'drwxr-xr-x',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'gateway.conf',
      displayName: 'gateway.conf',
      path: `${prefix}/gateway.conf`,
      kind: 'file',
      sizeBytes: '2418',
      modifiedAt: '2026-09-14T11:52:00Z',
      permissions: '-rw-r--r--',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'deploy.sh',
      displayName: 'deploy.sh',
      path: `${prefix}/deploy.sh`,
      kind: 'file',
      sizeBytes: '1840',
      modifiedAt: '2026-09-14T11:10:00Z',
      permissions: '-rwxr-xr-x',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'config.yaml',
      displayName: 'config.yaml',
      path: `${prefix}/config.yaml`,
      kind: 'file',
      sizeBytes: '1294',
      modifiedAt: '2026-09-14T10:30:00Z',
      permissions: '-rw-r--r--',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'server.ts',
      displayName: 'server.ts',
      path: `${prefix}/server.ts`,
      kind: 'file',
      sizeBytes: '6120',
      modifiedAt: '2026-09-14T10:05:00Z',
      permissions: '-rw-r--r--',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'metrics.json',
      displayName: 'metrics.json',
      path: `${prefix}/metrics.json`,
      kind: 'file',
      sizeBytes: '18432',
      modifiedAt: '2026-09-14T09:40:00Z',
      permissions: '-rw-r--r--',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'architecture.png',
      displayName: 'architecture.png',
      path: `${prefix}/architecture.png`,
      kind: 'file',
      sizeBytes: '42610',
      modifiedAt: '2026-09-13T18:22:00Z',
      permissions: '-rw-r--r--',
      uid: 1000,
      gid: 1000,
    },
    {
      name: 'access.log',
      displayName: 'access.log',
      path: `${prefix}/access.log`,
      kind: 'file',
      sizeBytes: '94208',
      modifiedAt: '2026-09-14T11:59:00Z',
      permissions: '-rw-r--r--',
      uid: 1000,
      gid: 1000,
    },
  ];
}

function findEntryByPath(path: string): RemoteEntry {
  const name = path.split('/').filter(Boolean).pop() ?? path;
  const parent = path.slice(0, Math.max(0, path.lastIndexOf('/'))) || '/';
  const match = buildEntries(parent).find((entry) => entry.name === name);
  if (match) return { ...match, path };
  return {
    name,
    displayName: name,
    path,
    kind: 'file',
    sizeBytes: '1024',
    modifiedAt: '2026-09-14T11:00:00Z',
    permissions: '-rw-r--r--',
    uid: 1000,
    gid: 1000,
  };
}

filesApi.open = async () => sftpSession;
filesApi.list = async (_sess, path): Promise<DirectoryListing> => ({
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
  sftpSessionId: sftpSession.id,
  path,
  partial: false,
  entryCap: 5000,
  entries: buildEntries(path),
});
filesApi.properties = async (_sess, path): Promise<RemoteEntry> => findEntryByPath(path);
filesApi.planSetPermissions = async (_sess, path, mode): Promise<FileOperationPlan> => ({
  id: 'plan-visual-chmod-1',
  hostId: host.id,
  hostSessionId: connected.hostSessionId!,
  sftpSessionId: sftpSession.id,
  kind: 'setPermissions',
  risk: 'moderate',
  conflictPolicy: null,
  items: [
    {
      sourceDisplay: path,
      destinationDisplay: `0${(mode & 0o777).toString(8).padStart(3, '0')}`,
      sizeBytes: null,
    },
  ],
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
filesApi.discardPlan = async () => undefined;
filesApi.openReadOnly = async (_sess, requestId, path): Promise<RemoteReadOnlyDocument> => {
  const entry = findEntryByPath(path);
  const text = SYNTHETIC_FILE_CONTENTS[entry.name] ?? `# Contents of ${entry.displayName}\n`;
  return {
    id: `ro-visual-${requestId}`,
    hostId: host.id,
    hostSessionId: connected.hostSessionId!,
    sftpSessionId: sftpSession.id,
    path,
    displayName: entry.displayName,
    text,
    originalBytes: new TextEncoder().encode(text).length,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
    modifiedAt: entry.modifiedAt,
    permissions: entry.permissions,
  };
};
filesApi.cancelReadOnlyOpen = async () => true;
filesApi.openText = async (_sess, path): Promise<RemoteTextDocument> => {
  const entry = findEntryByPath(path);
  const text = SYNTHETIC_FILE_CONTENTS[entry.name] ?? `# Contents of ${entry.displayName}\n`;
  return {
    id: `ed-visual-${entry.name}`,
    hostId: host.id,
    hostSessionId: connected.hostSessionId!,
    sftpSessionId: sftpSession.id,
    path,
    text,
    originalBytes: new TextEncoder().encode(text).length,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
    contentSha256: '0000000000000000000000000000000000000000000000000000000000000000',
  };
};
filesApi.discardTextDocument = async () => undefined;
filesApi.transfers = async () => [];

servicesApi.list = async (hostId, hostSessionId): Promise<ServiceSnapshot> => ({
  hostId,
  hostSessionId,
  observedAt: '2026-09-14T12:00:00Z',
  entries: [
    {
      unit: 'ssh.service',
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      description: 'OpenBSD Secure Shell server (synthetic)',
      canStart: false,
      canReload: true,
      resetFailedObservationId: null,
      tryRestartObservationId: 'obs-ssh-restart',
      reloadObservationId: 'obs-ssh-reload',
      startObservationId: null,
    },
    {
      unit: 'nginx.service',
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      description: 'Reverse proxy HTTP server (synthetic)',
      canStart: false,
      canReload: true,
      resetFailedObservationId: null,
      tryRestartObservationId: 'obs-nginx-restart',
      reloadObservationId: 'obs-nginx-reload',
      startObservationId: null,
    },
    {
      unit: 'worker-sync.service',
      loadState: 'loaded',
      activeState: 'failed',
      subState: 'failed',
      description: 'Periodic dataset sync worker (synthetic)',
      canStart: true,
      canReload: false,
      resetFailedObservationId: 'obs-worker-reset',
      tryRestartObservationId: null,
      reloadObservationId: null,
      startObservationId: 'obs-worker-start',
    },
  ],
});

networkApi.list = async (hostId, hostSessionId): Promise<NetworkSnapshot> => ({
  hostId,
  hostSessionId,
  observedAt: '2026-09-14T12:00:00Z',
  entries: [
    {
      ifindex: 1,
      name: 'lo',
      operState: 'unknown',
      mtu: 65536,
      addresses: [{ family: 'ipv4', address: '127.0.0.1', prefixLength: 8 }],
    },
    {
      ifindex: 2,
      name: 'eth0',
      operState: 'up',
      mtu: 1500,
      addresses: [
        { family: 'ipv4', address: '192.0.2.10', prefixLength: 24 },
        { family: 'ipv6', address: '2001:db8::10', prefixLength: 64 },
      ],
    },
  ],
});
networkApi.routes = async (hostId, hostSessionId): Promise<NetworkRouteSnapshot> => ({
  hostId,
  hostSessionId,
  observedAt: '2026-09-14T12:00:00Z',
  entries: [
    {
      family: 'ipv4',
      destination: 'default',
      gateway: '192.0.2.1',
      interface: 'eth0',
      metric: 100,
      onLink: false,
      linkDown: false,
      preference: null,
    },
    {
      family: 'ipv4',
      destination: '192.0.2.0/24',
      gateway: null,
      interface: 'eth0',
      metric: 100,
      onLink: true,
      linkDown: false,
      preference: null,
    },
  ],
});
networkApi.listeningPorts = async (hostId, hostSessionId): Promise<ListeningPortSnapshot> => ({
  hostId,
  hostSessionId,
  observedAt: '2026-09-14T12:00:00Z',
  entries: [
    { protocol: 'tcp', family: 'ipv4', localAddress: '192.0.2.10', port: 22, state: 'listen' },
    { protocol: 'tcp', family: 'ipv4', localAddress: '127.0.0.1', port: 8080, state: 'listen' },
  ],
});
networkApi.dnsConfiguration = async (
  hostId,
  hostSessionId,
): Promise<DnsConfigurationSnapshot> => ({
  hostId,
  hostSessionId,
  observedAt: '2026-09-14T12:00:00Z',
  nameservers: [{ address: '192.0.2.53', family: 'ipv4' }],
  searchDirective: 'search',
  searchDomains: ['example.test'],
  options: ['edns0'],
  sortlist: [],
});

logsApi.list = async (hostId, hostSessionId): Promise<SystemJournalSnapshot> => ({
  hostId,
  hostSessionId,
  observedAt: '2026-09-14T12:00:00Z',
  entries: [
    {
      timestamp: '2026-09-14T11:59:12Z',
      priority: 'info',
      unit: 'ssh.service',
      identifier: 'sshd',
      messageState: 'text',
      message: 'Accepted publickey for deploy from 198.51.100.4 port 51204 (synthetic)',
    },
    {
      timestamp: '2026-09-14T11:58:03Z',
      priority: 'warning',
      unit: 'worker-sync.service',
      identifier: 'worker-sync',
      messageState: 'text',
      message: 'Retry backoff scheduled for synthetic replication queue',
    },
  ],
});

containersApi.list = async (hostId, hostSessionId): Promise<ContainerSnapshot> => ({
  hostId,
  hostSessionId,
  observedAt: '2026-09-14T12:00:00Z',
  provider: 'dockerSystem',
  entries: [
    {
      id: 'a1b2c3d4e5f60123456789abcdef0123456789abcdef0123456789abcdef0123',
      name: 'gateway-proxy',
      image: 'example.test/proxy:1.27',
      state: 'running',
      status: 'Up 6 hours (healthy)',
      ports: '127.0.0.1:8080->80/tcp',
      networks: 'frontend',
    },
    {
      id: 'b2c3d4e5f60123456789abcdef0123456789abcdef0123456789abcdef01234',
      name: 'metrics-collector',
      image: 'example.test/collector:0.9',
      state: 'running',
      status: 'Up 6 hours',
      ports: '127.0.0.1:9100->9100/tcp',
      networks: 'monitoring',
    },
  ],
});

securityApi.get = async (hostId): Promise<SshEndpointTrust> => ({
  hostId,
  hostname: host.connection.hostname,
  port: host.connection.port,
  authentication: host.connection.authentication,
  endpointPin: {
    algorithm: 'ssh-ed25519',
    sha256: 'SHA256:test-fingerprint',
  },
});

useSelection.setState({ hostId: mode === 'empty' || mode === 'list' ? null : host.id });
const root = document.getElementById('root');
if (!root) throw new Error('Missing visual test root.');
root.style.setProperty('--shell-offset', showBanner ? '27px' : '0px');

createRoot(root).render(
  <QueryClientProvider client={new QueryClient()}>
    {showBanner && (
      <div
        style={{
          height: '27px',
          boxSizing: 'border-box',
          display: 'flex',
          alignItems: 'center',
          padding: '0 16px',
          color: '#fcd34d',
          background: '#1c2130',
          borderBottom: '1px solid #3c485e',
          fontSize: 11,
        }}
      >
        UI TEST FIXTURE · Simulated hosts and measurements · No SSH connection
      </div>
    )}
    <App
      initialSection={initialSection}
      initialTerminalMonitoring={initialTerminalMonitoring}
    />
  </QueryClientProvider>,
);
