import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

function fail(message) {
  throw new Error(message);
}

function matching(text, start, open, close) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '"') {
      quote = character;
      continue;
    }
    if (character === open) depth += 1;
    if (character === close && --depth === 0) return index;
  }
  fail(`unbalanced ${open}${close} in command source`);
}

export function commandDefinitions(source) {
  const commands = [];
  const marker = /#\[tauri::command\]/g;
  for (const match of source.matchAll(marker)) {
    const tail = source.slice(match.index + match[0].length);
    const declaration = /pub\s+(?:async\s+)?fn\s+([a-z0-9_]+)/.exec(tail);
    if (!declaration) fail('Tauri command attribute is not followed by a public function');
    const declarationStart = match.index + match[0].length + declaration.index;
    const parametersStart = source.indexOf('(', declarationStart);
    const parametersEnd = matching(source, parametersStart, '(', ')');
    const bodyStart = source.indexOf('{', parametersEnd);
    if (bodyStart === -1) fail(`${declaration[1]} command body is missing`);
    const bodyEnd = matching(source, bodyStart, '{', '}');
    commands.push({
      name: declaration[1],
      parameters: source.slice(parametersStart + 1, parametersEnd),
      body: source.slice(bodyStart + 1, bodyEnd),
    });
  }
  return commands;
}

const EDITOR_WINDOW_COMMAND_PERMISSIONS = new Set([
  'allow-detached-editor-ready',
  'allow-dispatch-detached-editor-intent',
]);
const EDITOR_WINDOW_ALLOWED_BASE_PERMISSIONS = new Set([
  'core:event:allow-listen',
  'core:event:allow-unlisten',
  'clipboard-manager:allow-read-text',
  'clipboard-manager:allow-write-text',
]);

