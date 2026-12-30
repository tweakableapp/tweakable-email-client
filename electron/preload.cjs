// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// electron/preload.cjs - THIS APP's own preload (malleable).
//
// Runs with contextIsolation + sandbox, so the renderer only ever sees what
// this file explicitly bridges. The app owns its whole wiring: the core injects
// nothing into the page, and this bridge (`window.tweakable`) talks only to the
// APP's OWN main process (electron/main.cjs), which relays to the core where
// needed. The app front-end mostly talks to its own backend over HTTP (its real
// capability surface); this is for the few things the renderer wants from its
// own main process: the custom titlebar (window controls + Assistant summon),
// the persisted window zoom, the app's own theme (nativeTheme), an About
// channel. Grow it as the app needs - it is plain Electron IPC you fully
// control.
//
// A listener (`onX(cb)`) returns nothing, or a function: the bridge clones
// what an exposed function returns, and `ipcRenderer.on` returns the
// ipcRenderer object itself, which cannot cross (the page then throws
// "An object could not be cloned").
//==============================================================================

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * Main-process events for the mail views (electron/email-client.cjs: the
 * message frame's bridges + the compose window), by short name.
 */
const MAIL_EVENTS = new Set([
  'find',
  'ctrl-wheel',
  'frame-context-menu',
  'link-hover',
  'print',
  'tray-unavailable',
  'compose-prefill',
  'compose-close-requested',
]);

/**
 * The app's display name (from tweakable.json), read synchronously for the
 * titlebar.
 */
const appName = ipcRenderer.sendSync('app:get-name');
/**
 * The app icon (a small PNG data URL, '' when none), read synchronously so the
 * titlebar paints it with the name.
 */
const appIcon = ipcRenderer.sendSync('app:get-icon') || '';
/**
 * The icon's inner shape alone (a white-on-transparent PNG data URL, '' when
 * the app has none), which the titlebar paints in its text color; read
 * synchronously like the icon.
 */
const appGlyph = ipcRenderer.sendSync('app:get-glyph') || '';
/**
 * App + running-core versions, read synchronously so the titlebar paints them
 * with the name.
 */
const versions = ipcRenderer.sendSync('app:get-versions') || {};
/**
 * The licensing badge for the titlebar, read synchronously so it paints with
 * the name; refreshed live via onLicense. '' when the app is free/registered
 * (no pill).
 */
const licenseTag = ipcRenderer.sendSync('app:get-license') || '';

contextBridge.exposeInMainWorld('tweakable', {
  core: { stack: 'desktop/electron' },
  // The OS platform, so the titlebar can defer to the native macOS
  // traffic-light buttons (hide its own window controls + inset its content to
  // clear them).
  platform: process.platform,
  appName,
  appIcon,
  appGlyph,
  // Versions for the titlebar: the app's own (manifest - this copy's number),
  // the running core's (via the core) and the official version the app is
  // based on (via the core; it may arrive later, through onVersions).
  appVersion: versions.app || '',
  coreVersion: versions.core || '',
  officialVersion: versions.official || '',
  // The same three, read again now (the official one may have arrived since
  // the preload ran).
  readVersions: () => ipcRenderer.sendSync('app:get-versions') || {},
  // Live version updates: a dev-runtime HMR apply changes the app version
  // WITHOUT reloading the page, so the static appVersion above would lag until
  // the next relaunch. The main process pushes the fresh versions ({ app,
  // core, official }) here after such an apply (and when the core tells the
  // official version); the titlebar re-renders its version line.
  onVersions: (cb) => {
    ipcRenderer.on('app:versions', (_e, v) => cb(v || {}));
  },
  // Licensing badge for the titlebar: the initial value + live updates from the
  // core (a serial entered in the assistant clears the trial pill without a
  // relaunch). '' means show no pill.
  license: licenseTag,
  onLicense: (cb) => {
    ipcRenderer.on('app:license', (_e, v) => cb(v || ''));
  },
  // Files the user opened WITH this app ("Open with" / this app as the default
  // for a file type): cb(paths) gets their absolute paths - those the app was
  // launched with, then any opened while it runs. Call it once at startup; it
  // returns an unsubscribe function. The page cannot read local files itself:
  // hand the paths to the backend, which can.
  onOpenFiles: (cb) => {
    const handler = (_e, paths) => cb(Array.isArray(paths) ? paths : []);
    ipcRenderer.on('app:open-files', handler);
    void ipcRenderer.invoke('app:open-files-listen').then((queued) => {
      if (Array.isArray(queued) && queued.length) cb(queued);
    });
    return () => ipcRenderer.removeListener('app:open-files', handler);
  },
  // Links opened with this app (a `mailto:` link when it is the user's default
  // email app - `urlSchemes` in tweakable.json): `cb(links)` gets those the app
  // was launched with, then any clicked while it runs. The page parses them.
  onOpenUrls: (cb) => {
    const handler = (_e, urls) => cb(Array.isArray(urls) ? urls : []);
    ipcRenderer.on('app:open-urls', handler);
    void ipcRenderer.invoke('app:open-urls-listen').then((queued) => {
      if (Array.isArray(queued) && queued.length) cb(queued);
    });
    return () => ipcRenderer.removeListener('app:open-urls', handler);
  },
  // Whether this app is the user's default for `<scheme>:` links (action
  // 'status'), or make it so ('set'): resolves to { state: 'default' |
  // 'not-default' | 'unavailable', reason?, opened? } - `opened` = Windows'
  // own Default apps page was opened for the user to pick the app there.
  defaultHandler: (scheme, action) => ipcRenderer.invoke('app:default-handler', scheme, action),
  // About: what the app can say about itself (manifest + its own runtime
  // versions).
  info: () => ipcRenderer.invoke('app:info'),
  // The app's language ('en', 'fr', 'de', 'es', 'ja'), for the native strings
  // the main process draws (tray menu, application menu, recovery dialog). Call
  // it at load and whenever the language changes.
  setLang: (lang) => ipcRenderer.send('app:lang', String(lang)),
  // Open an http(s) page in the user's browser (never inside the app window):
  // resolves to false if it could not be.
  openUrl: (url) => ipcRenderer.invoke('shell:open-url', url),
  // Frameless-window controls + persisted window zoom for the app's own
  // titlebar/pages.
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('win:toggle-maximize'),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
    onMaximized: (cb) => {
      ipcRenderer.on('win:maximized', (_e, m) => cb(Boolean(m)));
    },
    close: () => ipcRenderer.invoke('win:close'),
    // Window zoom (a persisted factor applied to the whole window;
    // Ctrl/Cmd+wheel drives it).
    getZoom: () => ipcRenderer.invoke('win:zoom-get'),
    zoomBy: (delta) => ipcRenderer.invoke('win:zoom-by', delta),
    setZoom: (factor) => ipcRenderer.invoke('win:zoom-set', factor),
    resetZoom: () => ipcRenderer.invoke('win:zoom-reset'),
    onZoom: (cb) => {
      ipcRenderer.on('win:zoom', (_e, z) => cb(Number(z)));
    },
    // Whether the titlebar shows its zoom control (a persisted app pref).
    // Ctrl/Cmd+wheel zoom works either way; this only toggles the on-screen - /
    // % / + buttons.
    getZoomControl: () => ipcRenderer.invoke('win:zoom-control-get'),
    setZoomControl: (v) => ipcRenderer.invoke('win:zoom-control-set', v),
    // Whether the titlebar shows the app's own version / the Tweakable versions
    // (official + Core): two persisted app prefs.
    getAppVersionShown: () => ipcRenderer.invoke('win:app-version-shown-get'),
    setAppVersionShown: (v) => ipcRenderer.invoke('win:app-version-shown-set', v),
    getTweakableVersionsShown: () => ipcRenderer.invoke('win:tweakable-versions-shown-get'),
    setTweakableVersionsShown: (v) => ipcRenderer.invoke('win:tweakable-versions-shown-set', v),
  },
  // The mail app's own main-process services (src/lib/client/backend.ts ->
  // mailBridge(); electron/email-client.cjs).
  email: {
    // Subscribe to a main-process event (see MAIL_EVENTS); returns the
    // unsubscribe function.
    on: (name, cb) => {
      if (!MAIL_EVENTS.has(name)) return () => {};
      const handler = (_e, payload) => cb(payload);
      ipcRenderer.on(`email:${name}`, handler);
      return () => ipcRenderer.removeListener(`email:${name}`, handler);
    },
    // The compose window: open (or focus) it with an optional prefill; the
    // compose page takes its prefill once on mount, and closes itself past its
    // own "discard?" guard.
    openCompose: (prefill) => ipcRenderer.invoke('email:compose-open', prefill ?? null),
    takeComposePrefill: () => ipcRenderer.invoke('email:compose-take-prefill'),
    closeCompose: () => ipcRenderer.invoke('email:compose-close'),
    composeCloseCancelled: () => ipcRenderer.invoke('email:compose-close-cancelled'),
    // Native dialogs - they return PATHS (or null when cancelled); the backend
    // does the file I/O.
    saveDialog: (opts) => ipcRenderer.invoke('email:dialog-save', opts ?? {}),
    folderDialog: () => ipcRenderer.invoke('email:dialog-folder'),
    openFileDialog: (opts) => ipcRenderer.invoke('email:dialog-open-file', opts ?? {}),
    openFilesDialog: (opts) => ipcRenderer.invoke('email:dialog-open-files', opts ?? {}),
    pickAttachments: () => ipcRenderer.invoke('email:pick-attachments'),
    // The paths of files dropped on the page (a page only gets File objects);
    // a file with none (not from the disk) is left out.
    pathsForFiles: (files) =>
      Array.from(files ?? [], (f) => webUtils.getPathForFile(f)).filter(Boolean),
    // The unread-mail tray icon: { show, steady }.
    setUnreadTray: (opts) => ipcRenderer.invoke('email:set-unread-tray', opts ?? {}),
    // After the vault was unlocked / created: cache its key in the OS keyring
    // (safeStorage).
    cacheVaultKey: () => ipcRenderer.invoke('email:cache-vault-key'),
    // Print a message: `html` = the complete print document
    // (src/lib/client/printMessage.ts), printed from a hidden script-free
    // window via the system dialog - or, with no printer installed, saved as a
    // PDF (`name` = its default file name, the subject). -> { ok } | { ok:
    // false, reason }.
    print: (html, name) =>
      ipcRenderer.invoke('email:print', { html: String(html ?? ''), name: String(name ?? '') }),
  },
  // The app's global shortcuts (electron/global-shortcuts.cjs): keys that work
  // from anywhere. get / set / suspend / confirm resolve to { shortcuts: [{ id,
  // label, key, defaultKey, status, systemKey }], system, waylandFallback };
  // onChange receives that state again when it changes later (under Wayland
  // the desktop answers after a while); confirm asks the desktop to hold the
  // keys it does not hold yet; configure opens the system's keyboard settings
  // when the desktop offers it; onPressed receives the id of a pressed
  // shortcut. onChange / onPressed return an unsubscribe function.
  shortcuts: {
    get: () => ipcRenderer.invoke('shortcuts:get'),
    set: (id, accel) => ipcRenderer.invoke('shortcuts:set', id, accel),
    suspend: (on) => ipcRenderer.invoke('shortcuts:suspend', !!on),
    confirm: () => ipcRenderer.invoke('shortcuts:confirm'),
    configure: () => ipcRenderer.invoke('shortcuts:configure'),
    onChange: (cb) => {
      const handler = (_e, state) => cb(state);
      ipcRenderer.on('shortcuts:changed', handler);
      return () => ipcRenderer.removeListener('shortcuts:changed', handler);
    },
    onPressed: (cb) => {
      const handler = (_e, id) => cb(String(id));
      ipcRenderer.on('shortcuts:pressed', handler);
      return () => ipcRenderer.removeListener('shortcuts:pressed', handler);
    },
  },
  // The app's own theme (system | light | dark), backed by nativeTheme in the
  // main process so the renderer's prefers-color-scheme follows it live.
  theme: {
    get: () => ipcRenderer.invoke('theme:get'),
    set: (next) => ipcRenderer.invoke('theme:set', next),
  },
  // App lifecycle signals from the main process. onReloading fires when an
  // apply starts (the core signals it the moment the user confirms, before the
  // rebuild) and when the main process reloads the page in place - the UI shows
  // a loading overlay so the window feels like it stays put (it does) rather
  // than closing and reopening. onApplyAborted fires if that apply then FAILS
  // (build error, no reload) so the UI clears the overlay again. On success the
  // page reload clears it (a fresh page mounts without it).
  lifecycle: {
    onReloading: (cb) => {
      ipcRenderer.on('app:reloading', () => cb());
    },
    onApplyAborted: (cb) => {
      ipcRenderer.on('app:apply-aborted', () => cb());
    },
  },
  // The human-approval gate's pending-review count, fed by the core (it owns
  // the git history
  // + apply gate). The titlebar shows a "changes to review" indicator when it
  //   is > 0. get for
  // the initial value on mount, onPending for live updates.
  review: {
    getPending: () => ipcRenderer.invoke('review:pending-get'),
    onPending: (cb) => {
      ipcRenderer.on('app:pending', (_e, count) => cb(Number(count) || 0));
    },
    // Whether the assistant is mid-turn: the titlebar pill goes inert while
    // true (the pending set is incomplete until the turn ends). get for mount,
    // on for live pushes.
    getBusy: () => ipcRenderer.invoke('review:busy-get'),
    onBusy: (cb) => {
      ipcRenderer.on('app:busy', (_e, busy) => cb(!!busy));
    },
    // Open the assistant AND its Review-changes panel (the review UI lives in
    // the assistant).
    open: () => ipcRenderer.invoke('review:open'),
  },
  // The titlebar's Assistant button: main.cjs relays this to the Tweakable
  // core, which shows the assistant window over the app. NEVER remove the
  // button that calls this.
  assistant: {
    // Optional `draft`: text to pre-fill in the assistant's message box (e.g. a
    // suggested request the user clicked). It is only placed there - the user
    // reviews it and presses Send.
    summon: (draft) =>
      ipcRenderer.invoke('assistant:summon', typeof draft === 'string' ? draft : undefined),
    // The titlebar's trial pill: show the assistant AND open its Settings >
    // License section (where a serial is entered), so registering is one click
    // away rather than two.
    summonLicense: () => ipcRenderer.invoke('assistant:summon-license'),
    // Show the assistant AND open its own Settings, on `section` when given
    // (e.g. 'ai' = the AI provider / sign-in; omit it for the first section).
    // For links such as the app's help.
    openSettings: (section) =>
      ipcRenderer.invoke(
        'assistant:open-settings',
        typeof section === 'string' ? section : undefined,
      ),
    // Tell the Assistant what the user is looking at right now, as a short
    // plain sentence (e.g. 'The player is in room 3, "The high ledge"'). The
    // core adds it to each request the user sends, so one that does not say
    // where ("change this one") is understood. Call it whenever it changes; ''
    // clears it.
    setContext: (text) =>
      ipcRenderer.send('assistant:context', typeof text === 'string' ? text : ''),
  },
  // Recovery: the app's error boundary (its recovery card) reports a fatal
  // render error here so the main process prints it on the output the core
  // watches. The card does Reload + assistant summon directly (location.reload
  // / assistant.summon above).
  recovery: {
    report: (info) => ipcRenderer.invoke('app:report-error', info),
    // Signal that the app has mounted/hydrated, so the main process's Layer 2
    // "never became ready" watchdog (electron/main.cjs) knows the page actually
    // came up. Fire-and-forget.
    ready: () => ipcRenderer.send('app:ready'),
  },
  // Fire an OS desktop notification from the app's own main process.
  notify: (opts) => ipcRenderer.invoke('notify:show', opts),
});
