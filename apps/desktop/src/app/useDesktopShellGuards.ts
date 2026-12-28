import { useEffect } from 'react';
import { isBrowserReloadOrNavigationKey } from '../browserNavigationGuard';

export function useDesktopShellGuards({
  onTogglePalette,
}: {
  onTogglePalette: () => void;
}) {
  useEffect(() => {
    const suppressNativeContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          'input, textarea, [contenteditable="true"], [contenteditable=""], .monaco-editor',
        )
      ) {
        return;
      }
      event.preventDefault();
    };
    document.addEventListener('contextmenu', suppressNativeContextMenu);
    return () => {
      document.removeEventListener('contextmenu', suppressNativeContextMenu);
    };
  }, []);

  useEffect(() => {
    const handleGlobalKey = (event: KeyboardEvent) => {
      if (isBrowserReloadOrNavigationKey(event)) {
        event.preventDefault();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        onTogglePalette();
      }
    };
    window.addEventListener('keydown', handleGlobalKey, true);
    return () => window.removeEventListener('keydown', handleGlobalKey, true);
  }, [onTogglePalette]);
}
