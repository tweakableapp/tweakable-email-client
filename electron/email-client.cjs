// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// electron/email-client.cjs - the email client's own main-process pieces, wired
// into main.cjs:
//   - the vault key cache (the OS keyring, via Electron safeStorage) and its
//     hand-over to each freshly started backend;
//   - the message plumbing of a window: the sealed message frame's links,
//     hovered URL, image / link menu, Ctrl/Cmd+F, Ctrl/Cmd+P and Ctrl+wheel,
//     bridged to the page;
//   - printing a message (a hidden, script-free window + the system print
//     dialog);
//   - the compose window ("New message" / Reply / Forward / Continue a draft);
//   - the native file dialogs (each remembers its last folder);
//   - the unread-mail tray icon (electron/unread-tray.cjs).
//
// Plain CommonJS, like main.cjs. main.cjs creates the pieces once its
// preferences are read (createEmailClient), adds backendEnv() to the backend's
// environment, calls onBackendUp() each time a backend is healthy,
// setupMainWindow() on its window, registerIpc() with its own IPC, applyZoom()
// and setLang() from its own, and destroy() when the app quits.
//==============================================================================

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
} = require('electron');
/**
 * The "you have unread mail" tray icon (only there while something is unread) -
 * see the module.
 */
const { createUnreadTray, TRAY_ICON } = require('./unread-tray.cjs');

/**
 * The email client's main-process pieces. From main.cjs: its preferences
 * (`prefs` / `savePrefs`: app-prefs.json, where the dialogs remember their
 * folders), its translator `t(en, fr, de, es, ja)` and `quitLabel()`, the app's
 * name / icon path / dist root, and getters + helpers for its window and
 * backend (`getMainWindow`, `getBackendPort`, `backendUrl`, `currentZoom`,
 * `forwardPageConsole`, `snapOnResizeSettled`, `showWindow`, `summonMarker`,
 * `isQuitting`).
 */
