import { useEffect, useRef, useState, type MutableRefObject } from 'react';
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

export interface EntrySelectOptions {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly fromCheckbox?: boolean;
}

interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const MARQUEE_DRAG_THRESHOLD_PX = 5;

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
  dragHoverActive?: boolean;
  sort: FilesSortKey;
  descending: boolean;
  selected: ReadonlySet<string>;
  rowContextMenu: RowContextMenuState | null;
  emptyContextMenu: EmptyContextMenuState | null;
  onSetSort: (nextSort: FilesSortKey, nextDescending: boolean) => void;
  onUp: () => void;
  onSelectEntry: (path: string, options?: EntrySelectOptions) => void;
  onClearSelection: () => void;
  onSetSelectedWithAnchor: (next: Set<string>, anchor?: string | null) => void;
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
  dragHoverActive = false,
  sort,
  descending,
  selected,
  rowContextMenu,
  emptyContextMenu,
  onSetSort,
  onUp,
  onSelectEntry,
  onClearSelection,
  onSetSelectedWithAnchor,
  onEntryDoubleClick,
  onSetRowContextMenu,
  onSetEmptyContextMenu,
  onViewReadOnly,
  onOpenInMonaco,
  onShowProperties,
}: FilesDirectoryTableProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (dragHoverActive && cleanupDragRef.current) {
      cleanupDragRef.current();
    }
  }, [dragHoverActive]);

  useEffect(
    () => () => {
      cleanupDragRef.current?.();
    },
    [],
  );

  function handleWrapPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || dragHoverActive || loading) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.closest('button, input, a, thead, th, tr[data-entry-path], .files-parent-row, .notice')
    ) {
      return;
    }
    const wrap = wrapRef.current;
    if (!wrap) return;
    cleanupDragRef.current?.();

    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const additive = event.ctrlKey || event.metaKey;
    const initialSelected = new Set(selected);
    let dragging = false;

    const finish = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      cleanupDragRef.current = null;
      setMarquee(null);
    };

    const onPointerCancel = () => {
      finish();
    };

    const onKeyDown = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key === 'Escape' && dragging) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        finish();
      }
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < MARQUEE_DRAG_THRESHOLD_PX) return;
        dragging = true;
      }
      const bounds = wrap.getBoundingClientRect();
      const boxLeft = Math.min(startClientX, moveEvent.clientX);
      const boxRight = Math.max(startClientX, moveEvent.clientX);
      const boxTop = Math.min(startClientY, moveEvent.clientY);
      const boxBottom = Math.max(startClientY, moveEvent.clientY);

      setMarquee({
        left: boxLeft - bounds.left + wrap.scrollLeft,
        top: boxTop - bounds.top + wrap.scrollTop,
        width: boxRight - boxLeft,
        height: boxBottom - boxTop,
      });

      const next = additive ? new Set(initialSelected) : new Set<string>();
      let lastHitPath: string | null = null;
      const rows = wrap.querySelectorAll<HTMLTableRowElement>('tbody tr[data-entry-path]');
      for (const row of rows) {
        const entryPath = row.dataset.entryPath;
        if (!entryPath) continue;
        const rect = row.getBoundingClientRect();
        const intersects =
          rect.right >= boxLeft &&
          rect.left <= boxRight &&
          rect.bottom >= boxTop &&
          rect.top <= boxBottom;
        if (intersects) {
          next.add(entryPath);
          lastHitPath = entryPath;
        }
      }
      onSetSelectedWithAnchor(next, lastHitPath);
    };

    const onPointerUp = () => {
      const wasDragging = dragging;
      finish();
      if (!wasDragging && !additive) {
        onClearSelection();
      }
    };

    cleanupDragRef.current = finish;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onPointerCancel);
    window.addEventListener('keydown', onKeyDown, true);
  }

  return (
    <div
      ref={wrapRef}
      className={`files-table-wrap${marquee ? ' files-table-wrap--selecting' : ''}`}
      onPointerDown={handleWrapPointerDown}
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
      {marquee && (
        <div
          className="files-selection-marquee"
          data-testid="files-selection-marquee"
          aria-hidden="true"
          style={{
            left: marquee.left,
            top: marquee.top,
            width: marquee.width,
            height: marquee.height,
          }}
        />
      )}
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
            {entries.map((entry) => {
              const isSelected = selected.has(entry.path);
              return (
                <tr
                  key={entry.path}
                  data-entry-path={entry.path}
                  aria-selected={isSelected}
                  className={isSelected ? 'is-selected' : ''}
                  onClick={(event) => {
                    if (
                      event.target instanceof HTMLElement &&
                      event.target.closest('button:not(.file-name), input')
                    ) {
                      return;
                    }
                    onSelectEntry(entry.path, {
                      shiftKey: event.shiftKey,
                      ctrlKey: event.ctrlKey,
                      metaKey: event.metaKey,
                    });
                  }}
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
                      onSetSelectedWithAnchor(new Set([entry.path]), entry.path);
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
                      checked={isSelected}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectEntry(entry.path, {
                          shiftKey: event.shiftKey,
                          ctrlKey: event.ctrlKey,
                          metaKey: event.metaKey,
                          fromCheckbox: true,
                        });
                      }}
                      onChange={() => undefined}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="file-name"
                      title={entry.displayName}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectEntry(entry.path, {
                          shiftKey: event.shiftKey,
                          ctrlKey: event.ctrlKey,
                          metaKey: event.metaKey,
                        });
                      }}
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
                          onClick={(event) => {
                            event.stopPropagation();
                            onViewReadOnly(entry);
                          }}
                        >
                          View
                        </button>
                        <button
                          type="button"
                          disabled={!canMutate || hasEditor}
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenInMonaco(entry);
                          }}
                        >
                          Edit in Monaco
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onShowProperties(entry);
                      }}
                    >
                      Properties
                    </button>
                  </td>
                </tr>
              );
            })}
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
