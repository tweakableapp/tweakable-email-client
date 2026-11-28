// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// electron/unread-tray.cjs - the "you have unread mail" tray icon (main
// process).
//
// It exists ONLY while there is unread mail (an unread Inbox message or feed
// item): created when unread appears, removed entirely when everything is
// read - a clear inbox has no tray entry at all, not even one under the tray's
// chevron. The page drives it (window.tweakable.email .setUnreadTray ->
// update(show, steady) here).
//
// Linux: Electron's own Tray always registers its StatusNotifierItem as
// "Active" (no API for another status). KDE's default "Shown when relevant"
// only promotes an item to the MAIN tray bar when it reports "NeedsAttention" -
// so on Linux this serves its OWN StatusNotifierItem over D-Bus
// (@homebridge/dbus-native: pure JS, no native module) and reports:
//   - steady (the default)  -> Active: no blink (KDE may keep it in the
//                              collapsed tray popup);
//   - blink (Settings > General, "Blink tray icon") -> NeedsAttention: on the
//     main bar, but some desktops blink it.
// When there is no StatusNotifierWatcher (no SNI tray host) or no session bus,
// it falls back to Electron's Tray. macOS and Windows always use Electron's
// Tray.
//
// SNI gotchas:
//   - the icon pixmap is ARGB32 in network byte order with STRAIGHT alpha,
//     while nativeImage.toBitmap() is BGRA premultiplied - converted below;
//   - a reply dbus-native fails to marshal THROWS inside its socket handler (an
//     uncaught crash of this process) - every method answers plain values, and
//     the connection gets an error listener at once;
//   - re-register when the watcher restarts (plasmashell restart), via
//     NameOwnerChanged.
//==============================================================================

const path = require('node:path');
const { Menu, Tray, nativeImage } = require('electron');

const SNI_PATH = '/StatusNotifierItem';
const MENU_PATH = '/MenuBar';
const WATCHER = 'org.kde.StatusNotifierWatcher';

/**
 * nativeImage -> SNI pixmaps: [[w, h, ARGB32 bytes]] at a few tray sizes.
 */
function sniPixmaps(image) {
  const out = [];
  for (const size of [22, 32, 48, 64]) {
    const img = image.resize({ width: size, height: size, quality: 'best' });
    const { width, height } = img.getSize();
    const bgra = img.toBitmap();
    const argb = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const b = bgra[i * 4];
      const g = bgra[i * 4 + 1];
      const r = bgra[i * 4 + 2];
      const a = bgra[i * 4 + 3];
      // Un-premultiply.
      const un = (c) => (a === 0 ? 0 : Math.min(255, Math.round((c * 255) / a)));
      argb[i * 4] = a;
      argb[i * 4 + 1] = un(r);
      argb[i * 4 + 2] = un(g);
      argb[i * 4 + 3] = un(b);
    }
    out.push([width, height, argb]);
  }
  return out;
}

/**
 * Serve one StatusNotifierItem + its dbusmenu on a FRESH session-bus
 * connection. Resolves to a handle { setStatus(status), setMenu(menuItems),
 * close() }, or rejects when there is no bus / no tray host (the caller then
 * uses Electron's Tray).
 */
