import type { RemoteEntry } from '@ubgops/protocol';
import { detectRemoteFileLanguage } from '../features/editor/languageDetection';

export type FileIconCategory =
  | 'folder'
  | 'symlink'
  | 'archive'
  | 'executable'
  | 'dockerfile'
  | 'systemd'
  | 'shell'
  | 'python'
  | 'rust'
  | 'c'
  | 'cpp'
  | 'csharp'
  | 'javascript'
  | 'typescript'
  | 'go'
  | 'java'
  | 'php'
  | 'sql'
  | 'web'
  | 'config'
  | 'markdown'
  | 'log'
  | 'text'
  | 'image'
  | 'app'
  | 'binary'
  | 'file'
  | 'other';

export interface FileIconDescriptor {
  readonly category: FileIconCategory;
  readonly color: string;
  readonly title: string;
}

const ARCHIVE_SUFFIXES = [
  '.tar.gz',
  '.tar.bz2',
  '.tar.xz',
  '.tar.zst',
  '.tar',
  '.tgz',
  '.tbz2',
  '.txz',
  '.gz',
  '.bz2',
  '.xz',
  '.zst',
  '.zip',
  '.7z',
  '.rar',
  '.deb',
  '.rpm',
  '.whl',
  '.jar',
];

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
  'avif',
]);

const APP_EXECUTABLE_EXTENSIONS = new Set([
  'exe',
  'msi',
  'dll',
  'appimage',
  'bin',
  'dmg',
  'pkg',
]);

const BINARY_EXTENSIONS = new Set([
  'so',
  'o',
  'a',
  'elf',
  'dylib',
  'wasm',
  'pyc',
  'pyo',
  'class',
  ...IMAGE_EXTENSIONS,
  ...APP_EXECUTABLE_EXTENSIONS,
  'pdf',
  'mp3',
  'mp4',
  'wav',
  'ogg',
  'webm',
  'mov',
  'mkv',
  'flac',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'sqlite',
  'sqlite3',
  'db',
  'iso',
  'img',
]);

function fileExtension(name: string): string {
  const lower = name.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot >= lower.length - 1) return '';
  return lower.slice(dot + 1);
}

export function hasImageExtension(name: string): boolean {
  return IMAGE_EXTENSIONS.has(fileExtension(name));
}

export function hasAppExecutableExtension(name: string): boolean {
  return APP_EXECUTABLE_EXTENSIONS.has(fileExtension(name));
}

