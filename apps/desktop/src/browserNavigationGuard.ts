function resolveKeyboardElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (typeof document !== 'undefined' && document.activeElement instanceof Element) {
    return document.activeElement;
  }
  return null;
}

function isAltGraph(event: KeyboardEvent): boolean {
  return typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');
}

function isReloadKeyR(event: KeyboardEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !isAltGraph(event) &&
    (event.key.toLowerCase() === 'r' || event.code === 'KeyR')
  );
}

export function isTerminalKeyboardTarget(target: EventTarget | null): boolean {
  const el = resolveKeyboardElement(target);
  return Boolean(el?.closest('.xterm, .xterm-helper-textarea'));
}

export function isMonacoKeyboardTarget(target: EventTarget | null): boolean {
  const el = resolveKeyboardElement(target);
  return Boolean(el?.closest('.monaco-editor, .readonly-editor-panel'));
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  const el = resolveKeyboardElement(target);
  return Boolean(
    el?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'),
  );
}

export function isBrowserReloadOrNavigationKey(event: KeyboardEvent): boolean {
  if (
    event.key === 'BrowserRefresh' ||
    event.key === 'BrowserBack' ||
    event.key === 'BrowserForward'
  ) {
    return true;
  }
  if (event.key === 'F5' && !event.altKey && !event.metaKey) {
    return true;
  }
  if (isReloadKeyR(event)) {
    return true;
  }
  if (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
  ) {
    return true;
  }
  return false;
}

export function isSftpRefreshShortcut(event: KeyboardEvent): boolean {
  if (isTerminalKeyboardTarget(event.target) || isMonacoKeyboardTarget(event.target)) {
    return false;
  }
  if (
    event.key === 'F5' &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey
  ) {
    return true;
  }
  if (!event.shiftKey && isReloadKeyR(event) && !isEditableKeyboardTarget(event.target)) {
    return true;
  }
  return false;
}