function startSni({ dbus, id, title, pixmaps, status, menuItems, onActivate, log }) {
  return new Promise((resolve, reject) => {
    let bus;
    try {
      bus = dbus.sessionBus();
    } catch (e) {
      reject(e);
      return;
    }
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try {
        bus.connection.end();
      } catch {
        /* already closed */
      }
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    bus.connection.on('error', (e) => {
      log(`tray: D-Bus connection error: ${e && e.message}`);
      fail(e);
    });
    const busName = `org.kde.StatusNotifierItem-${process.pid}-1`;

    // --- the item ---
    const EventEmitter = require('node:events');
    const item = new EventEmitter();
    let currentStatus = status;
    const props = {
      Category: 'Communications',
      Id: id,
      Title: title,
      Status: currentStatus,
      WindowId: 0,
      IconName: '',
      IconPixmap: pixmaps,
      OverlayIconName: '',
      OverlayIconPixmap: [],
      AttentionIconName: '',
      AttentionIconPixmap: pixmaps,
      AttentionMovieName: '',
      ToolTip: ['', pixmaps, title, ''],
      ItemIsMenu: false,
      Menu: MENU_PATH,
    };
    for (const [k, v] of Object.entries(props)) {
      Object.defineProperty(item, k, {
        get: () => (k === 'Status' ? currentStatus : v),
        enumerable: true,
      });
    }
    item.Activate = () => onActivate();
    item.SecondaryActivate = () => onActivate();
    item.ContextMenu = () => {};
    item.Scroll = () => {};
    bus.exportInterface(item, SNI_PATH, {
      name: 'org.kde.StatusNotifierItem',
      methods: {
        Activate: ['ii', '', ['x', 'y'], []],
        SecondaryActivate: ['ii', '', ['x', 'y'], []],
        ContextMenu: ['ii', '', ['x', 'y'], []],
        Scroll: ['is', '', ['delta', 'orientation'], []],
      },
      properties: {
        Category: 's',
        Id: 's',
        Title: 's',
        Status: 's',
        WindowId: 'i',
        IconName: 's',
        IconPixmap: 'a(iiay)',
        OverlayIconName: 's',
        OverlayIconPixmap: 'a(iiay)',
        AttentionIconName: 's',
        AttentionIconPixmap: 'a(iiay)',
        AttentionMovieName: 's',
        ToolTip: '(sa(iiay)ss)',
        ItemIsMenu: 'b',
        Menu: 'o',
      },
      signals: {
        NewTitle: ['', []],
        NewIcon: ['', []],
        NewAttentionIcon: ['', []],
        NewOverlayIcon: ['', []],
        NewToolTip: ['', []],
        NewStatus: ['s', ['status']],
      },
    });

    // --- its menu (com.canonical.dbusmenu: the host draws it) ---
    // setMenu replaces the items and bumps the revision; LayoutUpdated tells
    // the host to re-read it.
    let items = menuItems;
    let revision = 1;
    const menu = new EventEmitter();
    const layoutOf = () => [
      0,
      [['children-display', ['s', 'submenu']]],
      items.map((m, i) => [
        '(ia{sv}av)',
        [
          i + 1,
          m.separator
            ? [['type', ['s', 'separator']]]
            : [
                ['label', ['s', m.label]],
                ['enabled', ['b', true]],
                ['visible', ['b', true]],
              ],
          [],
        ],
      ]),
    ];
    menu.Version = 3;
    menu.TextDirection = 'ltr';
    menu.Status = 'normal';
    menu.IconThemePath = [];
    menu.GetLayout = () => [revision, layoutOf()];
    menu.GetGroupProperties = () => [];
    menu.GetProperty = () => ['s', ''];
    menu.Event = (itemId, eventId) => {
      if (eventId !== 'clicked') return;
      const m = items[itemId - 1];
      if (m && m.click) setImmediate(() => m.click());
    };
    menu.EventGroup = (events) => {
      for (const ev of events || []) menu.Event(ev[0], ev[1]);
      return [];
    };
    menu.AboutToShow = () => false;
    menu.AboutToShowGroup = () => [[], []];
    bus.exportInterface(menu, MENU_PATH, {
      name: 'com.canonical.dbusmenu',
      methods: {
        GetLayout: [
          'iias',
          'u(ia{sv}av)',
          ['parentId', 'recursionDepth', 'propertyNames'],
          ['revision', 'layout'],
        ],
        GetGroupProperties: ['aias', 'a(ia{sv})', ['ids', 'propertyNames'], ['properties']],
        GetProperty: ['is', 'v', ['id', 'name'], ['value']],
        Event: ['isvu', '', ['id', 'eventId', 'data', 'timestamp'], []],
        EventGroup: ['a(isvu)', 'ai', ['events'], ['idErrors']],
        AboutToShow: ['i', 'b', ['id'], ['needUpdate']],
        AboutToShowGroup: ['ai', 'aiai', ['ids'], ['updatesNeeded', 'idErrors']],
      },
      properties: { Version: 'u', TextDirection: 's', Status: 's', IconThemePath: 'as' },
      signals: {
        ItemsPropertiesUpdated: ['a(ia{sv})a(ias)', ['updatedProps', 'removedProps']],
        LayoutUpdated: ['ui', ['revision', 'parent']],
        ItemActivationRequested: ['iu', ['id', 'timestamp']],
      },
    });

    const register = (cb) => {
      bus.invoke(
        {
          destination: WATCHER,
          path: '/StatusNotifierWatcher',
          interface: WATCHER,
          member: 'RegisterStatusNotifierItem',
          signature: 's',
          body: [busName],
        },
        (err) => cb && cb(err),
      );
    };

    bus.invoke(
      {
        destination: 'org.freedesktop.DBus',
        path: '/org/freedesktop/DBus',
        interface: 'org.freedesktop.DBus',
        member: 'NameHasOwner',
        signature: 's',
        body: [WATCHER],
      },
      (err, hasOwner) => {
        if (err || !hasOwner) {
          fail(new Error('no StatusNotifierWatcher on the session bus'));
          return;
        }
        bus.requestName(busName, 4, (err2) => {
          if (err2) {
            fail(err2);
            return;
          }
          register((err3) => {
            if (err3) {
              fail(err3);
              return;
            }
            // Re-register when the tray host restarts (e.g. plasmashell).
            try {
              bus.addMatch(
                `type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${WATCHER}'`,
                () => {},
              );
              bus.connection.on('message', (msg) => {
                if (
                  msg &&
                  msg.member === 'NameOwnerChanged' &&
                  msg.body &&
                  msg.body[0] === WATCHER &&
                  msg.body[2]
                ) {
                  register();
                }
              });
            } catch {
              /* re-registration is a nicety */
            }
            settled = true;
            resolve({
              setStatus(next) {
                if (next === currentStatus) return;
                currentStatus = next;
                try {
                  item.emit('NewStatus', next);
                } catch {
                  /* the host re-reads Status on its own */
                }
              },
              // New items (same shape as menuItems), e.g. their labels in
              // another language.
              setMenu(next) {
                items = next;
                revision += 1;
                try {
                  menu.emit('LayoutUpdated', revision, 0);
                } catch {
                  /* the host re-reads the layout when the menu next opens */
                }
              },
              close() {
                try {
                  bus.releaseName(busName, () => {});
                } catch {
                  /* closing the connection releases it anyway */
                }
                setTimeout(() => {
                  try {
                    bus.connection.end();
                  } catch {
                    /* already closed */
                  }
                }, 100);
              },
            });
          });
        });
      },
    );
  });
}

