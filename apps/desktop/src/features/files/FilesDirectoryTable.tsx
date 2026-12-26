import type { MutableRefObject } from 'react';
import type { RemoteEntry, SftpSessionInfo } from '@ubgops/protocol';
import { Notice, Spinner } from '@ubgops/ui';
import { FileTypeIcon } from '../../components/FileTypeIcon';
import { Icon } from '../../components/Icon';
import type {
  DirectoryListing,
  EmptyContextMenuState,
  FilesSortKey,
  RowContextMenuState,
} from './filesWorkspaceTypes';

export interface FilesDirectoryTableProps {
  workspaceRef: MutableRefObject<HTMLElement | null>;
  loading: boolean;
  listing: DirectoryListing | null;
  entries: readonly RemoteEntry[];
  parentPath: string | null;
  currentPath: string | null;
  sftp: SftpSessionInfo | null;
  stale: boolean;
  compact: boolean;
  editorHoisted: boolean;
  hasEditor: boolean;
  canMutate: boolean;
  sort: FilesSortKey;
  descending: boolean;
  selected: ReadonlySet<string>;
  rowContextMenu: RowContextMenuState | null;
  emptyContextMenu: EmptyContextMenuState | null;
  onSetSort: (nextSort: FilesSortKey, nextDescending: boolean) => void;
  onUp: () => void;
  onToggleEntry: (path: string, checked: boolean) => void;
  onSetSelected: (next: Set<string>) => void;
  onEntryDoubleClick: (entry: RemoteEntry) => void;
  onSetRowContextMenu: (next: RowContextMenuState | null) => void;
  onSetEmptyContextMenu: (next: EmptyContextMenuState | null) => void;
  onViewReadOnly: (entry: RemoteEntry) => void;
  onOpenInMonaco: (entry: RemoteEntry) => void;
  onShowProperties: (entry: RemoteEntry) => void;
}

export function FilesDirectoryTable({
  workspaceRef,
  loading,
  listing,
  entries,
  parentPath,
  currentPath,
  sftp,
  stale,
  compact,
  editorHoisted,
  hasEditor,
  canMutate,
  sort,
  descending,
  selected,
  rowContextMenu,
  emptyContextMenu,
  onSetSort,
  onUp,
  onToggleEntry,
  onSetSelected,
  onEntryDoubleClick,
  onSetRowContextMenu,
  onSetEmptyContextMenu,
  onViewReadOnly,
  onOpenInMonaco,
  onShowProperties,
}: FilesDirectoryTableProps) {
  return (
    <div
      className="files-table-wrap"
      onScroll={() => {
        if (rowContextMenu) onSetRowContextMenu(null);
        if (emptyContextMenu) onSetEmptyContextMenu(null);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        const bounds = workspaceRef.current?.getBoundingClientRect();
        const relX = bounds ? event.clientX - bounds.left : event.clientX;
        const relY = bounds ? event.clientY - bounds.top : event.clientY;
        const maxW = bounds ? Math.max(8, bounds.width - 196) : event.clientX;
        const maxH = bounds ? Math.max(8, bounds.height - 170) : event.clientY;
        onSetRowContextMenu(null);
        onSetEmptyContextMenu({
          x: Math.min(Math.max(8, relX), maxW),
          y: Math.min(Math.max(8, relY), maxH),
          path: currentPath,
        });
      }}
    >
      {loading && !listing ? (
        <Spinner label="Loading remote directory…" />
      ) : (
        <table className="files-table">
          <thead>
            <tr>
              <th><span className="sr-only">Select</span></th>
              <th>
                <button
                  onClick={() => {
                    if (sort === 'name') onSetSort('name', !descending);
                    else onSetSort('name', false);
                  }}
                >
                  Name
                </button>
              </th>
              <th>Type</th>
              <th>
                <button
                  onClick={() => {
                    if (sort === 'size') onSetSort('size', !descending);
                    else onSetSort('size', false);
                  }}
                >
                  Size
                </button>
              </th>
              <th>
                <button
                  onClick={() => {
                    if (sort === 'modified') onSetSort('modified', !descending);
                    else onSetSort('modified', false);
                  }}
                >
                  Modified
                </button>
              </th>
              <th>Mode</th>
              <th><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {listing && parentPath && sftp && !stale && (
              <tr
                className="files-parent-row"
                onDoubleClick={() => {
                  if (!loading) onUp();
                }}
              >
                <td aria-hidden="true" />
                <td>
                  <button
                    type="button"
                    className="file-name file-name--parent"
                    disabled={loading}
                    aria-label="Parent directory (..)"
                    title={`Open parent directory (${parentPath})`}
                    onClick={onUp}
                  >
                    <Icon name="arrowUp" size={13} /> ..
                  </button>
                </td>
                <td>parent</td>
                <td>—</td>
                <td>—</td>
                <td>—</td>
                <td />
              </tr>
            )}
            {entries.map((entry) => (
              <tr
                key={entry.path}
                className={selected.has(entry.path) ? 'is-selected' : ''}
                onDoubleClick={() => onEntryDoubleClick(entry)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const bounds = workspaceRef.current?.getBoundingClientRect();
                  const relX = bounds ? event.clientX - bounds.left : event.clientX;
                  const relY = bounds ? event.clientY - bounds.top : event.clientY;
                  const maxW = bounds ? Math.max(8, bounds.width - 196) : event.clientX;
                  const maxH = bounds ? Math.max(8, bounds.height - 230) : event.clientY;
                  if (!selected.has(entry.path)) {
                    onSetSelected(new Set([entry.path]));
                  }
                  onSetEmptyContextMenu(null);
                  onSetRowContextMenu({
                    x: Math.min(Math.max(8, relX), maxW),
                    y: Math.min(Math.max(8, relY), maxH),
                    path: currentPath,
                    entry,
                  });
                }}
              >
                <td>
                  <input
                    aria-label={`Select ${entry.displayName}`}
                    type="checkbox"
                    checked={selected.has(entry.path)}
                    onChange={(event) => onToggleEntry(entry.path, event.target.checked)}
                  />
                </td>
                <td>
                  <button
                    className="file-name"
                    title={entry.displayName}
                    onClick={() => onToggleEntry(entry.path, !selected.has(entry.path))}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') onEntryDoubleClick(entry);
                    }}
                  >
                    <FileTypeIcon entry={entry} size={15} />
                    <span className="file-name-label">{entry.displayName}</span>
                  </button>
                </td>
                <td>{entry.kind}</td>
                <td>{entry.sizeBytes ?? 'Unknown'}</td>
                <td>{entry.modifiedAt ? new Date(entry.modifiedAt).toLocaleString() : 'Unknown'}</td>
                <td>{entry.permissions ?? 'Unknown'}</td>
                <td className="files-row-actions">
                  {(editorHoisted || !compact) && entry.kind === 'file' && (
                    <>
                      <button
                        type="button"
                        disabled={!canMutate || hasEditor}
                        onClick={() => onViewReadOnly(entry)}
                      >
                        View
                      </button>
                      <button
                        type="button"
                        disabled={!canMutate || hasEditor}
                        onClick={() => onOpenInMonaco(entry)}
                      >
                        Edit in Monaco
                      </button>
                    </>
                  )}
                  <button onClick={() => onShowProperties(entry)}>Properties</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {listing?.partial && (
        <Notice>
          Partial listing: the safety cap of {listing.entryCap} entries was reached. Sorting and
          filtering apply only to loaded entries.
        </Notice>
      )}
    </div>
  );
}