export function hasArchiveExtension(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return ARCHIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function hasBinaryExtension(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (hasArchiveExtension(lower)) return true;
  return BINARY_EXTENSIONS.has(fileExtension(lower));
}

export function isExecutablePermissions(permissions: string | null | undefined): boolean {
  if (!permissions) return false;
  const trimmed = permissions.trim();
  if (!trimmed) return false;
  if (/^[0-7]{3,4}$/.test(trimmed)) {
    return (parseInt(trimmed, 8) & 0o111) !== 0;
  }
  const normalized = trimmed.length === 10 ? trimmed.slice(1) : trimmed;
  if (normalized.length === 9 && /^[rwxstST-]{9}$/.test(normalized)) {
    return /[xs]/.test(normalized[2]!) || /[xs]/.test(normalized[5]!) || /[xt]/.test(normalized[8]!);
  }
  return false;
}

export function classifyRemoteFileIcon(
  entry: Pick<RemoteEntry, 'kind' | 'name' | 'path' | 'permissions'>,
): FileIconDescriptor {
  if (entry.kind === 'directory') {
    return { category: 'folder', color: '#f5b942', title: 'Folder' };
  }
  if (entry.kind === 'symlink') {
    return { category: 'symlink', color: '#c084fc', title: 'Symbolic link' };
  }
  if (entry.kind !== 'file') {
    return { category: 'other', color: '#94a3b8', title: entry.kind };
  }

  const lowerName = entry.name.trim().toLowerCase();
  if (hasArchiveExtension(lowerName)) {
    return { category: 'archive', color: '#fb923c', title: 'Archive' };
  }
  if (hasImageExtension(lowerName)) {
    return { category: 'image', color: '#34d399', title: 'Image file' };
  }
  if (hasAppExecutableExtension(lowerName)) {
    return { category: 'app', color: '#38bdf8', title: 'Application / installer' };
  }

  const lang = detectRemoteFileLanguage(entry.path || entry.name);
  switch (lang.id) {
    case 'dockerfile':
      return { category: 'dockerfile', color: '#38bdf8', title: lang.label };
    case 'systemd':
      return { category: 'systemd', color: '#a78bfa', title: lang.label };
    case 'shell':
    case 'powershell':
      return { category: 'shell', color: '#35d994', title: lang.label };
    case 'python':
      return { category: 'python', color: '#facc15', title: lang.label };
    case 'rust':
      return { category: 'rust', color: '#fb923c', title: lang.label };
    case 'c':
      return { category: 'c', color: '#60a5fa', title: lang.label };
    case 'cpp':
      return { category: 'cpp', color: '#3b82f6', title: lang.label };
    case 'csharp':
      return { category: 'csharp', color: '#c084fc', title: lang.label };
    case 'javascript':
      return { category: 'javascript', color: '#fde047', title: lang.label };
    case 'typescript':
      return { category: 'typescript', color: '#38bdf8', title: lang.label };
    case 'go':
      return { category: 'go', color: '#22d3ee', title: lang.label };
    case 'java':
      return { category: 'java', color: '#f97316', title: lang.label };
    case 'php':
      return { category: 'php', color: '#818cf8', title: lang.label };
    case 'sql':
      return { category: 'sql', color: '#2dd4bf', title: lang.label };
    case 'html':
    case 'css':
    case 'xml':
      return { category: 'web', color: '#f472b6', title: lang.label };
    case 'json':
    case 'yaml':
    case 'toml':
    case 'ini':
    case 'nginx':
    case 'apacheconf':
    case 'dotenv':
    case 'hcl':
      return { category: 'config', color: '#67e8f9', title: lang.label };
    case 'markdown':
      return { category: 'markdown', color: '#93c5fd', title: lang.label };
    default:
      break;
  }

  if (lowerName.endsWith('.log')) {
    return { category: 'log', color: '#cbd5e1', title: 'Log file' };
  }
  if (lowerName.endsWith('.txt')) {
    return { category: 'text', color: '#a5b4fc', title: 'Text file' };
  }
  if (isExecutablePermissions(entry.permissions)) {
    return { category: 'executable', color: '#4ade80', title: 'Executable' };
  }
  if (hasBinaryExtension(lowerName)) {
    return { category: 'binary', color: '#f87171', title: 'Binary file' };
  }
  return { category: 'file', color: '#829ab5', title: 'File' };
}

function renderCategoryGlyph(category: FileIconCategory) {
  switch (category) {
    case 'folder':
      return (
        <path
          d="M3 6.5V5a1 1 0 0 1 1-1h5.2l1.8 2H20a1 1 0 0 1 1 1v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V6.5z"
          fill="currentColor"
          fillOpacity="0.2"
        />
      );
    case 'symlink':
      return (
        <>
          <path d="M5 4h9l5 5v11H5z" />
          <path d="M9 15l6-6 M11 9h4v4" />
        </>
      );
    case 'archive':
      return (
        <>
          <rect x="4" y="4" width="16" height="16" rx="2" fill="currentColor" fillOpacity="0.16" />
          <path d="M12 4v10 M10 7h4 M10 10h4 M10 14h4v3h-4z" />
        </>
      );
    case 'executable':
      return (
        <>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" fill="currentColor" fillOpacity="0.16" />
          <path d="M8 9.5l3 2.5-3 2.5 M13 14.5h3.5" />
        </>
      );
    case 'dockerfile':
      return (
        <>
          <path d="M4 13h16c-.4 3.8-3 6-7.5 6S5.2 17 4 13z" fill="currentColor" fillOpacity="0.18" />
          <path d="M6.5 10h3v3h-3z M10.5 10h3v3h-3z M14.5 10h3v3h-3z M10.5 6.5h3V10h-3z" />
        </>
      );
    case 'systemd':
      return (
        <>
          <circle cx="12" cy="12" r="3.2" fill="currentColor" fillOpacity="0.18" />
          <path d="M12 3.5v3 M12 17.5v3 M3.5 12h3 M17.5 12h3 M6 6l2.2 2.2 M15.8 15.8L18 18 M6 18l2.2-2.2 M15.8 8.2L18 6" />
        </>
      );
    case 'shell':
      return (
        <>
          <path d="M5 4h9l5 5v11H5z" />
          <path d="M8.5 12l2.5 2-2.5 2 M12.5 16H16" />
        </>
      );
    case 'config':
      return (
        <>
          <path d="M8 5c-1.5 0-2 .8-2 2v3c0 1-.8 2-2 2 1.2 0 2 1 2 2v3c0 1.2.5 2 2 2" />
          <path d="M16 5c1.5 0 2 .8 2 2v3c0 1 .8 2 2 2-1.2 0-2 1-2 2v3c0 1.2-.5 2-2 2" />
        </>
      );
    case 'markdown':
      return (
        <>
          <path d="M5 4h9l5 5v11H5z" />
          <path d="M8 16v-4.5l2 2 2-2V16 M15.5 11.5v4.5 M14 14.5l1.5 1.5 1.5-1.5" />
        </>
      );
    case 'log':
    case 'text':
      return (
        <>
          <path d="M5 4h9l5 5v11H5z" />
          <path d="M8.5 11.5h7 M8.5 14.5h7 M8.5 17.5h4.5" />
        </>
      );
    case 'image':
      return (
        <>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" fill="currentColor" fillOpacity="0.16" />
          <circle cx="9" cy="9.5" r="1.5" fill="currentColor" />
          <path d="M4 17l5-5 4 4 3-3 4 4" />
        </>
      );
    case 'app':
      return (
        <>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" fill="currentColor" fillOpacity="0.16" />
          <path d="M3.5 9h17 M7 6.8h.01 M9.8 6.8h.01" />
          <path d="M12 12v4.5 M9.5 14l2.5 2.5 2.5-2.5" />
        </>
      );
    case 'binary':
      return (
        <>
          <path d="M5 4h9l5 5v11H5z" fill="currentColor" fillOpacity="0.14" />
          <path d="M9 12h1.5v4H9z M13.5 12H15v4h-1.5z" />
        </>
      );
    case 'python':
    case 'rust':
    case 'c':
    case 'cpp':
    case 'csharp':
    case 'javascript':
    case 'typescript':
    case 'go':
    case 'java':
    case 'php':
    case 'sql':
    case 'web':
      return (
        <>
          <path d="M5 4h9l5 5v11H5z" />
          <path d="M10 12.5L7.8 14.5l2.2 2 M14 12.5l2.2 2-2.2 2" />
        </>
      );
    case 'other':
      return (
        <>
          <circle cx="12" cy="12" r="7.5" strokeDasharray="3 2.5" />
          <path d="M12 9v3.5 M12 15.5h.01" />
        </>
      );
    case 'file':
    default:
      return (
        <>
          <path d="M5 4h9l5 5v11H5z" />
          <path d="M14 4v5h5" />
        </>
      );
  }
}

export function FileTypeIcon({
  entry,
  size = 15,
}: {
  entry: Pick<RemoteEntry, 'kind' | 'name' | 'path' | 'permissions'>;
  size?: number;
}) {
  const descriptor = classifyRemoteFileIcon(entry);
  return (
    <svg
      className="file-type-icon"
      data-file-icon-kind={descriptor.category}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: descriptor.color }}
      aria-hidden="true"
    >
      <title>{descriptor.title}</title>
      {renderCategoryGlyph(descriptor.category)}
    </svg>
  );
}