/**
 * The unread-mail tray. `iconPath` = the tray glyph (a PNG); `menuItems` = [{
 * label, click } | { separator: true }]; `onActivate` = a left click (show the
 * window); `log` = a line on the app's output.
 * Returns { update(show, steady), setMenu(menuItems), destroy() }.
 */
function createUnreadTray({ id, title, iconPath, menuItems, onActivate, onUnavailable, log }) {
  const image = nativeImage.createFromPath(iconPath);
  let wanted = { show: false, steady: true };
  let sni = null; // a live SNI handle
  let tray = null; // a live Electron Tray
  let busy = false; // a create/remove in flight - `apply` re-runs once it settles
  let again = false;
  let sniBroken = process.platform !== 'linux'; // only Linux tries SNI
  let reportedUnavailable = false;
  let dbus = null;

  const electronMenu = () =>
    Menu.buildFromTemplate(
      menuItems.map((m) =>
        m.separator ? { type: 'separator' } : { label: m.label, click: m.click },
      ),
    );

  function electronTray() {
    if (tray) return;
    try {
      const img = process.platform === 'darwin' ? image.resize({ width: 18, height: 18 }) : image;
      tray = new Tray(img);
      tray.setToolTip(title);
      tray.setContextMenu(electronMenu());
      tray.on('click', () => onActivate());
      log('tray: icon shown (Electron tray)');
    } catch (e) {
      tray = null;
      log(`tray: could not create the tray icon: ${e && e.message}`);
      if (!reportedUnavailable) {
        reportedUnavailable = true;
        onUnavailable();
      }
    }
  }

  async function apply() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        const { show, steady } = wanted;
        const status = steady ? 'Active' : 'NeedsAttention';
        if (!show) {
          if (sni) {
            sni.close();
            sni = null;
            log('tray: icon removed (everything read)');
          }
          if (tray) {
            tray.destroy();
            tray = null;
            log('tray: icon removed (everything read)');
          }
          continue;
        }
        if (sni) {
          sni.setStatus(status);
          continue;
        }
        if (tray) continue;
        if (!sniBroken) {
          try {
            dbus ??= require('@homebridge/dbus-native');
            sni = await startSni({
              dbus,
              id,
              title,
              pixmaps: sniPixmaps(image),
              status,
              menuItems,
              onActivate,
              log,
            });
            log(`tray: icon shown (StatusNotifierItem, ${status})`);
            continue;
          } catch (e) {
            sniBroken = true; // do not retry a missing tray host on every unread change
            log(`tray: no StatusNotifierItem host (${e && e.message}) - using Electron's tray`);
          }
        }
        electronTray();
      } while (again);
    } finally {
      busy = false;
    }
  }

  return {
    update(show, steady) {
      wanted = { show: !!show, steady: steady !== false };
      void apply();
    },
    // New menu items (same shape), e.g. their labels in another language; also
    // used by a later icon.
    setMenu(next) {
      menuItems = next;
      if (sni) sni.setMenu(next);
      if (tray) tray.setContextMenu(electronMenu());
    },
    destroy() {
      wanted = { show: false, steady: true };
      if (sni) sni.close();
      sni = null;
      if (tray) tray.destroy();
      tray = null;
    },
  };
}

module.exports = {
  createUnreadTray,
  TRAY_ICON: (root) => path.join(root, 'assets', 'new-mail-tray.png'),
};