export function verifyLifecycleSourceText({
  commandsSource,
  mainSource,
  buildSource,
  capability,
  editorCapability = null,
  lifecycleSource,
  updaterSources,
  installationSource,
}) {
  const commands = commandDefinitions(commandsSource);
  if (commands.length === 0) fail('no Tauri commands were found');
  const names = commands.map(({ name }) => name);
  if (new Set(names).size !== names.length) fail('Tauri command names must be unique');

  for (const { name, parameters, body } of commands) {
    const compactParameters = parameters.replace(/\s+/g, '');
    if (!compactParameters.includes("lifecycle:State<'_,LifecycleCoordinator>"))
      fail(`${name} must receive the native lifecycle coordinator`);
    const compactBody = body.trimStart();
    if (!compactBody.startsWith('let _permit = lifecycle.admit()?;'))
      fail(`${name} must acquire its lifecycle permit as its first statement`);
    if ((body.match(/lifecycle\.admit\(\)\?/g) ?? []).length !== 1)
      fail(`${name} must acquire exactly one lifecycle permit`);
    if (/drop\s*\(\s*_permit\s*\)/.test(body))
      fail(`${name} must retain its lifecycle permit for the complete invocation`);
  }

  if (!Array.isArray(capability?.windows) || capability.windows.length !== 1 || capability.windows[0] !== 'main') {
    fail('main capability must target strictly the main window');
  }
  const editorPermissions = Array.isArray(editorCapability?.permissions) ? editorCapability.permissions : [];
  if (editorCapability !== null) {
    if (
      !Array.isArray(editorCapability.windows) ||
      editorCapability.windows.length !== 1 ||
      editorCapability.windows[0] !== 'editor'
    ) {
      fail('editor-window capability must target strictly the editor window');
    }
    if (new Set(editorPermissions).size !== editorPermissions.length) {
      fail('editor-window capability permissions must not be duplicated');
    }
    for (const permission of editorPermissions) {
      if (
        !EDITOR_WINDOW_COMMAND_PERMISSIONS.has(permission) &&
        !EDITOR_WINDOW_ALLOWED_BASE_PERMISSIONS.has(permission)
      ) {
        fail(`editor-window capability permission is outside the reviewed allowlist: ${permission}`);
      }
    }
    for (const required of EDITOR_WINDOW_COMMAND_PERMISSIONS) {
      if (!editorPermissions.includes(required)) {
        fail(`editor-window capability is missing ${required}`);
      }
    }
  }

  for (const name of names) {
    if ((mainSource.match(new RegExp(`commands::${name}\\b`, 'g')) ?? []).length !== 1)
      fail(`${name} must be registered exactly once in the Tauri invoke handler`);
    if ((buildSource.match(new RegExp(`"${name}"`, 'g')) ?? []).length !== 1)
      fail(`${name} must be registered exactly once in the Tauri app manifest`);
    const permission = `allow-${name.replaceAll('_', '-')}`;
    const mainMatches = capability.permissions.filter((value) => value === permission).length;
    const editorMatches = editorPermissions.filter((value) => value === permission).length;
    if (EDITOR_WINDOW_COMMAND_PERMISSIONS.has(permission)) {
      if (mainMatches !== 0 || editorMatches !== 1) {
        fail(`${name} must be granted exclusively to the editor window`);
      }
    } else if (mainMatches !== 1 || editorMatches !== 0) {
      fail(`${name} must have exactly one matching custom capability permission`);
    }
  }

  const allPermissions = [...capability.permissions, ...editorPermissions];
  const lifecycleWords = /(lifecycle|seal|drain|shutdown|quiesc|exit)/i;
  if (names.some((name) => lifecycleWords.test(name)))
    fail('renderer lifecycle-control commands are forbidden');
  if (allPermissions.some((permission) => lifecycleWords.test(permission)))
    fail('renderer lifecycle-control permissions are forbidden');
  for (const prefix of ['updater:', 'process:', 'shell:', 'fs:', 'core:window:', 'core:webview:', 'core:event:allow-emit']) {
    if (allPermissions.some((permission) => permission.startsWith(prefix)))
      fail(`generic ${prefix} renderer permissions are forbidden`);
  }

  for (const fragment of [
    'Running',
    'Sealed',
    'Exclusive',
    'Quiesced',
    'checked_add(1)',
    'checked_sub(1)',
    'Duration::from_secs(60)',
    'tokio::time::timeout_at(deadline, notified)',
    'seal_and_drain_others',
    'state.active == 1',
    'UBGOps is closing. Restart the application to continue.',
  ]) {
    if (!lifecycleSource.includes(fragment)) fail(`lifecycle policy is missing ${fragment}`);
  }
  const cleanupOrder = [
    '.seal_and_drain()',
    '.shutdown_updates()',
    '.shutdown_application()',
    '.revoke_local_grants()',
    '.finalize_logging()',
  ];
  let previous = -1;
  for (const fragment of cleanupOrder) {
    const index = lifecycleSource.indexOf(fragment, previous + 1);
    if (index === -1) fail(`exit cleanup order is missing ${fragment}`);
    previous = index;
  }
  if (!mainSource.includes('api.prevent_exit();') || !mainSource.includes('tauri::async_runtime::spawn'))
    fail('normal exit must be prevented before asynchronous cleanup starts');
  if (mainSource.includes('tauri::async_runtime::block_on'))
    fail('the Tauri event-loop callback must not block on cleanup');

  const updaterText = updaterSources.join('\n');
  for (const forbidden of ['download_and_install', '.install(', 'Update::download']) {
    if (updaterText.includes(forbidden)) fail(`runtime updater source must not contain ${forbidden}`);
  }
  for (const fragment of ['.restart_after_install(false)', '.on_before_exit(|| {})']) {
    if (!updaterText.includes(fragment)) fail(`updater builder policy is missing ${fragment}`);
  }

  const install = commands.find(({ name }) => name === 'install_verified_update');
  if (!install) fail('install_verified_update command is missing');
  const installParameters = install.parameters.replace(/\s+/g, '');
  if ((installParameters.match(/verified_artifact_id:VerifiedArtifactId/g) ?? []).length !== 1)
    fail('install_verified_update must accept exactly one VerifiedArtifactId authority');
  for (const forbidden of [
    'UpdateAnnouncementId', 'Vec<u8>', 'String', 'Url', 'Path', 'signature', 'version:',
    'target:', 'restart', 'argument',
  ]) {
    if (installParameters.includes(forbidden))
      fail(`install_verified_update renderer authority must not contain ${forbidden}`);
  }
  const installOrder = [
    '.validate_install(verified_artifact_id)',
    '.seal_and_drain_others()',
    '.consume_install(verified_artifact_id)',
    'update_install::finish_install',
  ];
  let installPrevious = -1;
  for (const fragment of installOrder) {
    const index = install.body.indexOf(fragment, installPrevious + 1);
    if (index === -1) fail(`install command order is missing ${fragment}`);
    installPrevious = index;
  }
  if (install.body.includes('shutdown_updates') || install.body.includes('UpdateService::shutdown'))
    fail('install command must not shut down UpdateService before authority consumption');

  if ((installationSource.match(/\.install\s*\(/g) ?? []).length !== 1)
    fail('dedicated installer module must contain exactly one production .install call');
  for (const forbidden of ['download_and_install', 'Update::download']) {
    if (installationSource.includes(forbidden))
      fail(`dedicated installer module must not contain ${forbidden}`);
  }
  for (const fragment of [
    '#[cfg(all(windows, any(target_arch = "x86_64", target_arch = "aarch64")))]',
    'spawn_blocking',
    'installation_supported',
  ]) {
    if (!installationSource.includes(fragment)) fail(`installer policy is missing ${fragment}`);
  }
  const installCleanupOrder = [
    'steps.shutdown_application().await?',
    'steps.revoke_local_grants()?',
    'steps.finalize_logging()?',
    'steps.invoke_installer(authority).await',
  ];
  let cleanupPrevious = -1;
  for (const fragment of installCleanupOrder) {
    const index = installationSource.indexOf(fragment, cleanupPrevious + 1);
    if (index === -1) fail(`install cleanup order is missing ${fragment}`);
    cleanupPrevious = index;
  }
  return { commandCount: commands.length };
}

export async function verifyLifecycleSource(root) {
  const desktop = join(root, 'apps/desktop/src-tauri');
  const [
    commandsSource,
    mainSource,
    buildSource,
    capabilityText,
    editorCapabilityText,
    lifecycleSource,
    updates,
    download,
    installation,
  ] = await Promise.all([
    readFile(join(desktop, 'src/commands.rs'), 'utf8'),
    readFile(join(desktop, 'src/main.rs'), 'utf8'),
    readFile(join(desktop, 'build.rs'), 'utf8'),
    readFile(join(desktop, 'capabilities/main.json'), 'utf8'),
    readFile(join(desktop, 'capabilities/editor-window.json'), 'utf8'),
    readFile(join(desktop, 'src/lifecycle.rs'), 'utf8'),
    readFile(join(desktop, 'src/updates.rs'), 'utf8'),
    readFile(join(desktop, 'src/update_download.rs'), 'utf8'),
    readFile(join(desktop, 'src/update_install.rs'), 'utf8'),
  ]);
  return verifyLifecycleSourceText({
    commandsSource,
    mainSource,
    buildSource,
    capability: JSON.parse(capabilityText),
    editorCapability: JSON.parse(editorCapabilityText),
    lifecycleSource,
    updaterSources: [updates, download],
    installationSource: installation,
  });
}