function createEmailClient({
  prefs,
  savePrefs,
  t,
  quitLabel,
  appName,
  appIcon,
  distRoot,
  getMainWindow,
  getBackendPort,
  backendUrl,
  currentZoom,
  forwardPageConsole,
  snapOnResizeSettled,
  showWindow,
  summonMarker,
  isQuitting,
}) {
  const mainWindow = () => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  // --- the vault key cache (OS keyring, via Electron safeStorage) ------------
  // The backend's credential vault derives its key from the user's master
  // password (src/lib/server/vault/vault.ts). So that later launches unlock
  // silently, this process keeps the key ENCRYPTED with safeStorage (Keychain /
  // DPAPI / KWallet / GNOME keyring) in this copy's own userData folder - never
  // in the app folder (which travels with the app) - and hands it to each
  // freshly started backend over its main-process-only endpoint. Only with a
  // real OS backend: on a Linux without a keyring safeStorage falls back to a
  // fixed obfuscation key ("basic_text"), and the key is then not cached - the
  // master password is asked at each launch instead.

  // A per-launch secret shared with the backend (EMAIL_MAIN_TOKEN in its
  // environment): it guards the backend's main-process-only endpoint
  // (/api/internal/vault-key - the vault key hand-over). Nothing else knows it.
  const MAIN_TOKEN = crypto.randomBytes(24).toString('hex');

  function vaultKeyFile() {
    return path.join(app.getPath('userData'), 'vault-key.bin');
  }

  function realKeyring() {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      if (
        process.platform === 'linux' &&
        safeStorage.getSelectedStorageBackend() === 'basic_text'
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function backendRequest(method, urlPath, body) {
    return new Promise((resolve) => {
      const data = body ? JSON.stringify(body) : null;
      const req = http.request(
        {
          host: '127.0.0.1',
          port: getBackendPort(),
          path: urlPath,
          method,
          timeout: 5000,
          headers: {
            'x-main-token': MAIN_TOKEN,
            ...(data
              ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
              : {}),
          },
        },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            try {
              resolve(JSON.parse(text));
            } catch {
              resolve(null);
            }
          });
        },
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      if (data) req.write(data);
      req.end();
    });
  }

  // A fresh backend starts locked: unlock it from the cached key, so the page
  // never sees it locked (and never asks for the master password) when the key
  // is known.
  async function pushCachedVaultKey() {
    let key;
    try {
      if (!fs.existsSync(vaultKeyFile()) || !realKeyring()) return;
      key = safeStorage.decryptString(fs.readFileSync(vaultKeyFile()));
    } catch (err) {
      console.warn('[app] vault: the cached key could not be read:', err && err.message);
      return;
    }
    const res = await backendRequest('POST', '/api/internal/vault-key', { key });
    if (res && res.ok === false) {
      // Stale (another vault, or the master password changed): drop it - the
      // page will ask.
      console.log('[app] vault: the cached key does not match this vault - dropped');
      try {
        fs.rmSync(vaultKeyFile(), { force: true });
      } catch {
        /* best effort */
      }
    }
  }

  // After an unlock / a first master password, the page asks us to cache the
  // key.
  async function cacheVaultKey() {
    if (!realKeyring()) {
      console.log('[app] vault: no OS keyring available - the key is not cached');
      return false;
    }
    const res = await backendRequest('GET', '/api/internal/vault-key');
    if (!res || typeof res.key !== 'string') return false;
    try {
      fs.mkdirSync(path.dirname(vaultKeyFile()), { recursive: true });
      fs.writeFileSync(vaultKeyFile(), safeStorage.encryptString(res.key));
      console.log('[app] vault: key cached in the OS keyring');
      return true;
    } catch (err) {
      console.warn('[app] vault: could not cache the key:', err && err.message);
      return false;
    }
  }

  // --- the unread-mail tray icon ---------------------------------------------
  // NO tray entry while everything is read; the mail icon appears while there
  // is unread mail (or an unread feed item) and goes away once it is all read.
  // The page drives it (window.tweakable.email.setUnreadTray) off its unread
  // counts. Its menu: Show / Assistant / Quit.
  // Linux reports the icon's SNI status itself (steady = Active, blink =
  // NeedsAttention - Settings > General); see electron/unread-tray.cjs. The
  // core has NO tray of its own; the guaranteed way to reach the assistant is
  // the core's global shortcut, backed by the titlebar's Assistant button.
  let unreadTray = null;

  // The tray menu, in the app's language (setLang redraws it).
  function trayMenuItems() {
    return [
      {
        label: t(
          `Show ${appName}`,
          `Afficher ${appName}`,
          `${appName} anzeigen`,
          `Mostrar ${appName}`,
          `${appName}を表示`,
        ),
        click: () => showWindow(),
      },
      // Summon the Tweakable assistant (same stdout marker the titlebar button
      // uses).
      {
        label: t('Assistant', 'Assistant', 'Assistent', 'Asistente', 'アシスタント'),
        click: () => console.log(summonMarker()),
      },
      { separator: true },
      { label: quitLabel(), click: () => app.quit() },
    ];
  }

  function getUnreadTray() {
    unreadTray ??= createUnreadTray({
      id: 'tweakable-email-client-unread',
      title: appName,
      iconPath: TRAY_ICON(distRoot),
      menuItems: trayMenuItems(),
      onActivate: () => showWindow(),
      onUnavailable: () => mainWindow()?.webContents.send('email:tray-unavailable'),
      log: (line) => console.log(`[app] ${line}`),
    });
    return unreadTray;
  }

  // --- the message plumbing of a window --------------------------------------
  // What a message needs from the main process: the body renders in a sealed
  // `sandbox=""` iframe (no scripts, an opaque origin), so nothing that happens
  // inside it ever reaches the page. The main process sees it all, and bridges
  // it (preload `window.tweakable.email.on(...)`):
  //   - a clicked link navigates the frame -> cancelled here, http(s) opened in
  //     the OS browser;
  //   - the URL under the pointer (update-target-url) -> 'link-hover' (the
  //     reading pane status bar);
  //   - a right-click on an image / a link in the frame -> 'frame-context-menu'
  //     (the page's menu); elsewhere a right-click on editable text / a
  //     selection gets a native Cut/Copy/Paste menu;
  //   - Ctrl/Cmd+F wherever the focus is -> 'find' (the reading pane's find
  //     bar);
  //   - Ctrl/Cmd+P wherever the focus is (main window) -> 'print' (print the
  //     selected message);
  //   - Ctrl+wheel the page could not catch (over the frame) -> 'ctrl-wheel'
  //     with its direction only (the page knows which frame the pointer is
  //     over: message zoom over the reading pane, else window zoom).

  // The window background before the page paints: the palette the page is about
  // to use.
  function windowBackground() {
    return nativeTheme.shouldUseDarkColors ? '#1d1d20' : '#ffffff';
  }

  function webPreferences() {
    return {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The new-mail chime plays from the page when mail arrives - not after a
      // user gesture.
      autoplayPolicy: 'no-user-gesture-required',
    };
  }

  const isWebUrl = (u) => /^https?:\/\//i.test(String(u || ''));
  const isAppUrl = (u) => String(u || '').startsWith(backendUrl());

  function openExternally(url) {
    if (!isWebUrl(url)) {
      console.log(`[app] nav: blocked a non-web link (${String(url).split(':')[0]}:)`);
      return;
    }
    shell
      .openExternal(url)
      .catch((err) => console.warn('[app] nav: could not open a link:', err && err.message));
  }

  function installMailBridges(win) {
    const wc = win.webContents;
    const send = (channel, payload) => {
      if (!win.isDestroyed() && !wc.isCrashed()) wc.send(`email:${channel}`, payload);
    };
    // A link clicked inside the message frame navigates the FRAME: cancel it,
    // open http(s) links in the OS browser. The frame's own srcdoc load
    // (about:srcdoc) is let through.
    wc.on('will-frame-navigate', (e) => {
      if (e.isMainFrame) return;
      if (/^about:/i.test(e.url)) return;
      e.preventDefault();
      openExternally(e.url);
    });
    // The page itself never navigates away from the app (a dropped file, a
    // stray link).
    wc.on('will-navigate', (e) => {
      if (isAppUrl(e.url)) return;
      e.preventDefault();
      openExternally(e.url);
    });
    wc.setWindowOpenHandler(({ url }) => {
      openExternally(url);
      return { action: 'deny' };
    });
    // The URL under the pointer (only changes are sent).
    let hovered = null;
    wc.on('update-target-url', (_e, url) => {
      const next = url || null;
      if (next === hovered) return;
      hovered = next;
      send('link-hover', { url: next });
    });
    wc.on('context-menu', (_e, params) => {
      const zoom = wc.getZoomFactor() || 1;
      const inFrame = params.frame && params.frame !== wc.mainFrame;
      const imageUrl = params.mediaType === 'image' && params.srcURL ? params.srcURL : null;
      const linkUrl = params.linkURL || null;
      if (inFrame && (imageUrl || linkUrl)) {
        // params.x / y are in window DIPs: the page's CSS pixels are those
        // divided by its zoom.
        send('frame-context-menu', { x: params.x / zoom, y: params.y / zoom, imageUrl, linkUrl });
        return;
      }
      // Editable text or a selection anywhere else: the usual edit menu.
      if (params.isEditable || (params.selectionText && params.selectionText.trim())) {
        const copy = { role: 'copy', label: t('Copy', 'Copier', 'Kopieren', 'Copiar', 'コピー') };
        const template = params.isEditable
          ? [
              {
                role: 'undo',
                label: t('Undo', 'Annuler', 'Rückgängig machen', 'Deshacer', '元に戻す'),
              },
              { role: 'redo', label: t('Redo', 'Rétablir', 'Wiederholen', 'Rehacer', 'やり直す') },
              { type: 'separator' },
              { role: 'cut', label: t('Cut', 'Couper', 'Ausschneiden', 'Cortar', '切り取り') },
              copy,
              { role: 'paste', label: t('Paste', 'Coller', 'Einfügen', 'Pegar', '貼り付け') },
              { type: 'separator' },
              {
                role: 'selectAll',
                label: t(
                  'Select all',
                  'Tout sélectionner',
                  'Alles auswählen',
                  'Seleccionar todo',
                  'すべてを選択',
                ),
              },
            ]
          : [copy];
        Menu.buildFromTemplate(template).popup({ window: win });
      }
    });
    // Ctrl/Cmd+F and Ctrl/Cmd+P, whichever document has the focus (the message
    // frame included): 'find' (the reading pane's find bar) and 'print' (print
    // the selected message - the page decides whether there is one). The main
    // window only for print: the compose window keeps the key.
    const isMain = win === getMainWindow();
    wc.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown' || input.alt) return;
      const mod = process.platform === 'darwin' ? input.meta : input.control;
      if (!mod || input.shift) return;
      const key = String(input.key).toLowerCase();
      if (key === 'f') {
        e.preventDefault();
        send('find', null);
      } else if (key === 'p' && isMain) {
        e.preventDefault();
        send('print', null);
      }
    });
    // Ctrl+wheel the page did not handle itself (the page cancels its own; a
    // wheel over the sealed frame cannot be): the direction only. No pointer
    // position: on native Wayland neither the pointer's screen position nor
    // the window's is known here, so the page tracks which message frame the
    // pointer is over itself (src/lib/client/frameHover.ts).
    wc.on('zoom-changed', (_e, direction) => {
      send('ctrl-wheel', { dir: direction === 'in' ? -1 : 1 });
    });
  }

  // The native dialogs' folders: each starts in the folder last used for its
  // kind (remembered in the prefs, so across launches too): `saveDir` for
  // saving (a file, "Save all", a message as a PDF), `openDir` for picking
  // files (import, attach, open). The Downloads folder while none is
  // remembered, or when it is missing.
  const lastDir = (key) => {
    const d = prefs[key];
    try {
      if (typeof d === 'string' && d && fs.statSync(d).isDirectory()) return d;
    } catch {
      /* gone - fall back */
    }
    return app.getPath('downloads');
  };
  const rememberDir = (key, dir) => {
    if (!dir || prefs[key] === dir) return;
    prefs[key] = dir;
    savePrefs();
  };

  // --- printing a message ----------------------------------------------------
  // The page's "Print…" / Ctrl+P (`email:print`): the page builds a complete,
  // self-contained document (src/lib/client/printMessage.ts - the header + the
  // hardened body under the message CSP); it is written to a temp file and
  // loaded into a HIDDEN window with JavaScript OFF and every navigation /
  // popup refused, then the system print dialog opens on it. A temp file, not a
  // data: URL, because a message with inline images easily passes Chromium's 2
  // MB URL limit. One print at a time: a second request while the dialog is up
  // answers { ok: false, reason: 'busy' }.
  // NO printer installed: Electron's print() only fails ("No printers available
  // on the network" on macOS, "Failed to enumerate printers" on Linux) - no
  // dialog, so no "Save as PDF" either. Then the message is saved as a PDF
  // instead, through a save panel (`name` = the subject, its file name).
  // Windows always lists "Microsoft Print to PDF", so it keeps the print
  // dialog.
  let printing = false;

  async function printDocumentHtml(html, { parent, name } = {}) {
    if (printing) return { ok: false, reason: 'busy' };
    printing = true;
    let dir = null;
    let win = null;
    try {
      dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'tweakable-email-print-'));
      const file = path.join(dir, 'message.html');
      await fs.promises.writeFile(file, String(html || ''), 'utf8');
      win = new BrowserWindow({
        show: false,
        webPreferences: {
          javascript: false,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      });
      const wc = win.webContents;
      wc.on('will-navigate', (e) => e.preventDefault());
      wc.on('will-frame-navigate', (e) => {
        if (!e.isMainFrame) e.preventDefault();
      });
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      // Resolves on did-finish-load: the images (data: or the image proxy) are
      // in by then.
      await win.loadFile(file);
      const printers = await wc.getPrintersAsync().catch(() => []);
      if (printers.length === 0) return await saveAsPdf(wc, parent, name);
      return await new Promise((resolve) => {
        wc.print({ silent: false, printBackground: false }, (success, reason) =>
          resolve(success ? { ok: true } : { ok: false, reason: String(reason || 'failed') }),
        );
      });
    } catch (err) {
      console.warn('[app] print failed:', err && err.message);
      return { ok: false, reason: String((err && err.message) || err) };
    } finally {
      printing = false;
      if (win && !win.isDestroyed()) win.destroy();
      if (dir) fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // The no-printer fallback of printDocumentHtml: the save panel (parented on
  // the window that asked, its title saying why it opened), then the loaded
  // print document as a PDF.
  async function saveAsPdf(wc, parent, name) {
    const why = t(
      'No printer is installed: save the message as a PDF',
      "Aucune imprimante n'est installée : enregistrer le message en PDF",
      'Kein Drucker installiert: Nachricht als PDF speichern',
      'No hay ninguna impresora instalada: guarda el mensaje como PDF',
      'プリンターがインストールされていません：メッセージをPDFとして保存してください',
    );
    const r = await dialog.showSaveDialog(parent && !parent.isDestroyed() ? parent : undefined, {
      title: why,
      message: why, // macOS shows the message, not the title
      defaultPath: path.join(lastDir('saveDir'), `${pdfBaseName(name)}.pdf`),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, reason: 'cancelled' };
    const target = /\.pdf$/i.test(r.filePath) ? r.filePath : `${r.filePath}.pdf`;
    const pdf = await wc.printToPDF({ printBackground: false });
    await fs.promises.writeFile(target, pdf);
    rememberDir('saveDir', path.dirname(target));
    return { ok: true };
  }

  // A file name from a subject: no path separators or characters Windows
  // refuses, no control characters, not too long; the subject-less fallback in
  // the app's language.
  function pdfBaseName(subject) {
    const clean = String(subject || '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f/\\:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '')
      .slice(0, 100)
      .trim();
    return clean || t('Message', 'Message', 'Nachricht', 'Mensaje', 'メッセージ');
  }

  // --- the compose window ("New message" / Reply / Forward / Continue a draft)
  // A separate frameless window loading the /compose route (it wears the same
  // titlebar). The page asks for it with a PREFILL (a draft being continued, a
  // reply / forward context - its shape is owned by the compose page; this
  // process only stows and forwards it): a fresh window takes it once on mount
  // (email:compose-take-prefill), an open one gets it live
  // (email:compose-prefill).
  // Closing it is guarded by the page (an unsent message asks "discard?"): a
  // close is held here and the page answers - email:compose-close tells us to
  // really close.
  let composeWindow = null;
  let composePrefill = null;

  // The compose window's neutral OS title (taskbar / Alt-Tab), in the app's
  // language (setLang retitles an open window).
  function composeTitle() {
    return t(
      `${appName} - Message`,
      `${appName} - Message`,
      `${appName} - Nachricht`,
      `${appName} - Mensaje`,
      `${appName}：メッセージ`,
    );
  }
  let composeCloseApproved = false;
  let closeMainAfterCompose = false;

  function requestComposeClose() {
    if (!composeWindow || composeWindow.isDestroyed()) return;
    if (composeWindow.isMinimized()) composeWindow.restore();
    composeWindow.focus();
    composeWindow.webContents.send('email:compose-close-requested');
  }

  function openComposeWindow(prefill) {
    composePrefill = prefill || null;
    if (composeWindow && !composeWindow.isDestroyed()) {
      // Already open: its mount will not run again, so push the prefill live.
      if (prefill) composeWindow.webContents.send('email:compose-prefill', prefill);
      if (composeWindow.isMinimized()) composeWindow.restore();
      composeWindow.focus();
      return;
    }
    const icon =
      appIcon && fs.existsSync(appIcon) ? nativeImage.createFromPath(appIcon) : undefined;
    composeCloseApproved = false;
    composeWindow = new BrowserWindow({
      width: 900,
      height: 700,
      minWidth: 420,
      minHeight: 360,
      ...(process.platform === 'darwin'
        ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 13, y: 10 } }
        : { frame: false }),
      show: false,
      // A neutral OS title (taskbar): only this process sets it, the page
      // cannot change it (page-title-updated is blocked below), so it does not
      // name the kind - the window's own titlebar says "- New message",
      // "- Reply" or "- Forward".
      title: composeTitle(),
      icon,
      backgroundColor: windowBackground(),
      webPreferences: webPreferences(),
    });
    const win = composeWindow;
    installMailBridges(win);
    forwardPageConsole(win);
    win.on('page-title-updated', (e) => e.preventDefault());
    win.webContents.on('did-finish-load', () => applyZoom(currentZoom()));
    win.on('maximize', () => !win.isDestroyed() && win.webContents.send('win:maximized', true));
    win.on('unmaximize', () => !win.isDestroyed() && win.webContents.send('win:maximized', false));
    snapOnResizeSettled(win);
    win.once('ready-to-show', () => {
      win.maximize();
      win.show();
    });
    // Held until the page says the message may go (sent, saved, unchanged, or
    // discarded).
    win.on('close', (e) => {
      if (composeCloseApproved || isQuitting()) return;
      e.preventDefault();
      requestComposeClose();
    });
    win.on('closed', () => {
      if (composeWindow === win) composeWindow = null;
      const main = mainWindow();
      if (closeMainAfterCompose) {
        closeMainAfterCompose = false;
        main?.close();
        return;
      }
      // Hand the focus back to the mail window (else the window manager may
      // raise another app).
      if (main) {
        if (main.isMinimized()) main.restore();
        main.focus();
      }
    });
    void win.loadURL(`${backendUrl()}/compose`);
    console.log('[app] compose: opened the compose window');
  }

  // The compose window shows the same app, at the same zoom.
  function applyZoom(factor) {
    if (composeWindow && !composeWindow.isDestroyed()) {
      composeWindow.webContents.setZoomFactor(factor);
    }
  }

  // --- the mail IPC (preload window.tweakable.email) -------------------------
  function registerIpc() {
    const senderWin = (e) => BrowserWindow.fromWebContents(e.sender) || undefined;
    ipcMain.handle('email:compose-open', (_e, prefill) => openComposeWindow(prefill));
    ipcMain.handle('email:compose-take-prefill', () => {
      const p = composePrefill;
      composePrefill = null;
      return p;
    });
    ipcMain.handle('email:compose-close', (e) => {
      const w = senderWin(e);
      if (!w || w !== composeWindow) return;
      composeCloseApproved = true;
      w.close();
    });
    // The compose page kept its message ("Keep editing"): a pending main-window
    // close is off.
    ipcMain.handle('email:compose-close-cancelled', () => {
      closeMainAfterCompose = false;
    });
    // Native dialogs. Only PATHS come back - the backend reads / writes the
    // files itself. Each starts in the folder last used for its kind (lastDir).
    ipcMain.handle('email:dialog-save', async (e, opts) => {
      const name = String((opts && opts.defaultName) || 'file').replace(/[/\\]/g, '_');
      const r = await dialog.showSaveDialog(senderWin(e), {
        defaultPath: path.join(lastDir('saveDir'), name),
        filters: Array.isArray(opts && opts.filters) ? opts.filters : undefined,
      });
      if (r.canceled || !r.filePath) return null;
      rememberDir('saveDir', path.dirname(r.filePath));
      return r.filePath;
    });
    ipcMain.handle('email:dialog-folder', async (e) => {
      const r = await dialog.showOpenDialog(senderWin(e), {
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: lastDir('saveDir'),
      });
      if (r.canceled || !r.filePaths[0]) return null;
      rememberDir('saveDir', r.filePaths[0]);
      return r.filePaths[0];
    });
    ipcMain.handle('email:dialog-open-file', async (e, opts) => {
      const r = await dialog.showOpenDialog(senderWin(e), {
        properties: ['openFile'],
        defaultPath: lastDir('openDir'),
        filters: Array.isArray(opts && opts.filters) ? opts.filters : undefined,
      });
      if (r.canceled || !r.filePaths[0]) return null;
      rememberDir('openDir', path.dirname(r.filePaths[0]));
      return r.filePaths[0];
    });
    // Several files at once (the folder menu's "Import messages"): their paths,
    // [] when cancelled.
    ipcMain.handle('email:dialog-open-files', async (e, opts) => {
      const r = await dialog.showOpenDialog(senderWin(e), {
        properties: ['openFile', 'multiSelections'],
        defaultPath: lastDir('openDir'),
        filters: Array.isArray(opts && opts.filters) ? opts.filters : undefined,
      });
      if (r.canceled || !r.filePaths.length) return [];
      rememberDir('openDir', path.dirname(r.filePaths[0]));
      return r.filePaths;
    });
    // The compose window's "Attach files": {path, name, size} per chosen file.
    ipcMain.handle('email:pick-attachments', async (e) => {
      const r = await dialog.showOpenDialog(senderWin(e), {
        properties: ['openFile', 'multiSelections'],
        defaultPath: lastDir('openDir'),
      });
      if (r.canceled) return [];
      if (r.filePaths[0]) rememberDir('openDir', path.dirname(r.filePaths[0]));
      return r.filePaths.map((p) => {
        let size = 0;
        try {
          size = fs.statSync(p).size;
        } catch {
          /* unreadable - the send reports it */
        }
        return { path: p, name: path.basename(p), size };
      });
    });
    ipcMain.handle('email:set-unread-tray', (_e, opts) => {
      getUnreadTray().update(!!(opts && opts.show), !(opts && opts.steady === false));
    });
    ipcMain.handle('email:cache-vault-key', () => cacheVaultKey());
    // Print a message document the page built (see printDocumentHtml): { ok }
    // or { ok: false, reason }.
    ipcMain.handle('email:print', (e, opts) =>
      printDocumentHtml(opts && opts.html, { parent: senderWin(e), name: opts && opts.name }),
    );
  }

  return {
    /**
     * Extra environment for the backend: the token of its main-process-only
     * endpoint, and the largest request it reads. The built server
     * (adapter-node) stops at 512 KB by default, which a message with a big
     * inline image passes (Send, Save draft, the reading pane's inline-image
     * registration); `vite dev` has no such limit.
     */
    backendEnv: () => ({ EMAIL_MAIN_TOKEN: MAIN_TOKEN, BODY_SIZE_LIMIT: '128M' }),
    /**
     * A backend just became healthy (first start, crash restart, soft reload):
     * unlock its vault.
     */
    onBackendUp: () => pushCachedVaultKey(),
    windowBackground,
    webPreferences,
    /**
     * The main window was created: its message plumbing + the compose window's
     * close guard.
     */
    setupMainWindow(win) {
      installMailBridges(win);
      // Closing the main window with a compose window open: let the compose
      // window ask about its unsaved message first (its own close guard), then
      // close this one.
      win.on('close', (e) => {
        if (!composeWindow || composeWindow.isDestroyed() || isQuitting()) return;
        e.preventDefault();
        closeMainAfterCompose = true;
        requestComposeClose();
      });
    },
    // The sealed message frame (an about:srcdoc document) runs no script, so
    // all it ever logs is the remote images / fonts / stylesheets its CSP
    // blocks ON PURPOSE - dozens per newsletter, noise that would bury the real
    // errors. forwardPageConsole skips them.
    quietConsoleSource: (src) => String(src || '').startsWith('about:srcdoc'),
    applyZoom,
    registerIpc,
    /**
     * The app's language changed: redraw the tray menu and retitle the compose
     * window in it.
     */
    setLang() {
      unreadTray?.setMenu(trayMenuItems());
      if (composeWindow && !composeWindow.isDestroyed()) composeWindow.setTitle(composeTitle());
    },
    /**
     * The app is quitting: drop the tray icon before the process goes.
     */
    destroy() {
      try {
        unreadTray?.destroy();
      } catch {
        /* never block the quit */
      }
    },
  };
}

module.exports = { createEmailClient };
