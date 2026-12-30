<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
The main window's screen. Two regions: a resizable
left panel titled "Folders" (the folder tree with
its Feeds root; its title bar carries the "Update"
button, which syncs the mail accounts and refreshes
the feeds) and the right side - the message list
over the reading pane, or the feeds view.
The panel sizes, the list sort / filter, the
message zoom and which tree roots are expanded
persist to the `settings` table (key `layout`),
restored on load and clamped to LIMITS.

The list shows the folder-tree selection: a role
across every account (the root = the unified view)
or one account's. The list has NO account column -
which account a message came from is read in the
reading pane, not paid for on every row.
The sync stores headers only, so opening a message
fetches its body once and caches it.

The page keeps the state and the actions; the tree,
its status notes, the menus, the optimistic op
queue and the reply prefills are their own modules
in src/lib/client/ (FolderTree, TreeNotes,
ContextMenu, opQueue, senderChoice, replyPrefill).

The page talks to the app's own backend through
`invoke` / `invokeStrict` (POST /api/cmd/<name>) and
hears what it pushes through `listen`
(src/lib/client/backend.ts).
=============================================================================-->
<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { listDate } from '$lib/common/dateLocale';
  import { invoke, invokeStrict, listen, logClient, mailBridge } from '$lib/client/backend';
  import { accountLabel, roleLabel, ROLES, type Role } from '$lib/common/mailLabels';
  import MetaBadge from '$lib/client/MetaBadge.svelte';
  import AttachmentsBadge from '$lib/client/AttachmentsBadge.svelte';
  import {
    MSG_FONT_AUTO_KEY,
    MSG_FONT_KEY,
    MSG_FONT_EVENT,
    htmlSetsFont,
  } from '$lib/client/msgFont';
  import SourceModal from '$lib/client/SourceModal.svelte';
  import RemoteImagesModal from '$lib/client/RemoteImagesModal.svelte';
  import DefaultMailSuggestion from '$lib/client/DefaultMailSuggestion.svelte';
  import { SUGGEST_DEFAULT_MAIL_KEY, defaultMailApp } from '$lib/client/defaultMailApp';
  import { parseMailto } from '$lib/client/mailtoLink';
  import ErrorModal from '$lib/client/ErrorModal.svelte';
  import ReadingPane from '$lib/client/ReadingPane.svelte';
  import { pointerOverFrameIn } from '$lib/client/frameHover';
  import { isInlineImageUrl } from '$lib/client/inlineImages';
  import MessageList from '$lib/client/MessageList.svelte';
  import { SORT_KEYS, type SortKey, type ListRow } from '$lib/client/messageList';
  import FeedsView from '$lib/client/FeedsView.svelte';
  import { tip } from '$lib/client/tooltip';
  import ContextMenu from '$lib/client/ContextMenu.svelte';
  import EmptyFolderDialog from '$lib/client/EmptyFolderDialog.svelte';
  import { hasBlockedRemoteContent, parseAddr, type EmlFile } from '$lib/client/mailContent';
  import EmlViewer from '$lib/client/EmlViewer.svelte';
  import { buildPrintDocument } from '$lib/client/printMessage';
  import type { Message, TreeAccount, UnreadCount } from '$lib/client/mailTypes';
  import FolderTree from '$lib/client/FolderTree.svelte';
  import TreeNotes from '$lib/client/TreeNotes.svelte';
  import { OpQueue, type UnreadAdj } from '$lib/client/opQueue.svelte';
  import { SenderChoice, scopeOptions, type SenderScopes } from '$lib/client/senderChoice.svelte';
  import {
    accountRecipient,
    draftPrefill,
    forwardPrefill,
    replyAllMakesSense,
    replyPrefill,
    textToHtml,
    type ComposePrefill,
  } from '$lib/client/replyPrefill';

  const context = getAppContext();

  /**
   * Left-panel width. Clamped to LIMITS on the way in, so a size saved before a
   * limit changed can't push the panel off-screen. LIMITS is shared by the drag
   * clamp and the restore.
   */
  const LIMITS = {
    leftW: [160, 640] as const,
    listH: [120, 900] as const,
    /**
     * Per-column widths. Subject is the flexible remainder, so it is narrowed
     * by growing Sender/Date - the maxes are generous so Subject can shrink far
     * even on a wide window.
     */
    senderW: [32, 720] as const,
    dateW: [90, 560] as const,
    /**
     * The message's own zoom (see msgZoom) - independent of the app's UI zoom.
     */
    msgZoom: [0.5, 3] as const,
  };
  let leftW = $state(280);
  /**
   * message-list (top pane) height; the reading pane fills the rest
   */
  let listH = $state(260);
  /**
   * Message-list column widths. Subject flexes to fill the space between them.
   */
  let senderW = $state(180);
  let dateW = $state(130);
  /**
   * only write sizes back once the saved one is loaded
   */
  let layoutLoaded = false;

  const LAYOUT_KEY = 'layout';

  /**
   * Message zoom - the reading pane's own scale, separate from the title bar's
   * UI zoom (which scales the whole app window). It scales the
   * message as a whole, not just its font size, so a mail's layout, images and
   * tables grow together instead of reflowing.
   *
   * Ctrl/Cmd + wheel over the message drives it, mirroring the app's gesture
   * (see onCtrlWheel - over the frame it arrives from the main process). The
   * −/%/+ buttons in the reading pane's title bar do the same. Persisted in the
   * layout blob, so a message opens at the size you left.
   */
  const MSG_ZOOM_STEP = 0.1;
  /**
   * Passed to <ReadingPane msgZoom>. The reading pane's own − / % / + buttons
   * drive it through its onmsgzoom callback; this page drives it from the
   * Ctrl+wheel paths (onCtrlWheel / onMsgWheel) and persists it in the layout
   * blob.
   */
  let msgZoom = $state(1);
  /**
   * The reading pane's body element, reported by <ReadingPane onbodyel> -
   * onCtrlWheel / onMsgWheel's "was this over the reading pane" test.
   */
  let readBodyEl = $state<HTMLElement | null>(null);
  /**
   * The <ReadingPane> instance, so Ctrl+F / app://find can open its find bar.
   */
  let readingPaneRef = $state<{ openFind: () => void } | undefined>();

  function setMsgZoom(v: number) {
    const [min, max] = LIMITS.msgZoom;
    // Round to one decimal so repeated steps don't drift (1.2000000000000002).
    msgZoom = Math.min(max, Math.max(min, Math.round(v * 10) / 10));
  }
  const msgZoomIn = () => setMsgZoom(msgZoom + MSG_ZOOM_STEP);
  const msgZoomOut = () => setMsgZoom(msgZoom - MSG_ZOOM_STEP);

  /**
   * The feeds view's own message zoom + body element, bound out of <FeedsView>
   * (which forwards them to its <ReadingPane>). The feed body lives in a child
   * component, so the Ctrl+wheel hit-test below (which runs here, not in
   * FeedsView) cannot reach it directly - binding these lets the same gesture
   * zoom the feed body too. Not persisted (like the rest of the feeds view's
   * sizing); the − / % / + buttons already work inside ReadingPane.
   */
  let feedBodyEl = $state<HTMLElement | null>(null);
  let feedMsgZoom = $state(1);
  /**
   * The feeds list column widths + sort, bound out of <FeedsView>. Unlike
   * msgZoom above these ARE persisted, in the same `layout` blob as the mail
   * columns/sort (their own keys, so the two lists sort/resize independently);
   * the widths reuse LIMITS.senderW/dateW. The feed sort defaults to
   * date-descending (newest first).
   */
  let feedSenderW = $state(180);
  let feedDateW = $state(130);
  let feedSortKey = $state<SortKey | null>('date');
  let feedSortAsc = $state(false);

  function setFeedZoom(v: number) {
    const [min, max] = LIMITS.msgZoom;
    feedMsgZoom = Math.min(max, Math.max(min, Math.round(v * 10) / 10));
  }
  const feedZoomIn = () => setFeedZoom(feedMsgZoom + MSG_ZOOM_STEP);
  const feedZoomOut = () => setFeedZoom(feedMsgZoom - MSG_ZOOM_STEP);

  /**
   * Ctrl+wheel over the sealed message frame. A wheel over the frame never
   * reaches this document, so the app's main process catches the zoom gesture
   * (Electron's zoom-changed, electron/email-client.cjs) and forwards its
   * direction as `app://ctrl-wheel` - no position: native Wayland gives the
   * main process neither the pointer's nor the window's. The frame the pointer
   * entered (frameHover.ts) decides what it meant: in the reading pane it zooms
   * the MESSAGE, anywhere else the whole app window (as Ctrl+wheel elsewhere
   * does).
   */
  function onCtrlWheel(p: { dir: number }) {
    const dir = p.dir < 0 ? -1 : 1; // -1 = zoom in, like a negative deltaY
    // The .eml viewer sits over everything: over its message, it zooms that.
    if (emlFiles.length && emlViewerRef?.wheelZoom(dir)) return;
    if (selectedMessage && pointerOverFrameIn(readBodyEl)) {
      if (dir < 0) msgZoomIn();
      else msgZoomOut();
      return;
    }
    if (viewMode === 'feed' && pointerOverFrameIn(feedBodyEl)) {
      if (dir < 0) feedZoomIn();
      else feedZoomOut();
      return;
    }
    void window.tweakable?.win?.zoomBy?.(dir < 0 ? 0.1 : -0.1);
  }

  /**
   * app://frame-context-menu: a right-click landed on an image OR a link inside
   * the sealed message frame. Its DOM is unreachable from here, so the main
   * process (Electron's context-menu event) forwards the target(s) + the
   * position in this page's CSS pixels, and this shows the replacement menu.
   * Either URL may be set (an image that is a link has both).
   */
  function onFrameContextMenu(p: {
    x: number;
    y: number;
    imageUrl: string | null;
    linkUrl: string | null;
  }) {
    msgMenu = null;
    folderMenu = null;
    frameMenu = { x: p.x, y: p.y, imageUrl: p.imageUrl, linkUrl: p.linkUrl };
  }

  /**
   * Save the right-clicked image. The backend decodes a data: URL or fetches an
   * image-proxy / http one with the image proxy's own checked fetch
   * (imgproxy.ts), then the main process shows a native save dialog. Errors
   * show in the error modal, like the other message actions.
   */
  async function saveImage(url: string) {
    frameMenu = null;
    try {
      // The backend fetches / decodes the bytes and keeps them for the save;
      // the main process's native dialog picks the destination.
      const prepared = await invokeStrict<{ token: string; name: string }>('image_prepare', {
        url,
      });
      const path = await mailBridge()?.saveDialog?.({ defaultName: prepared.name });
      if (path) await invokeStrict('image_save', { token: prepared.token, path });
    } catch (e) {
      actionError = String(e);
    }
  }

  /**
   * Open the right-clicked image full-size with the OS default app. The backend
   * decodes it the same way as saveImage (data: / image proxy / http), writes a
   * temp file and opens it. Shows the busy cursor while the (possibly network)
   * decode runs, mirroring the other server-touching actions.
   */
  async function openImage(url: string) {
    frameMenu = null;
    serverBusy = true;
    try {
      await invokeStrict('image_open', { url });
    } catch (e) {
      actionError = String(e);
    } finally {
      serverBusy = false;
    }
  }

  /**
   * Whether a frame image's src is a real URL (http / the image proxy) rather
   * than an inline image (a `data:` one, or an oversized one's short URL, see
   * inlineImages.ts) - "Copy image location" only makes sense for the former.
   */
  function isRemoteImage(url: string | null): boolean {
    return !!url && !url.startsWith('data:') && !isInlineImageUrl(url);
  }

  /**
   * The real address behind a right-clicked image/link, for "Copy location". An
   * allowed sender's image is an image-proxy URL carrying the source in its
   * base64url `u=` param - undo that; a data:/http image and any link are
   * already their own location.
   */
  function resolveLocation(url: string): string {
    try {
      const u = new URL(url);
      if (!u.pathname.endsWith('/api/imgproxy')) return url;
      let b64 = (u.searchParams.get('u') ?? '').replace(/-/g, '+').replace(/_/g, '/');
      b64 += '='.repeat((4 - (b64.length % 4)) % 4);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch {
      return url; // not a URL / malformed - the raw URL rather than nothing
    }
  }

  /**
   * Copy the image/link address to the clipboard. This menu lives in the main
   * app document (not the sealed frame), so the clipboard API works;
   * execCommand is the fallback, mirroring SourceModal's copy.
   */
  async function copyLocation(url: string) {
    frameMenu = null;
    const text = resolveLocation(url);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (e) {
        actionError = String(e);
      }
    }
  }

  /**
   * Ctrl/Cmd + DOM wheel over the reading pane = the same zoom. It serves the
   * plain-text body (which lives in this document); a wheel over the HTML frame
   * never reaches here and comes through onCtrlWheel instead. `stopPropagation`
   * keeps it from ALSO reaching the window-level handler in +layout, which
   * would zoom the whole app; `preventDefault` suppresses Chromium's own
   * Ctrl-wheel page zoom. Both need a non-passive listener, which is why this
   * is attached by hand rather than with an `onwheel` attribute.
   *
   * Bound on `window` in the CAPTURE phase, filtered by "is the target inside
   * the reading pane's body", so it runs before +layout's own bubble-phase
   * handler, whose UI zoom it must pre-empt.
   */
  function onMsgWheel(e: WheelEvent) {
    if (!(e.ctrlKey || e.metaKey)) return;
    const target = e.target as Node | null;
    if (!target) return;
    if (readBodyEl && readBodyEl.contains(target)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY < 0) msgZoomIn();
      else if (e.deltaY > 0) msgZoomOut();
      return;
    }
    if (feedBodyEl && feedBodyEl.contains(target)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY < 0) feedZoomIn();
      else if (e.deltaY > 0) feedZoomOut();
    }
  }

  let messages = $state<Message[]>([]);
  /**
   * Set while the open message's body is being fetched from the server (first
   * open only - it is cached locally afterwards), and the error if that failed.
   */
  let bodyLoading = $state(false);
  let bodyError = $state('');

  /**
   * One account's outcome from a sync run (the backend's SyncResult,
   * syncService.ts).
   */
  type SyncResult = {
    accountId: number;
    accountName: string;
    ok: boolean;
    added: number;
    updated: number;
    removed: number;
    rescued: number;
    blocked: number;
    error: string;
  };
  /**
   * The "Update" run: in flight, a one-line status, and the accounts that
   * failed (shown under the tree so a broken account is not silent).
   */
  let syncing = $state(false);
  /**
   * The progress note's Stop button was pressed: the run is ending.
   */
  let syncStopping = $state(false);
  let syncStatus = $state('');
  let syncFailures = $state<SyncResult[]>([]);
  /**
   * Clears the outcome line 10s after a run finishes, so a stale "Up to date"
   * does not linger. Reset on the next run.
   */
  let syncStatusTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Automatic background sync: every 2 minutes, the first run one interval
   * after start (the manual "Update" button shares the same `syncing` flag, so
   * the two never overlap). Polling only, no IMAP IDLE. The 2-minute interval
   * is affordable because a server with CONDSTORE + LIST-STATUS answers one
   * cheap status round trip first (folderStatuses, imapOps.ts) and unchanged
   * folders are skipped.
   */
  const AUTO_SYNC_MS = 2 * 60 * 1000;
  let autoSyncTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * Feeds are polled on their own 30-minute cadence, independent of mail (a
   * user may have feeds but no mail account). Each tick asks with force=false,
   * so the backend guard is a second line of defence against over-fetching.
   */
  const FEED_AUTO_MS = 30 * 60 * 1000;
  let feedAutoTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * A green confirmation shown in the same spot after something finished out of
   * view: the compose window saved a draft (that window has closed by then, so
   * the feedback lands here - the `draft://saved` event), messages were
   * imported, a message was saved as a file. Auto-cleared after 10s.
   */
  let doneNotice = $state('');
  let doneNoticeTimer: ReturnType<typeof setTimeout> | undefined;

  function showDoneNotice(text: string) {
    clearTimeout(doneNoticeTimer);
    doneNotice = text;
    doneNoticeTimer = setTimeout(() => (doneNotice = ''), 10000);
  }

  /**
   * .eml files opened with the app (a file manager's "Open with" /
   * double-click), shown in <EmlViewer> over the main screen; empty = closed.
   * The ref routes Ctrl+F / Ctrl+wheel to it.
   */
  let emlFiles = $state<EmlFile[]>([]);
  let emlViewerRef = $state<
    { openFind: () => void; wheelZoom: (dir: number) => boolean } | undefined
  >();

  /**
   * Delete, spam, mark-read and "Delete all" run optimistically through the op
   * queue (opQueue.svelte.ts): the list and the badges change at once, the
   * server calls drain in the background.
   */
  const ops = new OpQueue(
    context,
    (adjs) => (unreadCounts = applyUnreadAdj(unreadCounts, adjs)),
    (op, ok) => {
      if (ok && op.lands && op.lands === selected.role) void loadMessages();
      // Reflect the settled change (or its reversion) in the tree badges.
      void refreshUnread();
    },
  );

  /**
   * Right-click menu on a message row, and the actions it drives.
   *
   * `mutating` gates the actions that wait on the server: "Move to" and an
   * import (disabled while one runs). The others - delete, spam, mark-read,
   * mark-all-read and "Delete all" - do not wait: they are optimistic and run
   * through the background op queue (opQueue.svelte.ts), so they can fire
   * while a queued op is still in flight.
   */
  let msgMenu = $state<{ x: number; y: number; message: Message } | null>(null);
  /**
   * Whether the message-row menu's "Move to" flyout is expanded, and whether it
   * should open to the LEFT (the menu is near the right screen edge, so a
   * right-opening submenu would overflow). Both reset each time the menu opens.
   */
  let moveOpen = $state(false);
  let moveLeft = $state(false);
  /**
   * Right-click menu on a folder-tree row. Every row offers "Mark all as read"
   * (for its role, across all accounts on a root or one account on a leaf); a
   * Trash / Spam / Sent row additionally offers "Delete all" (the confirmation
   * below). `accountId` null = the role's root (all accounts), else that one
   * leaf.
   */
  let folderMenu = $state<{
    x: number;
    y: number;
    role: Role;
    accountId: number | null;
  } | null>(null);
  /**
   * Right-click menu on a Feeds-tree row. `feedId` null = the "Feeds" root (all
   * feeds), else that one feed leaf. Offers "Update".
   */
  let feedMenu = $state<{ x: number; y: number; feedId: number | null } | null>(null);
  /**
   * Right-click menu over an image and/or a link in the message frame. It
   * arrives from the main process (app://frame-context-menu, like Ctrl+wheel),
   * because a right-click inside the sealed <iframe> never reaches this
   * document - so the main process forwards the target(s), and we show this
   * menu. Either URL may be set (an image that is itself a link has both), and
   * the items follow: an image gets Save image + Copy image location, a link
   * gets Copy link location. See onFrameContextMenu.
   */
  let frameMenu = $state<{
    x: number;
    y: number;
    imageUrl: string | null;
    linkUrl: string | null;
  } | null>(null);
  /**
   * "Delete all" confirmation: which role's folder to empty (trash / spam /
   * sent) and for one account (`accountId` set) or every account (null).
   */
  let confirmEmpty = $state<{ role: Role; accountId: number | null } | null>(null);
  let mutating = $state(false);
  /**
   * A non-mutating server-touching action is in flight (opening an image full
   * size, which may fetch a remote one). Shows the busy cursor like `mutating`
   * does, but does NOT gate the one-at-a-time message actions.
   */
  let serverBusy = $state(false);
  let actionError = $state('');
  let selectedMessageId = $state<number | null>(null);
  /**
   * The open message. Cached as its own object rather than derived from the
   * list so an active search filter (which narrows `messages`) does NOT blank
   * the reading pane when the open message is filtered out - it keeps showing.
   * Re-bound to the fresh instance whenever it IS present after a reload, and
   * cleared explicitly by delete / reset.
   */
  let selectedMessage = $state<Message | null>(null);
  /**
   * The "Source" modal (the raw RFC 5322 text of a message), opened from the
   * message row menu: the id of the message it shows, null = closed. Closed
   * whenever the selection changes.
   */
  let sourceMessageId = $state<number | null>(null);

  /**
   * The message-font feature (Settings -> Appearance, see msgFont.ts). When ON
   * (`msgFontAuto`), every message opens with the preferred font forced onto it
   * (see MessageFrame's forceDefaultFont) and the reading pane's font toggle
   * (highlighted while forced) or the open message row menu's "Show original
   * font" / "Favorite font" item flips that one message back and forth - a
   * per-message DISPLAY choice, reset to forced whenever the open message
   * changes (the effect below). When OFF, there is no toggle, no menu item and
   * nothing forced: messages keep the system font as their base. It never
   * touches the stored HTML a reply quotes.
   */
  let forceDefaultFont = $state(false);
  /**
   * The two preferences: loaded on mount and re-read on MSG_FONT_EVENT when the
   * settings dialog changes them.
   */
  let msgFontAuto = $state(false);
  let msgFontName = $state('');
  /**
   * Whether the open message sets a font of its own (only then is there an
   * original font to show).
   */
  const openMessageSetsFont = $derived(htmlSetsFont(selectedMessage?.bodyHtml ?? ''));
  $effect(() => {
    selectedMessage?.id; // re-run when the open message changes
    untrack(() => (forceDefaultFont = msgFontAuto));
  });

  async function loadMsgFont() {
    const [auto, name] = await Promise.all([
      invoke<string | null>('settings_get', { key: MSG_FONT_AUTO_KEY }),
      invoke<string | null>('settings_get', { key: MSG_FONT_KEY }),
    ]);
    const wasAuto = msgFontAuto;
    msgFontAuto = auto === '1';
    msgFontName = name ?? '';
    // The auto preference flipped: apply it to the message already open too.
    if (msgFontAuto !== wasAuto) forceDefaultFont = msgFontAuto;
  }

  /**
   * Compose ("+ New Message"): the app's main process opens (or focuses) the
   * separate compose window, which loads the /compose route.
   */
  function newMessage() {
    void openComposePrefill(null);
  }

  /**
   * Reopen the compose window on a saved draft, its fields prefilled (the shape
   * is owned by the compose window, so reply / reply-all / forward reuse this
   * exact path - replyPrefill.ts).
   */
  async function continueDraft() {
    const m = selectedMessage;
    if (m) await openComposePrefill(await withRemoteRule(m, draftPrefill(m)));
  }

  /**
   * The account a message belongs to (its identities drive the "to" shown and
   * reply-all).
   */
  const accountOf = (m: Message) => treeAccounts.find((a) => a.id === m.accountId);

  /**
   * Files opened with the app -> attachments of a new message (the compose
   * window's `attach` prefill only adds files, so a message already being
   * written keeps everything else).
   */
  async function attachOpenedFiles(paths: string[]) {
    const files = await invoke<{ path: string; name: string; size: number }[]>('file_infos', {
      paths,
    });
    if (!files?.length) return;
    await openComposePrefill({ mode: 'attach', attachments: files });
  }

  /**
   * Files opened with this app: .eml files open in the viewer (EmlViewer),
   * anything else becomes the attachments of a new message.
   */
  const isEml = (p: string) => /\.eml$/i.test(p);

  async function openFilesWithApp(paths: string[]) {
    const others = paths.filter((p) => !isEml(p));
    if (others.length) void attachOpenedFiles(others);
    await openEmlFiles(paths.filter(isEml));
  }

  /**
   * Open .eml files in the viewer (EmlViewer), each parsed by the backend.
   */
  async function openEmlFiles(paths: string[]) {
    for (const path of paths) {
      try {
        emlFiles = [...emlFiles, await invokeStrict<EmlFile>('eml_open', { path })];
      } catch (e) {
        actionError = String(e);
      }
    }
  }

  /**
   * The "Open an .eml file…" menu, at the pointer: a right-click on an empty
   * spot - under the folder tree, on the message list's title bar, on the
   * reading pane with no message. Null = closed.
   */
  let emlMenu = $state<{ x: number; y: number } | null>(null);

  function openEmlMenu(e: MouseEvent) {
    // A row's own menu (a folder, a feed) took this right-click, or a text
    // field keeps its own.
    if (e.defaultPrevented) return;
    if ((e.target as Element | null)?.closest('input, textarea, [contenteditable]')) return;
    e.preventDefault();
    msgMenu = null;
    folderMenu = null;
    feedMenu = null;
    frameMenu = null;
    emlMenu = { x: e.clientX, y: e.clientY };
  }

  /**
   * "Open an .eml file…": pick message files, shown in the viewer.
   */
  async function openEmlDialog() {
    const paths: string[] =
      (await mailBridge()?.openFilesDialog?.({ filters: emlFilters() })) ?? [];
    await openEmlFiles(paths.filter(isEml));
  }

  /**
   * Files are dragged over the window: the "Drop to open" overlay shows.
   */
  let dropActive = $state(false);

  const draggingFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');

  function onWindowDragOver(e: DragEvent) {
    if (!draggingFiles(e)) return;
    // Without this the drop would load the file in the window.
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dropActive = true;
  }

  function onWindowDragLeave(e: DragEvent) {
    // No related target = the pointer left the window.
    if (!e.relatedTarget) dropActive = false;
  }

  /**
   * .eml files dropped on the window open in the viewer. Their paths come from
   * the preload (a page only gets the File objects).
   */
  function onWindowDrop(e: DragEvent) {
    if (!draggingFiles(e)) return;
    e.preventDefault();
    dropActive = false;
    const files = [...(e.dataTransfer?.files ?? [])];
    const paths: string[] = mailBridge()?.pathsForFiles?.(files) ?? [];
    const emls = paths.filter(isEml);
    if (emls.length < files.length) {
      actionError = context.t(
        'Only .eml files (email messages) can be opened by dropping them here.',
        'Seuls les fichiers .eml (messages courriel) peuvent être ouverts en les déposant ici.',
        'Nur .eml-Dateien (E-Mail-Nachrichten) lassen sich durch Ablegen hier öffnen.',
        'Solo los archivos .eml (mensajes de correo) se pueden abrir soltándolos aquí.',
        'ここにドロップして開けるのは.emlファイル（メールメッセージ）だけです。',
      );
    }
    void openEmlFiles(emls);
  }

  /**
   * Links opened with this app (it is the user's default email app): a
   * `mailto:` link starts a new message with its recipients, subject and body
   * (mailtoLink.ts) - from the Main account, like New message. One compose
   * window: when several links come at once, the first one opens. The link's
   * Bcc addresses are left out (the composer has no Bcc row, and To / Cc would
   * show them to everyone).
   */
  async function openUrlsWithApp(urls: string[]) {
    const fields = urls.map(parseMailto).find((f) => f !== null);
    if (!fields) return;
    if (fields.bcc.length) {
      logClient('warn', `mailto link: ${fields.bcc.length} Bcc address(es) left out`);
    }
    await openComposePrefill({
      // No such account: the composer takes the Main account (mainFrom).
      accountId: 0,
      fromEmail: '',
      to: fields.to,
      cc: fields.cc,
      subject: fields.subject,
      bodyHtml: textToHtml(fields.body),
      sourceId: null,
    });
  }

  /**
   * The one-time "Open email links with this app?" card
   * (DefaultMailSuggestion.svelte): once there is an account, until the user
   * answers it (here or in Settings > Open with), and only while another app
   * is the default - never in a test run, where it cannot be done.
   */
  let suggestDefaultMail = $state(false);
  let defaultMailChecked = false;

  async function maybeSuggestDefaultMail() {
    if (defaultMailChecked) return;
    defaultMailChecked = true;
    if (await invoke<string | null>('settings_get', { key: SUGGEST_DEFAULT_MAIL_KEY })) return;
    const s = await defaultMailApp('status');
    if (s.state === 'not-default') suggestDefaultMail = true;
    else if (s.state === 'default') {
      void invoke('settings_set', { key: SUGGEST_DEFAULT_MAIL_KEY, value: 'answered' });
    }
  }

  $effect(() => {
    if (treeAccounts.length > 0) void maybeSuggestDefaultMail();
  });

  /**
   * Close the viewer and free its files in the backend.
   */
  function closeEmlViewer() {
    for (const f of emlFiles) void invoke('eml_close', { token: f.token });
    emlFiles = [];
  }

  /**
   * Messages were imported into `role` of `accountId` (the viewer or the folder
   * menu): reload the list when that folder is on screen, and the badges.
   */
  async function afterImport(role: Role, accountId: number) {
    if (selected.role === role && (selected.accountId === null || selected.accountId === accountId))
      await loadMessages();
    await refreshUnread();
  }

  /**
   * The file-type filter of the .eml dialogs.
   */
  const emlFilters = () => [
    {
      name: context.t(
        'Email messages',
        'Messages courriel',
        'E-Mail-Nachrichten',
        'Mensajes de correo',
        'メールメッセージ',
      ),
      extensions: ['eml'],
    },
  ];

  /**
   * "Save as…" from the row menu: the message's raw source as an .eml file,
   * where the native save dialog says (the backend downloads the message first
   * if it never was opened).
   */
  async function saveAsEml(m: Message) {
    try {
      const name = await invokeStrict<string>('message_eml_name', { id: m.id });
      const path = await mailBridge()?.saveDialog?.({ defaultName: name, filters: emlFilters() });
      if (!path) return; // cancelled
      await invokeStrict('message_save_eml', { id: m.id, path });
      showDoneNotice(
        context.t(
          'Message saved.',
          'Message enregistré.',
          'Nachricht gespeichert.',
          'Mensaje guardado.',
          'メッセージを保存しました。',
        ),
      );
    } catch (e) {
      actionError = String(e);
    }
  }

  /**
   * "Print…" from the row menu, or Ctrl/Cmd+P on the selected message
   * (printSelected): a header + the body, as it shows on screen (remote images
   * only for an allowed sender, the favorite font when forced), printed by the
   * main process through the system print dialog (printMessage.ts,
   * electron/email-client.cjs `email:print`). The body is downloaded first if
   * the message never was opened.
   */
  async function printMessage(target: Message) {
    const bridge = mailBridge();
    if (!bridge?.print) {
      actionError = context.t(
        'Printing is only available in the app.',
        "L'impression n'est disponible que dans l'application.",
        'Drucken ist nur in der App verfügbar.',
        'La impresión solo está disponible en la app.',
        '印刷はアプリでのみ利用できます。',
      );
      return;
    }
    const m = await ensureBody(target);
    if (!m) return; // ensureBody reported the failure
    const isOpen = m.id === selectedMessageId;
    const html = buildPrintDocument(m, {
      allowRemote: await remoteAllowedFor(m),
      fontName: msgFontAuto ? msgFontName : '',
      // The open message's own toggle; any other one opens forced when the
      // feature is on.
      forceFont: isOpen ? forceDefaultFont : msgFontAuto,
      lang: context.getCurrentLang(),
    });
    // The subject names the PDF when no printer is installed (the main process
    // saves one instead).
    const r = (await bridge.print(html, m.subject)) as { ok: boolean; reason?: string } | undefined;
    if (r && !r.ok && r.reason !== 'busy' && !/cancel/i.test(r.reason ?? '')) {
      actionError = context.t(
        `The message could not be printed: ${r.reason}`,
        `Le message n'a pas pu être imprimé : ${r.reason}`,
        `Die Nachricht konnte nicht gedruckt werden: ${r.reason}`,
        `No se pudo imprimir el mensaje: ${r.reason}`,
        `メッセージを印刷できませんでした：${r.reason}`,
      );
    }
  }

  /**
   * The shortcut shown beside the row menu's "Print…".
   */
  const printKeyLabel =
    typeof window !== 'undefined' && window.tweakable?.platform === 'darwin' ? '⌘P' : 'Ctrl+P';

  /**
   * Ctrl/Cmd+P (the keydown below, or `app://print` from the main process when
   * the focus is in the message frame): print the selected message - only in
   * the mail view, with no menu or dialog up.
   */
  function printSelected() {
    if (viewMode !== 'mail' || !selectedMessage) return;
    if (msgMenu || frameMenu || folderMenu || feedMenu || confirmEmpty) return;
    if (sourceMessageId !== null || emlFiles.length) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    void printMessage(selectedMessage);
  }

  /**
   * The account a folder-menu import goes to: the row's own, or on a root row
   * the only account (with several, a root row is ambiguous - the menu then
   * offers no import there).
   */
  const importAccountId = (accountId: number | null): number | null =>
    accountId ?? (treeAccounts.length === 1 ? treeAccounts[0].id : null);

  /**
   * While a folder-menu import runs: "Importing N messages into <folder>…",
   * shown with a spinner under the folder tree like the sync progress ('' =
   * none).
   */
  let importStatus = $state('');

  /**
   * "Import messages…" from the folder menu: pick .eml files, the backend
   * APPENDs them to that folder on the server (as read, with their own dates)
   * and lists them.
   */
  async function importIntoFolder(role: Role, accountId: number) {
    const paths: string[] =
      (await mailBridge()?.openFilesDialog?.({ filters: emlFilters() })) ?? [];
    if (!paths.length || mutating) return;
    mutating = true;
    actionError = '';
    const folder = roleLabel(context, role);
    importStatus =
      paths.length === 1
        ? context.t(
            `Importing 1 message into ${folder}…`,
            `Importation d'un message dans ${folder}…`,
            `1 Nachricht wird in ${folder} importiert…`,
            `Importando 1 mensaje en ${folder}…`,
            `1件のメッセージを${folder}にインポートしています…`,
          )
        : context.t(
            `Importing ${paths.length} messages into ${folder}…`,
            `Importation de ${paths.length} messages dans ${folder}…`,
            `${paths.length} Nachrichten werden in ${folder} importiert…`,
            `Importando ${paths.length} mensajes en ${folder}…`,
            `${paths.length}件のメッセージを${folder}にインポートしています…`,
          );
    try {
      const r = await invokeStrict<{ imported: number; warning: string }>('folder_import_eml', {
        role,
        accountId,
        paths,
      });
      importStatus = ''; // done on the server - the green notice takes over
      const n = r.imported;
      if (n > 0)
        showDoneNotice(
          n === 1
            ? context.t(
                '1 message imported.',
                '1 message importé.',
                '1 Nachricht importiert.',
                '1 mensaje importado.',
                '1件のメッセージをインポートしました。',
              )
            : context.t(
                `${n} messages imported.`,
                `${n} messages importés.`,
                `${n} Nachrichten importiert.`,
                `${n} mensajes importados.`,
                `${n}件のメッセージをインポートしました。`,
              ),
        );
      // Accepted by the server but not in the folder (e.g. Gmail already holds
      // that message).
      if (r.warning) actionError = r.warning;
      await afterImport(role, accountId);
    } catch (e) {
      actionError = String(e);
    } finally {
      mutating = false;
      importStatus = '';
    }
  }

  /**
   * Hand a prefill to the compose window (build-or-focus) - null for a blank
   * new message.
   * The shared path of New message, Continue-draft and reply / reply-all /
   * forward.
   */
  async function openComposePrefill(
    prefill: ComposePrefill | { mode: 'attach'; attachments: ComposePrefill['attachments'] } | null,
  ) {
    const bridge = mailBridge();
    if (!bridge?.openCompose) {
      actionError = context.t(
        'The compose window is only available in the app.',
        "La fenêtre de rédaction n'est disponible que dans l'application.",
        'Das Fenster zum Verfassen ist nur in der App verfügbar.',
        'La ventana de redacción solo está disponible en la app.',
        '作成ウィンドウはアプリでのみ利用できます。',
      );
      return;
    }
    try {
      // A plain copy: a prefill can carry the open message's fields
      // (Continue-draft passes its recipient arrays), which are $state proxies,
      // and Electron's contextBridge cannot clone a proxy ("An object could not
      // be cloned") - the window would silently never open.
      await bridge.openCompose($state.snapshot(prefill));
    } catch (e) {
      logClient('error', `open compose window failed: ${String(e)}`);
      actionError = String(e);
    }
  }

  /**
   * Make sure a message's body is downloaded before reply/forward quote it. A
   * list row opened before already carries its body (messages_list returns it);
   * a never-opened row (the row-menu Reply/Forward acts on the row under the
   * pointer, which need not be the selected/open one) is fetched once here -
   * a genuine network round trip on first open, so `serverBusy` shows the busy
   * cursor. Returns the body-complete message, or null if the fetch failed.
   */
  async function ensureBody(m: Message): Promise<Message | null> {
    if (m.bodyLoaded) return m;
    serverBusy = true;
    try {
      const full = await invokeStrict<Message>('message_body', { id: m.id });
      if (full) {
        // Keep the list row in step so a later open is instant.
        const row = messages.find((x) => x.id === full.id);
        if (row) {
          row.body = full.body;
          row.bodyHtml = full.bodyHtml;
          row.attachments = full.attachments;
          row.hasAttachments = full.hasAttachments;
          row.bodyLoaded = true;
        }
      }
      return full ?? m;
    } catch (e) {
      actionError = String(e);
      return null;
    } finally {
      serverBusy = false;
    }
  }

  /**
   * Reply (all = false) or Reply to all (all = true) to `target` - the open
   * message by default, or a specific row (the row menu passes the message
   * under the pointer).
   */
  async function reply(all: boolean, target: Message | null = selectedMessage) {
    if (!target) return;
    const m = await ensureBody(target);
    if (m)
      await openComposePrefill(
        await withRemoteRule(m, replyPrefill(context, m, accountOf(m), all)),
      );
  }

  /**
   * Forward `target` (the open message by default, or a specific row from the
   * row menu), with the original attachments re-attached (the backend writes
   * them to temp files and hands back the same path/name/size shape the attach
   * picker uses).
   */
  async function forward(target: Message | null = selectedMessage) {
    if (!target) return;
    const m = await ensureBody(target);
    if (!m) return;
    let attachments: { path: string; name: string; size: number }[] = [];
    try {
      attachments = (await invoke('forward_attachments', { messageId: m.id })) ?? [];
    } catch (e) {
      // A failure to prepare the files must not block forwarding the text - log
      // it and carry on with the body, just without the attachments.
      logClient('error', `forward attachments failed: ${String(e)}`);
    }
    await openComposePrefill(
      await withRemoteRule(m, forwardPrefill(context, m, accountOf(m), attachments)),
    );
  }

  const replyAllApplies = $derived(!!selectedMessage && replyAllMakesSense(selectedMessage));

  /**
   * Remote content (images the reading pane would have to fetch from the
   * network - i.e. the tracking pixel that tells a sender you opened their
   * mail). Blocked by default; a sender is allowed once, in the
   * `sender_permissions` table, and every later message of theirs renders
   * straight away.
   *
   * `remoteAllowed` drives the frame's CSP; `remoteBlocked` is true only when
   * the open message actually HAS remote content that is being withheld, which
   * is what puts the yellow bar up. Both are recomputed for every open message
   * (see applyRemotePolicy) and reset while a message is loading.
   */
  let remoteAllowed = $state(false);
  let remoteBlocked = $state(false);
  /**
   * The allow-scope options for the blocked sender, from `sender_scopes`
   * (senderChoice.svelte.ts).
   * Drives the yellow bar's choice of buttons; null while nothing is blocked.
   */
  let remoteScopes = $state<SenderScopes | null>(null);

  /**
   * The choices the "Allow" flow offers (scopeOptions). One option (freemail /
   * no domain) skips the modal.
   */
  const remoteAllowOptions = $derived(
    scopeOptions(context, remoteScopes?.address || senderKey(selectedMessage), remoteScopes),
  );

  /**
   * The chooser modal is only up when there is a real choice (> 1 option).
   */
  let remoteModalOpen = $state(false);

  /**
   * The yellow bar's "Allow" click: when there is a single grain (a freemail
   * sender, or the scopes have not loaded), allow it outright; otherwise open
   * the modal so the user picks address vs domain.
   */
  function openAllowFlow() {
    const opts = remoteAllowOptions;
    if (opts.length <= 1) {
      void allowRemoteImages(opts[0]?.key ?? senderKey(selectedMessage));
      return;
    }
    remoteModalOpen = true;
  }

  /**
   * A row picked in the modal.
   */
  function chooseAllow(key: string) {
    remoteModalOpen = false;
    void allowRemoteImages(key);
  }

  /**
   * "Not spam" (the reading pane's button, or the row menu in the Spam view).
   * Mirrors the images "Allow" flow - pick a grain (address / domain) with the
   * same modal - but the effect is to trust the sender for spam-rescue (added
   * to known addresses) AND move the message to the Inbox (which also trains
   * the server).
   */
  const notSpamChoice = new SenderChoice(context, (key, id) => void applyNotSpam(key, id));

  function notSpam(m: Message | null = selectedMessage) {
    if (m) void notSpamChoice.start(m.id, senderKey(m));
  }

  /**
   * Trust `key` (an address or a domain) by adding it to the known-addresses
   * list, then move the message out of Spam into the Inbox - optimistic, like
   * markSpam in reverse (the move also trains the server's "not spam" signal).
   */
  async function applyNotSpam(key: string, id: number) {
    actionError = '';
    if (key) {
      try {
        await invokeStrict('known_address_create', { input: { email: key, displayName: '' } });
        // "Not spam" wins over a prior block on the same grain: unblock it.
        await invokeStrict('blocked_sender_forget', { email: key });
      } catch (e) {
        // Trusting the sender is best-effort; the move below is the real
        // action.
        actionError = String(e);
      }
    }
    const unread = removalUnreadAdj(findMessage(id), 'inbox');
    dropOpenMessage(id);
    ops.enqueue({
      removes: [id],
      unread,
      lands: 'inbox',
      label: `not-spam #${id}`,
      run: () => invokeStrict('message_move', { id, role: 'inbox' }),
    });
  }

  /**
   * "Block sender" (row context menu, Inbox view) - the inverse of "Not spam".
   * Pick a grain with the same chooser, add it to the block list (so future
   * mail from it is auto-moved to Spam on sync), and move this message to Spam
   * now.
   */
  const blockChoice = new SenderChoice(context, (key, id) => void applyBlock(key, id));

  function blockSender(m: Message) {
    void blockChoice.start(m.id, senderKey(m));
  }

  async function applyBlock(key: string, id: number) {
    actionError = '';
    if (key) {
      try {
        await invokeStrict('blocked_sender_create', { input: { email: key, displayName: '' } });
        // A block wins over trust: drop the same grain from the known-addresses
        // list.
        await invokeStrict('known_address_forget', { email: key });
      } catch (e) {
        actionError = String(e);
      }
    }
    // In the Spam / Trash view the message is already out of the Inbox, so
    // "Block sender" only adds the rule and leaves it where it is (a move to
    // Spam would be a no-op or, from Spam, an error) - in Spam it is still
    // marked read, like the sync does to a blocked sender's Spam mail.
    // Elsewhere (the Inbox) it also moves the message to Spam now, marked read,
    // optimistically like markSpam.
    if (selected.role === 'trash') return;
    if (selected.role === 'spam') {
      const m = findMessage(id);
      if (m?.unread) setRead(m, true);
      return;
    }
    // Lands in Spam already read, so only the Inbox badge drops (no Spam +1).
    const unread = removalUnreadAdj(findMessage(id), null);
    dropOpenMessage(id);
    ops.enqueue({
      removes: [id],
      unread,
      lands: 'spam',
      label: `block #${id}`,
      run: async () => {
        // Mark read first: the move carries the flag (server MOVE and the local
        // mirror alike), so it arrives in Spam read. Absolute, so a retry is
        // safe.
        await invokeStrict('message_set_read', { id, read: true });
        return invokeStrict('message_move', { id, role: 'spam' });
      },
    });
  }

  /**
   * Search over the current message list (subject / sender / body, done in the
   * DB - see loadMessages). The magnifier button toggles the input open; the
   * query is debounced before it hits the backend. Empty query = the full list.
   */
  let searchOpen = $state(false);
  let searchQuery = $state('');
  /**
   * The search as typed, without its outer spaces: what the list is searched
   * for (the empty-list text quotes it).
   */
  const trimmedQuery = $derived(searchQuery.trim());
  /**
   * The search bar's count of the messages found.
   */
  const foundText = $derived.by(() => {
    const n = messages.length;
    return context.t(
      `${n} found`,
      `${n} ${n > 1 ? 'trouvés' : 'trouvé'}`,
      `${n} gefunden`,
      `${n} ${n === 1 ? 'encontrado' : 'encontrados'}`,
      `${n}件見つかりました`,
    );
  });
  let searchInput = $state<HTMLInputElement | null>(null);
  /**
   * The message list's scroll container, so a fresh list can be parked at its
   * end (see scrollListToEnd).
   */
  let listBody = $state<HTMLElement | null>(null);
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The query the list on screen was actually built with (set by loadMessages,
   * so it can never drift from what was sent to the DB - the input itself runs
   * ahead of it, being debounced). The reading pane highlights it in the open
   * message: a row kept for a hit in its content shows where that hit is.
   */
  let searchApplied = $state('');

  // Find-in-the-open-message (Ctrl+F / the reading-pane magnifier) is
  // <ReadingPane>'s: it owns the find bar, its state and the body highlighting.
  // The page only feeds it the LIST search's query as `baseTerm` (so a row kept
  // for a content hit opens with that hit marked) and opens its bar via
  // readingPaneRef.openFind() (Ctrl+F / app://find below).

  /**
   * The date shown in the list AND the reading-pane header.
   */
  const formatDate = (secs: number) => listDate(context, secs);

  /**
   * Load the message list from the DB for the folder-tree selection: one role,
   * and either every account (the unified view - the tree root) or just the
   * selected one. The search query is applied in the DB too, so it does not
   * depend on the rows being in memory.
   *
   * A search clears the open message - its content leaves the reading pane so
   * it is never left showing next to an unrelated result set. With no query the
   * selection is kept and re-bound to the fresh instance when still present;
   * explicit delete clears the selection itself.
   *
   * `toEnd` scrolls the list to the newest mail once the rows are on screen
   * (see scrollToNewest). Only the loads that present a NEW list ask for it -
   * app start and a folder/account change - never the ones that refresh the
   * list already on screen (a search, a sync, a delete), which would yank the
   * view out from under you.
   */
  async function loadMessages(toEnd = false) {
    const q = trimmedQuery;
    // A changed query means a different set of rows around whatever stays
    // selected - see the scroll at the end.
    const queryChanged = q !== searchApplied;
    // What the reading pane highlights while no explicit find is running (see
    // bodyTerm) - assigned here so it always describes the list on screen.
    searchApplied = q;
    const list = await invoke<Message[]>('messages_list', {
      role: selected.role,
      accountId: selected.accountId,
      query: q || null,
    });
    // Keep hiding rows whose optimistic delete/spam op is still in flight: the
    // message is on the server until the op lands, so a reload (a sync/poll)
    // would otherwise flicker it back in. See the op queue's `hidden`.
    let rows = list ?? [];
    // The same for a whole folder whose "Delete all" is still in flight.
    rows = rows.filter((m) => !ops.hidden.has(m.id) && !ops.folderHidden(m, selected.role));
    // Likewise keep the read flag of a mark-read / unread op still in flight:
    // the DB row changes only once the server accepted it, so a reload in
    // between (a sync's) would bold again a message you just opened.
    for (const m of rows) {
      const unread = ops.unreadFlag(m, selected.role);
      if (unread !== undefined) m.unread = unread;
    }
    messages = rows;
    if (q !== '') {
      selectedMessageId = null;
      selectedMessage = null;
    } else if (selectedMessageId !== null) {
      const found = messages.find((m) => m.id === selectedMessageId);
      // Refresh the open message's flags from the reloaded row - but never
      // REPLACE it with that row once it has been downloaded: a list row
      // carries no attachments, so swapping it in would empty the attachments
      // bar behind your back on the next sync.
      if (found && selectedMessage?.bodyLoaded) {
        selectedMessage.unread = found.unread;
        selectedMessage.flagged = found.flagged;
      } else if (found) {
        selectedMessage = found;
      }
    }
    // Keep the tree badges in step with whatever this reload reflects (a sync's
    // new mail, a delete, an emptied Trash, a saved/sent draft).
    // Fire-and-forget
    // - it is an independent read and must not hold up the list.
    void refreshUnread();
    if (toEnd) await scrollToNewest();
    // Clearing (or changing) the query rebuilds the list around a message that
    // stayed selected - it is almost never where it was, so bring it back into
    // view instead of leaving the reading pane showing a message you cannot see
    // in the list. With nothing selected, clearing the query goes to the newest
    // mail instead (see scrollToOpenOrNewest). Only on a query change: a sync
    // or a delete reload must not move the scroll (see the note above).
    else if (queryChanged && q === '') await scrollToOpenOrNewest();
    else if (queryChanged && selectedMessageId !== null) await scrollSelectedIntoView();
  }

  /**
   * Go to the edge where the newest mail sits under the current sort (the
   * bottom for date ascending, the top for date descending / the default) - or
   * the top when sorted by another column.
   */
  async function scrollToNewest() {
    if (newMailEdge() === 'bottom') await scrollListToEnd();
    else await scrollListToStart();
  }

  /**
   * The list was rebuilt around whatever was on screen: a filter came off (the
   * search was cleared, or "unread only" turned off), or the list came back
   * from the Feeds view. Keep the open message in view if there is one,
   * otherwise go to the newest mail.
   */
  async function scrollToOpenOrNewest() {
    if (selectedMessageId !== null) await scrollSelectedIntoView();
    else await scrollToNewest();
  }

  /**
   * Park the message list on its last row.
   *
   * The list is sorted newest-LAST when the date column is ascending, which is
   * the intended everyday view, so the bottom is where the new mail is. It is a
   * literal "scroll to the end", not "find the newest": with any other sort the
   * end is simply the end.
   *
   * `tick()` first - the rows for the list we just assigned are not in the DOM
   * until Svelte has flushed, and scrollHeight before that is the OLD list's.
   */
  async function scrollListToEnd() {
    await tick();
    if (listBody) listBody.scrollTop = listBody.scrollHeight;
  }

  /**
   * Park the message list on its first row. The counterpart to scrollListToEnd,
   * used after a sync when new mail lands at the TOP of the current sort (date
   * descending, or the unsorted newest-first default). `tick()` first for the
   * same reason - the freshly assigned rows are not in the DOM yet.
   */
  async function scrollListToStart() {
    await tick();
    if (listBody) listBody.scrollTop = 0;
  }

  /**
   * Where a newly synced message lands in the list under the current sort, so
   * an Update can bring it into view: the BOTTOM when sorted by date ascending
   * (newest last), the TOP when by date descending or in the unsorted default
   * (the DB order is newest-first). Any other column scatters new mail
   * unpredictably, so we leave the scroll alone (null).
   */
  function newMailEdge(): 'top' | 'bottom' | null {
    if (sortKey === 'date') return sortAsc ? 'bottom' : 'top';
    if (sortKey === null) return 'top';
    return null;
  }

  /**
   * Centre the selected row in the list. `tick()` first for the same reason as
   * scrollListToEnd (the rows of the list we just assigned are not in the DOM
   * until Svelte has flushed), and the scroll is computed against the container
   * rather than done with scrollIntoView, which would also move any other
   * scrollable ancestor. A selection that is not in the new list (nothing
   * matched, or it fell past the row limit) simply leaves the scroll alone; the
   * browser clamps the target for the rows near the two ends.
   */
  async function scrollSelectedIntoView() {
    await tick();
    const el = listBody?.querySelector('.msg-row.selected');
    if (!listBody || !el) return;
    const row = el.getBoundingClientRect();
    const box = listBody.getBoundingClientRect();
    listBody.scrollTop += row.top - box.top - (box.height - row.height) / 2;
  }

  /**
   * Bring the selected row just into view when it is off-screen, scrolling the
   * minimum needed rather than centring - so holding Up/Down feels like a
   * normal list cursor instead of yanking the row to the middle each press. The
   * column header is sticky at the top of `listBody`, so a row scrolled flush
   * to the top would sit under it; subtract its height. tick() first so the
   * moved `.selected` class has landed in the DOM.
   */
  async function scrollSelectedIntoNearestView() {
    await tick();
    const el = listBody?.querySelector('.msg-row.selected') as HTMLElement | null;
    if (!listBody || !el) return;
    const head = listBody.querySelector('.msg-head') as HTMLElement | null;
    const headH = head ? head.getBoundingClientRect().height : 0;
    const row = el.getBoundingClientRect();
    const box = listBody.getBoundingClientRect();
    if (row.top < box.top + headH) listBody.scrollTop += row.top - box.top - headH;
    else if (row.bottom > box.bottom) listBody.scrollTop += row.bottom - box.bottom;
  }

  /**
   * Debounced search: called on every keystroke, re-queries after a short
   * pause.
   */
  function onSearchInput() {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void loadMessages();
    }, 180);
  }

  /**
   * Toggle the search input open/closed. Opening focuses it; closing clears the
   * query and reloads the full list.
   */
  function toggleSearch() {
    searchOpen = !searchOpen;
    if (searchOpen) {
      // Focus once the input is in the DOM.
      queueMicrotask(() => searchInput?.focus());
    } else {
      clearSearch();
    }
  }

  /**
   * Clear the query and reload the full list (leaves the input open).
   */
  function clearSearch() {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (searchQuery === '') return;
    searchQuery = '';
    void loadMessages();
  }

  /**
   * Esc in the search input clears a non-empty query, else closes the search.
   */
  function onSearchKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    if (searchQuery !== '') clearSearch();
    else searchOpen = false;
  }

  /**
   * Select a message and mark it read as soon as it is opened. The local flag
   * is flipped optimistically (deep-reactive $state, so the row un-bolds at
   * once) and the DB is updated in the background. Takes the row's object so
   * the reading pane keeps working even if a later filter drops it from the
   * list.
   *
   * The body is fetched here when this is the first open of that message (the
   * sync only stored its headers): the row is shown immediately with its header
   * details and a "loading" body, then filled in. A late answer is discarded
   * when another message has been selected meanwhile.
   */
  async function selectMessage(m: Message) {
    // Clicking the already-open message does nothing - re-running the body
    // fetch would rebuild the frame and scroll it back to the top for no gain.
    if (selectedMessageId === m.id) return;
    selectedMessageId = m.id;
    selectedMessage = m;
    sourceMessageId = null;
    bodyError = '';
    // Nothing is allowed until this message's sender has been checked, so a
    // frame can never be built with the previous message's permission.
    remoteAllowed = false;
    remoteBlocked = false;
    remoteScopes = null;
    remoteModalOpen = false;
    notSpamChoice.reset();
    blockChoice.reset();
    const wasUnread = m.unread;

    // ALWAYS ask the backend for the full message, even when the body is
    // already downloaded: the list rows do not carry attachments (messages_list
    // leaves them out - the list only needs the paperclip flag), so a row alone
    // would show a message with a paperclip and an empty attachment modal. A
    // cached message stays local (the backend re-parses its stored source);
    // only the first open goes to the server, which is the only time the
    // loading line makes sense.
    bodyLoading = !m.bodyLoaded;
    try {
      const full = await invokeStrict<Message>('message_body', { id: m.id });
      if (selectedMessageId !== m.id) return; // the user moved on
      if (full) {
        selectedMessage = full;
        // Keep the row in the list in step, so re-selecting it is instant.
        const row = messages.find((x) => x.id === full.id);
        if (row) {
          row.body = full.body;
          row.bodyHtml = full.bodyHtml;
          row.attachments = full.attachments;
          row.hasAttachments = full.hasAttachments;
          row.bodyLoaded = true;
        }
      }
    } catch (e) {
      if (selectedMessageId === m.id) bodyError = String(e);
      return; // never mark read what could not be shown
    } finally {
      if (selectedMessageId === m.id) bodyLoading = false;
    }

    // Whether this body's remote content may load - after the body arrived,
    // since the decision needs the HTML itself as well as the sender.
    if (selectedMessageId === m.id) await applyRemotePolicy(m.id);

    // Read = read on the server too. Done AFTER the body arrived, so a message
    // that failed to download is not silently marked, and so the two round
    // trips never overlap on one account.
    if (wasUnread && selectedMessageId === m.id) markOpenedRead(m);
  }

  /**
   * Push `\Seen` for the message that was just opened.
   *
   * The row un-bolds immediately and the write goes onto the op queue. The
   * backend changes the local flag only after the server accepted it, so if the
   * write finally fails, the badges are re-read at once and the row is put
   * right by the next list reload: the local flag never stays out of step with
   * the mailbox.
   *
   * (An `UID FETCH BODY[]` *without* `.PEEK` would have the server set `\Seen`
   * as a side effect of the body download, saving this second connection. Not
   * done: it would make message_body a mutation outside the backend's
   * one-at-a-time mutation rail (withMutationRail), and it cannot serve the
   * already-downloaded case anyway.)
   */
  function markOpenedRead(m: Message) {
    const unread = applyUnread(m.id, false); // un-bold at once
    ops.enqueue({
      removes: [],
      unread,
      readFlag: { ids: [m.id], unread: false },
      label: `mark read #${m.id}`,
      run: () => invokeStrict('message_set_read', { id: m.id, read: true }),
    });
  }

  /**
   * Set one message's read flag on whatever holds a copy of it: the list row
   * and, when it is the open one, the reading pane's own object. Returns the
   * folder-tree unread-badge adjustment the change implies ([] if it did not
   * actually change state), for the caller to hand to ops.enqueue - which
   * applies it optimistically and, crucially, keeps it applied over later DB
   * reads until the queued `\Seen` write settles (see ops.enqueue /
   * refreshUnread). Once it settles the DB read is authoritative, self-healing
   * if the server op ended up failing.
   */
  function applyUnread(id: number, unread: boolean): UnreadAdj[] {
    const row = messages.find((x) => x.id === id);
    const holder = row ?? (selectedMessage?.id === id ? selectedMessage : null);
    const changed = holder ? holder.unread !== unread : false;
    if (row) row.unread = unread;
    if (selectedMessage && selectedMessage.id === id) selectedMessage.unread = unread;
    // The list is filtered by `selected.role`, so a listed/open message's
    // folder role is the current selection; its own accountId picks the child
    // badge.
    return changed && holder
      ? [{ role: selected.role, accountId: holder.accountId, delta: unread ? 1 : -1 }]
      : [];
  }

  /**
   * The bare address of a message's sender, as stored in `sender_permissions`:
   * the permission follows the address, not the display name a sender can
   * change at will. Lowercased here too, so the check matches what the backend
   * normalises the key to.
   */
  function senderKey(m: Message | null): string {
    return m ? parseAddr(m.sender).email.trim().toLowerCase() : '';
  }

  /**
   * May this message's remote images load? The open message's current state (it
   * includes an Allow just clicked), else its sender's rule from the DB. Shared
   * by print and the composer.
   */
  async function remoteAllowedFor(m: Message): Promise<boolean> {
    if (m.id === selectedMessageId) return remoteAllowed;
    const email = senderKey(m);
    return email ? !!(await invoke<boolean>('sender_remote_images', { email })) : false;
  }

  /**
   * A compose prefill quoting `m`, with `m`'s remote-image rule (the composer
   * shows its images only when the reading pane would).
   */
  async function withRemoteRule(m: Message, prefill: ComposePrefill): Promise<ComposePrefill> {
    return { ...prefill, remoteImages: await remoteAllowedFor(m) };
  }

  /**
   * Decide what the open message may load: ask the DB whether its sender is
   * allowed, and put the yellow bar up when the body has remote content that
   * stays blocked. Called once the body is in, and again after an Allow.
   *
   * Guarded on the id, since the DB round trip can outlive the selection.
   */
  async function applyRemotePolicy(id: number) {
    const email = senderKey(selectedMessage);
    const allowed = email ? !!(await invoke<boolean>('sender_remote_images', { email })) : false;
    if (selectedMessageId !== id || !selectedMessage) return;
    remoteAllowed = allowed;
    remoteBlocked = !allowed && hasBlockedRemoteContent(selectedMessage.bodyHtml);
    // Only fetch the scope options when the bar will actually show (a blocked
    // sender), so an already-allowed or image-free message costs nothing extra.
    remoteScopes = null;
    if (remoteBlocked && email) {
      const scopes = await invoke<SenderScopes>('sender_scopes', { email });
      if (selectedMessageId === id) remoteScopes = scopes ?? null;
    }
  }

  /**
   * "Allow" on the yellow bar: remember this decision under the chosen key (the
   * exact address, or a whole domain when the sender varies its local part),
   * then re-render the frame with remote images permitted. The images are shown
   * even if storing the permission failed (that is what was asked for, and the
   * error is reported) - it just won't be remembered for the next message.
   */
  async function allowRemoteImages(key: string) {
    if (!key) return;
    actionError = '';
    try {
      await invokeStrict('sender_set_remote_images', { email: key, allow: true });
    } catch (e) {
      actionError = String(e);
    }
    remoteAllowed = true;
    remoteBlocked = false;
  }

  /**
   * Delete the selected message. Outside Trash this moves it to the account's
   * Trash folder (server-side); inside Trash it deletes it permanently. The
   * backend picks which from the message's own folder role - see
   * message_delete.
   *
   * Optimistic: the row is dropped and the reading pane cleared at once, and
   * the server call is queued in the background (see the op queue). No wait - a
   * failed op is retried, then left for the next sync to restore.
   */
  function deleteSelected() {
    const id = selectedMessageId;
    if (id === null) return;
    // Outside Trash the message moves to Trash (dest = 'trash'); inside Trash
    // it is expunged for good (no destination).
    const unread = removalUnreadAdj(findMessage(id), selected.role === 'trash' ? null : 'trash');
    dropOpenMessage(id);
    ops.enqueue({
      removes: [id],
      unread,
      lands: selected.role === 'trash' ? undefined : 'trash',
      label: `delete #${id}`,
      run: () => invokeStrict('message_delete', { id }),
    });
  }

  /**
   * "Spam" in the reading pane's title bar: move the open message to its
   * account's Spam folder (server-side, like the row menu's "Move to" -> spam).
   * Same optimistic drop + background queue as deleteSelected. Hidden in
   * Drafts/Sent (and in Spam itself, where it would be a no-op) - see below.
   * Also the row menu's "Spam" in the Inbox view, on the row under the pointer
   * (`targetId`).
   */
  function markSpam(targetId: number | null = selectedMessageId) {
    const id = targetId;
    if (id === null) return;
    const unread = removalUnreadAdj(findMessage(id), 'spam');
    dropOpenMessage(id);
    ops.enqueue({
      removes: [id],
      unread,
      lands: 'spam',
      label: `spam #${id}`,
      run: () => invokeStrict('message_move', { id, role: 'spam' }),
    });
  }

  /**
   * The optimistic half shared by delete and spam: hide the row from the list,
   * remember its id so a mid-flight reload keeps it hidden (the op queue's
   * `hidden`), and move the selection to the NEXT row in the on-screen order -
   * falling back to the previous one only when the removed row was the last -
   * so a run of deletes keeps a message open to act on (Thunderbird's
   * behaviour). The actual server op is queued by the caller.
   */
  function dropOpenMessage(id: number) {
    // Work out where the selection lands BEFORE removing the row, using the
    // displayed order (sortedMessages, via siblingMessage) rather than the raw
    // `messages` array - otherwise "next" is the next by insertion order, not
    // the next the user sees.
    const wasSelected = selectedMessageId === id;
    const next = wasSelected ? (siblingMessage(id, 1) ?? siblingMessage(id, -1) ?? null) : null;
    messages = messages.filter((x) => x.id !== id);
    ops.hidden.add(id);
    if (!wasSelected) return;
    if (next) {
      void selectMessage(next);
    } else {
      selectedMessageId = null;
      selectedMessage = null;
    }
  }

  /**
   * Look up a message by id among the loaded rows, or the open one if it is
   * that.
   */
  function findMessage(id: number): Message | undefined {
    return (
      messages.find((x) => x.id === id) ??
      (selectedMessage?.id === id ? selectedMessage : undefined)
    );
  }

  /**
   * The tree-badge adjustment for optimistically removing/moving one message:
   * an unread message leaves its source folder (the current view's role, -1)
   * and, for a MOVE (delete-to-Trash, spam, not-spam, block), lands
   * still-unread in the destination role (+1) - IMAP MOVE keeps the flags. A
   * permanent delete (in Trash) has no destination. Empty for an already-read
   * message: it moves no unread badge. Handed to ops.enqueue so the badges
   * shift with the row instead of lagging until the queued server op lands.
   */
  function removalUnreadAdj(m: Message | undefined, dest: Role | null): UnreadAdj[] {
    if (!m || !m.unread) return [];
    const adjs: UnreadAdj[] = [{ role: selected.role, accountId: m.accountId, delta: -1 }];
    if (dest) adjs.push({ role: dest, accountId: m.accountId, delta: 1 });
    return adjs;
  }

  /**
   * Right-click on a folder-tree row (a role root, or one account leaf). Opens
   * the folder menu (its items are listed at the menu markup). `accountId` null
   * = the root, i.e. every account's folder for the role.
   * With no accounts there is nothing to act on, so no menu.
   */
  function openFolderMenu(e: MouseEvent, role: Role, accountId: number | null) {
    e.preventDefault();
    if (mutating || treeAccounts.length === 0) return;
    folderMenu = { x: e.clientX, y: e.clientY, role, accountId };
  }

  /**
   * Right-click on a Feeds-tree row (the "Feeds" root, or one feed leaf). Opens
   * the feed menu: "Update" and "Mark all as read" (this feed, or all on the
   * root).
   */
  function openFeedMenu(e: MouseEvent, feedId: number | null) {
    e.preventDefault();
    if (feeds.length === 0) return;
    feedMenu = { x: e.clientX, y: e.clientY, feedId };
  }

  /**
   * "Mark all as read" from the feed menu: clear the unread flag on every item
   * of the feed (all feeds on the root, one on a leaf). Local only - a feed has
   * no server to tell; the open feed view reloads off `feeds:read-changed`.
   */
  async function markFeedRead(feedId: number | null) {
    actionError = '';
    try {
      await invokeStrict('feed_mark_all_read', { feedId });
      window.dispatchEvent(new CustomEvent('feeds:read-changed'));
      void refreshUnread(); // cleared unread -> update (hide) the tray
    } catch (e) {
      actionError = String(e);
    }
  }

  /**
   * "Mark all as read" from the folder menu: mark every message in the role's
   * folder `\Seen` on the server (all accounts on a root, one on a leaf).
   * Optimistic AND instant, exactly like the per-message marks and delete/spam:
   * the tree badge(s) and any on-screen rows clear at once and the server write
   * goes onto the background op queue, so there is no `mutating`, no busy
   * cursor and no wait on the IMAP round trip. It self-heals on the next sync
   * if the queued write ends up failing.
   */
  function markFolderRead(role: Role, accountId: number | null) {
    const showing =
      selected.role === role &&
      (accountId === null || selected.accountId === null || selected.accountId === accountId);
    // The badge zero rides on the op (op.unread, a -count delta per affected
    // account), so it is re-applied on top of any DB read that races the
    // in-flight write - a folder switch, a sync - instead of flashing the old
    // count back the moment you leave the folder.
    const unread: UnreadAdj[] = [];
    for (const c of unreadCounts)
      if (c.role === role && (accountId === null || c.accountId === accountId) && c.count > 0)
        unread.push({ role, accountId: c.accountId, delta: -c.count });
    // Un-bold the rows on screen that belong to the marked folder.
    if (showing)
      for (const m of messages)
        if (accountId === null || m.accountId === accountId) m.unread = false;
    if (
      selectedMessage &&
      (accountId === null || selectedMessage.accountId === accountId) &&
      showing
    )
      selectedMessage.unread = false;
    // The queued write settles in the background; the queue's settle hook
    // (refreshUnread) reconciles the badges, and the rows self-heal on the next
    // sync if it fails (mark_folder_read only writes the local rows after the
    // IMAP write lands).
    ops.enqueue({
      removes: [],
      unread,
      readFlag: { role, accountId, unread: false },
      label: `mark folder read ${role}${accountId === null ? '' : ` #${accountId}`}`,
      run: () => invokeStrict('mark_folder_read', { role, accountId }),
    });
  }

  /**
   * Empty a folder after the confirmation was accepted. Optimistic, like delete
   * and "Mark all as read": the dialog closes, the folder's rows leave the list
   * and its unread badge clears at once, and the backend's folder_empty - a
   * permanent expunge for trash / spam, a MOVE to Trash for sent - runs on the
   * background op queue (a big folder can take the server a long while). The
   * op's `hidesFolder` keeps the rows hidden over any reload until it settles;
   * a final failure lifts that, and the next sync shows the true state. Sent
   * landing in a Trash on screen reloads it (`lands`).
   */
  function emptyFolderConfirmed() {
    if (!confirmEmpty) return;
    const { role, accountId } = confirmEmpty;
    confirmEmpty = null;
    const emptied = (aid: number) => accountId === null || aid === accountId;
    // The badge zero rides on the op (like markFolderRead), so a DB read that
    // races the in-flight empty cannot flash the old count back. Sent moves to
    // Trash flags and all, so its unread count lands there.
    const unread: UnreadAdj[] = [];
    for (const c of unreadCounts) {
      if (c.role !== role || !emptied(c.accountId) || c.count === 0) continue;
      unread.push({ role, accountId: c.accountId, delta: -c.count });
      if (role === 'sent') unread.push({ role: 'trash', accountId: c.accountId, delta: c.count });
    }
    if (selected.role === role) {
      messages = messages.filter((m) => !emptied(m.accountId));
      if (selectedMessage && emptied(selectedMessage.accountId)) {
        selectedMessageId = null;
        selectedMessage = null;
      }
    }
    ops.enqueue({
      removes: [],
      unread,
      hidesFolder: { role, accountId },
      lands: role === 'sent' ? 'trash' : undefined,
      label: `empty ${role}${accountId === null ? '' : ` #${accountId}`}`,
      run: () => invokeStrict('folder_empty', { role, accountId }),
    });
  }

  /**
   * Right-click on a message row. Deliberately does NOT change the selection:
   * the menu acts on the row under the pointer, and selecting would download
   * that message's body just to flip a flag. The targeted row is outlined
   * instead, so it is obvious what the menu applies to.
   */
  function openMsgMenu(e: MouseEvent, message: Message) {
    e.preventDefault();
    if (mutating) return;
    moveOpen = false;
    // Open the "Move to" flyout leftward when the menu sits close to the right
    // edge (the menu is ~150px, its submenu ~150px, so ~320px is needed to its
    // right to show it without spilling off-screen).
    moveLeft = e.clientX + 320 > window.innerWidth;
    msgMenu = { x: e.clientX, y: e.clientY, message };
  }

  /**
   * Move one message to another folder (role) of its own account - the row
   * menu's "Move to". Like delete's move-to-Trash but to an arbitrary role: the
   * backend moves it server-side, drops the source row and folds the
   * destination folder in, carrying the downloaded body across. Unlike delete /
   * spam it waits on the server (`mutating` disables the other waiting actions
   * meanwhile).
   */
  async function moveMessage(m: Message, role: Role) {
    if (mutating) return;
    mutating = true;
    actionError = '';
    try {
      await invokeStrict('message_move', { id: m.id, role });
      // The message left the current view; drop it from the list (and clear the
      // reading pane if it was the open one), matching what delete does.
      messages = messages.filter((x) => x.id !== m.id);
      if (selectedMessageId === m.id) {
        selectedMessageId = null;
        selectedMessage = null;
      }
    } catch (e) {
      actionError = String(e);
    } finally {
      mutating = false;
      // The message left this role for another - both badges shift.
      void refreshUnread();
    }
  }

  /**
   * Mark one message read / unread. Optimistic: the row flips at once and the
   * write goes onto the op queue. The backend writes `\Seen` to the SERVER
   * first and only then updates the local row, so the DB holds what the mailbox
   * holds - a purely local flag would just revert on the next sync.
   *
   * `read` is the state to END UP in, not a toggle: the server is told to have
   * that flag set or cleared whatever it currently holds (`UID STORE +/-FLAGS`
   * is absolute), so a state changed by another client since the last sync is
   * simply overwritten. That is why the menu can offer a single entry, chosen
   * from what the row shows.
   */
  function setRead(m: Message, read: boolean) {
    const unread = applyUnread(m.id, !read); // flip the row at once
    ops.enqueue({
      removes: [],
      unread,
      readFlag: { ids: [m.id], unread: !read },
      label: `set read=${read} #${m.id}`,
      run: () => invokeStrict('message_set_read', { id: m.id, read }),
    });
  }

  /**
   * Sorting. Clicking a column header sorts by that column; clicking the active
   * one flips the direction. Only one column sorts at a time. Text compares are
   * case- AND accent-insensitive (Intl.Collator `base` sensitivity), so "e" and
   * "é" group together; the attachment column sorts on the boolean flag.
   * SORT_KEYS / SortKey / the row shape are shared with the feeds list (see
   * messageList.ts); the mail list keeps its own comparator below over the
   * richer Message type.
   */
  let sortKey = $state<SortKey | null>(null);
  let sortAsc = $state(true);

  /**
   * "Unread only" filter (the toggle in the list header, left of "+ New
   * Message").
   * When on, the list shows only unread messages - except the currently open
   * one, which stays visible after it is marked read on open so reading it does
   * not make the row vanish out from under the pointer. Persisted in the
   * `layout` blob.
   */
  let unreadOnly = $state(false);

  /**
   * The toggle's click. Turning the filter ON closes the open message when it
   * is already read, so the list really shows unread mail only (a message read
   * while the filter is on still stays, per the rule above). Turning it OFF
   * scrolls the grown list (see scrollToOpenOrNewest).
   */
  function toggleUnreadOnly() {
    unreadOnly = !unreadOnly;
    if (!unreadOnly) {
      void scrollToOpenOrNewest();
      return;
    }
    if (selectedMessageId === null) return;
    const open = messages.find((m) => m.id === selectedMessageId) ?? selectedMessage;
    if (open && !open.unread) {
      selectedMessageId = null;
      selectedMessage = null;
      sourceMessageId = null;
      bodyError = '';
    }
  }

  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

  function sortBy(key: SortKey) {
    if (sortKey === key) sortAsc = !sortAsc;
    else {
      sortKey = key;
      sortAsc = true;
    }
  }

  /**
   * The list source after the "unread only" filter (the open message is kept so
   * reading it does not drop the row). sortedMessages sorts this.
   */
  const filteredMessages = $derived(
    unreadOnly ? messages.filter((m) => m.unread || m.id === selectedMessageId) : messages,
  );

  const sortedMessages = $derived.by(() => {
    if (!sortKey) return filteredMessages;
    const key = sortKey;
    const dir = sortAsc ? 1 : -1;
    return [...filteredMessages].sort((a, b) => {
      let cmp: number;
      if (key === 'attachments') cmp = Number(a.hasAttachments) - Number(b.hasAttachments);
      else if (key === 'date') cmp = a.internalDate - b.internalDate;
      // The sender column shows the recipient in the Sent/Drafts views, so sort
      // by whichever field is on screen.
      else if (key === 'sender' && showRecipient) cmp = collator.compare(a.recipient, b.recipient);
      else cmp = collator.compare(a[key], b[key]);
      return cmp * dir;
    });
  });

  /**
   * Map a Message to the shared list-row shape for <MessageList>, and the
   * sorted rows the table renders. onselect/oncontextmenu get a row id back, so
   * a small lookup returns the full Message. In the Sent/Drafts views the
   * sender column carries the recipient (see `showRecipient`).
   */
  function toRow(m: Message): ListRow {
    return {
      id: m.id,
      hasAttachment: m.hasAttachments,
      subject: m.subject,
      sender: showRecipient ? m.recipient : m.sender,
      date: m.internalDate,
      unread: m.unread,
    };
  }
  const mailRows = $derived(sortedMessages.map(toRow));
  const messageById = (id: number) => messages.find((m) => m.id === id) ?? null;

  /**
   * The message directly before (dir = -1) or after (dir = +1) `id` in the list
   * as it is displayed - sortedMessages, NOT the raw `messages` array, so it
   * follows the on-screen order the user sees. null at the two ends (or when
   * the id is not in the current list). Used by the Up/Down arrow navigation
   * and by the post-delete/spam "select the next row" behaviour.
   */
  function siblingMessage(id: number, dir: 1 | -1): Message | null {
    const list = sortedMessages;
    const i = list.findIndex((m) => m.id === id);
    if (i < 0) return null;
    return list[i + dir] ?? null;
  }

  /**
   * The folder tree (FolderTree.svelte): the accounts it hangs under each role,
   * and which roots are open.
   */
  let treeAccounts = $state<TreeAccount[]>([]);
  let expandedRoles = $state<Record<string, boolean>>({});

  /**
   * Unread counts for the tree badges, one row per (role, account) that has any
   * unread mail (from the DB - the mirror of the server's `\Seen` flags). A
   * root badge sums its role's rows; a child badge is one account's row.
   * Refreshed by refreshUnread() after anything that can change read state
   * (sync, open, mark read/unread, delete, move).
   */
  let unreadCounts = $state<UnreadCount[]>([]);

  /**
   * The unread tray icon is shown (by the app's main process) exactly when any
   * inbox holds unread mail OR any feed has unread items; we mirror that same
   * condition from `unreadCounts` (inbox rows + the synthetic `feeds` row) and
   * chime on the moment it flips false -> true (the icon appearing), the very
   * first load at startup included. Doing the edge detection here - rather than
   * off a backend event - keeps the sound in the page (no native audio library,
   * the wav is a self-hosted static asset) and sidesteps the
   * event-lost-before-listener race that would otherwise miss the startup
   * chime.
   */
  let trayShown = false;
  /**
   * The new-mail chime: a self-hosted WAV played by the page (the window allows
   * audio without a user gesture - the autoplayPolicy in
   * electron/email-client.cjs). A failure (no audio device) is logged and
   * swallowed - the chime is a nicety, never worth surfacing.
   */
  let chime: HTMLAudioElement | null = null;

  function playChime(reason = 'auto') {
    try {
      chime ??= new Audio('/sounds/new-mail.ogg');
      chime.currentTime = 0;
      void chime
        .play()
        .catch((e) => logClient('warn', `chime (${reason}) failed: ${String(e)}`, 'sound'));
    } catch (e) {
      logClient('warn', `chime (${reason}) failed: ${String(e)}`, 'sound');
    }
  }

  /**
   * The "Blink tray icon" preference (Settings > General, Linux): off by
   * default = the steady (Active) icon; on = the desktop's "needs attention"
   * state. Re-read when Settings changes it.
   */
  let trayBlink = $state(false);
  /**
   * The tray waits for the preference, so its first icon already has the right
   * status.
   */
  let trayPrefLoaded = $state(false);

  async function loadTrayPref() {
    const v = await invoke<string | null>('settings_get', { key: 'traySteady' });
    trayBlink = v === '0' || v === 'false';
    trayPrefLoaded = true;
  }

  /**
   * Pull the authoritative counts from the DB, then re-apply the optimistic
   * badge change of every op still in flight - so a DB read that races them
   * (this runs on a folder switch and after a sync, both of which can fire
   * while a queued write is still pending) does not drop a change already
   * shown, e.g. flashing a pill back that "mark all as read" had just cleared.
   * An op's adjustment leaves the queue the instant it settles (the queue drops
   * it, then calls this), after which the DB is authoritative: correct on
   * success (DB now updated) and on failure (DB unchanged, so the badge reverts
   * to the true state). It only writes `unreadCounts`; the tray icon and chime
   * are driven off that state by the $effect below, so they react the same way
   * whether the change came from a DB read or from an in-flight op's
   * adjustment.
   */
  async function refreshUnread() {
    const list = await invoke<UnreadCount[]>('unread_counts');
    if (!list) return;
    const pending = ops.pendingUnread();
    unreadCounts = applyUnreadAdj(list, pending);
  }

  /**
   * Apply optimistic (role, account) unread deltas onto a base count set,
   * returning a NEW array (the caller assigns it to `unreadCounts`). Deltas are
   * summed per key and clamped ONCE at 0 - clamping each step would mishandle a
   * -N then +M on the same key. A key with no base row is created when its net
   * delta is positive.
   */
  function applyUnreadAdj(base: UnreadCount[], adjs: UnreadAdj[]): UnreadCount[] {
    if (adjs.length === 0) return base;
    const out = base.map((c) => ({ ...c }));
    const sums: Record<string, number> = {};
    for (const a of adjs) {
      const k = `${a.role} ${a.accountId}`;
      sums[k] = (sums[k] ?? 0) + a.delta;
    }
    for (const [k, delta] of Object.entries(sums)) {
      if (delta === 0) continue;
      const sep = k.indexOf(' ');
      const role = k.slice(0, sep);
      const accountId = Number(k.slice(sep + 1));
      const c = out.find((x) => x.role === role && x.accountId === accountId);
      if (c) c.count = Math.max(0, c.count + delta);
      else if (delta > 0) out.push({ role, accountId, count: delta });
    }
    return out;
  }

  /**
   * The notification total: inbox mail and feed items count the same (the
   * backend adds a synthetic `feeds` row - see unread_counts). Derived from
   * `unreadCounts` so it moves with BOTH an authoritative refreshUnread AND an
   * optimistic bump, which is what lets the tray/chime react at once to a local
   * mark read/unread.
   */
  const notifyUnread = $derived(
    unreadCounts.reduce((n, c) => (c.role === 'inbox' || c.role === 'feeds' ? n + c.count : n), 0),
  );

  // Drive the tray icon + new-mail chime off that total: the icon is shown
  // while it is > 0 and the chime fires on the false -> true edge (the icon
  // appearing), the very first load at startup included. Pushing the icon state
  // from here - not only from the backend's own unread_counts round trip - is
  // what makes an OPTIMISTIC read-state change flip it immediately, instead of
  // waiting for the queued server op to settle; the next refreshUnread
  // reconciles to the truth.
  // A decrease (reading, deleting, mark-all-read) only takes it true -> false,
  // so it never chimes - a single edge test covers every case.
  $effect(() => {
    if (!trayPrefLoaded) return;
    const shown = notifyUnread > 0;
    if (shown === trayShown) return;
    trayShown = shown;
    if (shown) playChime('unread');
    mailBridge()?.setUnreadTray?.({ show: shown, steady: !trayBlink });
  });

  // A changed blink preference applies to an icon already shown.
  $effect(() => {
    const steady = !trayBlink;
    untrack(() => {
      if (trayShown) mailBridge()?.setUnreadTray?.({ show: true, steady });
    });
  });

  /**
   * `accountId` null = the role's root (all accounts).
   */
  let selected = $state<{ role: Role; accountId: number | null }>({
    role: 'inbox',
    accountId: null,
  });

  /**
   * In the Sent and Drafts views the recipient, not the sender, is the party of
   * interest, so the message list's "Sender" column becomes a "To" column
   * showing the recipient (both the row value in `toRow` and the sort in
   * `sortedMessages`).
   */
  const showRecipient = $derived(selected.role === 'sent' || selected.role === 'drafts');

  /**
   * Which side the right pane shows: the mail list/reading pane, or the feeds
   * view. Rather than fold feeds into `selected` (role x account) - which would
   * ripple through every `selected.*` use - the feed selection is kept separate
   * and `viewMode` picks which is live. `feedSelected` null = the unified "All
   * feeds" view; `feedName` is carried for the feeds-view title.
   */
  let viewMode = $state<'mail' | 'feed'>('mail');
  let feedSelected = $state<{ feedId: number | null; feedName: string }>({
    feedId: null,
    feedName: '',
  });

  /**
   * Feeds. Presented as one more root in the SAME tree as the mail folders (a
   * "Feeds" root that expands to its individual feeds as leaves, exactly like a
   * role expands to accounts). No separate panel and no refresh button: a feed
   * is updated from the row's right-click "Update", and the main Update button
   * refreshes every feed too. The 30-min cadence is enforced by the backend
   * guard (feeds_refresh with force=false skips a feed fetched < 30 min ago).
   */
  type Feed = { id: number; name: string; url: string };
  let feeds = $state<Feed[]>([]);
  let feedsExpanded = $state(false);
  let feedRefreshing = $state(false);

  const feedCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

  function sortFeeds(list: Feed[]): Feed[] {
    return [...list].sort(
      (a, b) => feedCollator.compare(a.name, b.name) || feedCollator.compare(a.url, b.url),
    );
  }

  async function loadFeeds() {
    const list = await invoke<Feed[]>('feeds_list');
    if (list) feeds = sortFeeds(list);
  }

  /**
   * Fetch feeds and store new items. `feedId` null = every feed. `force`
   * bypasses the 30-min guard (a manual Update - the button, or the row menu);
   * the auto poll leaves it false so the backend skips feeds fetched recently.
   * FeedsView reloads its items off the `feed://done` event the backend emits.
   *
   * A request arriving while a run is in flight is not dropped: one follow-up
   * run over every feed is queued (forced if any queued request was), so a feed
   * added during the start-up fetch is still fetched at once.
   */
  let feedRefreshQueued: { force: boolean } | null = null;

  async function refreshFeeds(feedId: number | null, force: boolean) {
    if (feedRefreshing) {
      feedRefreshQueued = { force: force || !!feedRefreshQueued?.force };
      return;
    }
    feedRefreshing = true;
    try {
      await invokeStrict('feeds_refresh', { feedId, force });
      await loadFeeds();
    } catch (e) {
      // A feed refresh failure is non-fatal (a dead feed must not break the
      // tree); log it to the diagnostic log like other frontend errors.
      logClient('error', String(e), 'feeds');
    } finally {
      feedRefreshing = false;
    }
    if (feedRefreshQueued) {
      const next = feedRefreshQueued;
      feedRefreshQueued = null;
      void refreshFeeds(null, next.force);
      return; // the follow-up run recomputes the unread total itself
    }
    // New feed items may have arrived - recompute the unread total so the tray
    // icon + chime treat them like new inbox mail (chime on the false -> true
    // edge; this is the feed side of the "new unread" notification).
    void refreshUnread();
  }

  /**
   * Select a mail folder row - also switches the right pane back to mail (a
   * feed may have been open). Shared by the tree's root and child rows.
   */
  function selectMail(role: Role, accountId: number | null) {
    viewMode = 'mail';
    // Re-clicking the folder already showing must not reload the list or clear
    // the open message - only a genuine change of role/account reassigns
    // `selected` (a fresh object always re-fires the list-reload effect, even
    // with equal values). Switching back from a feed still shows the mail view
    // with its previous selection intact.
    if (selected.role === role && selected.accountId === accountId) return;
    selected = { role, accountId };
  }

  /**
   * Select the Feeds root (feedId null = the unified "All feeds" view) or one
   * feed leaf - switch the right pane to feeds.
   */
  function selectFeed(feedId: number | null) {
    viewMode = 'feed';
    const name = feedId === null ? '' : (feeds.find((f) => f.id === feedId)?.name ?? '');
    feedSelected = { feedId, feedName: name };
  }

  function toggleFeeds() {
    if (feeds.length === 0) return;
    feedsExpanded = !feedsExpanded;
  }

  // Tell the Assistant where the user is (the core adds it to each request they
  // send), so "this message" or "this folder" is understood. Ids only - never a
  // subject, a sender or an address: the sentence goes to the AI provider with
  // every request.
  $effect(() => {
    let where: string;
    if (viewMode === 'feed') {
      where =
        feedSelected.feedId === null
          ? 'The user is in the Feeds view, on all feeds'
          : `The user is in the Feeds view, on one feed (feeds.id ${feedSelected.feedId})`;
    } else {
      const folder =
        selected.accountId === null
          ? `the ${selected.role} folder of every account (the unified view)`
          : `the ${selected.role} folder of one account (accounts.id ${selected.accountId})`;
      where =
        `The user is in the mail view, on ${folder}` +
        (selectedMessage
          ? `, with the message messages.id ${selectedMessage.id} open in the reading pane`
          : ', with no message open') +
        (trimmedQuery ? ', the list filtered by a search' : '');
    }
    if (emlFiles.length) where += `; the .eml viewer is open (${emlFiles.length} file(s))`;
    window.tweakable?.assistant?.setContext?.(`${where}.`);
  });

  /**
   * The folder roles a message can be moved to: every pane role except the one
   * whose view it is currently in (the list is filtered by `selected.role`, so
   * that is the message's own folder). Order follows ROLES, matching the tree.
   */
  const moveTargets = $derived(ROLES.filter((r) => r !== selected.role));

  /**
   * The message list's title says what the tree selection is showing: the role
   * alone for a root (every account), role + account name for a child. The
   * account is looked up in `treeAccounts` rather than in the loaded rows, so
   * the title is right even when the folder is empty.
   */
  const listTitle = $derived.by(() => {
    const folder = roleLabel(context, selected.role);
    const account =
      selected.accountId === null
        ? null
        : (treeAccounts.find((a) => a.id === selected.accountId)?.name ?? null);
    return { folder, account };
  });

  // The mail list is unmounted while a feed is shown, and comes back scrolled
  // to the top: place it whenever its scroll container is (re)created. A switch
  // to another folder also reloads it and scrolls again once its rows are in.
  $effect(() => {
    if (!listBody) return;
    untrack(() => void scrollToOpenOrNewest());
  });

  // The list follows the tree: re-query on every selection change (and once on
  // mount). The open message is dropped first - it belongs to the folder we are
  // leaving. `untrack` keeps the reload itself out of the dependency set, so
  // this effect reacts to the SELECTION only and never to what it writes.
  $effect(() => {
    selected.role;
    selected.accountId;
    untrack(() => {
      selectedMessageId = null;
      selectedMessage = null;
      sourceMessageId = null;
      bodyError = '';
      void loadMessages(true);
    });
  });

  /**
   * The twisty and a double-click on the row share this: with no accounts there
   * is nothing to reveal, so expanding is a no-op rather than an empty subtree.
   */
  function toggleRole(role: Role) {
    if (treeAccounts.length === 0) return;
    expandedRoles = { ...expandedRoles, [role]: !expandedRoles[role] };
  }

  async function loadTreeAccounts() {
    const list = await invoke<TreeAccount[]>('accounts_list');
    if (!list) return;
    treeAccounts = [...list].sort((a, b) =>
      accountLabel(a).localeCompare(accountLabel(b), undefined, {
        numeric: true,
        sensitivity: 'base',
      }),
    );
    // An account removed in the settings dialog must not stay selected.
    if (selected.accountId !== null && !treeAccounts.some((a) => a.id === selected.accountId)) {
      selected = { role: selected.role, accountId: null };
    }
  }

  onMount(() => {
    void (async () => {
      // Restore the persisted layout (sizes, sorts, filter, zoom, open roots).
      // Every value is checked: a stale or hand-edited blob falls back to the
      // defaults.
      const raw = await invoke<string | null>('settings_get', { key: LAYOUT_KEY });
      if (raw) {
        try {
          const l = JSON.parse(raw) as {
            leftW?: number;
            listH?: number;
            senderW?: number;
            dateW?: number;
            sortKey?: unknown;
            sortAsc?: unknown;
            unreadOnly?: unknown;
            msgZoom?: number;
            expanded?: unknown;
            feedsExpanded?: unknown;
            feedSenderW?: number;
            feedDateW?: number;
            feedSortKey?: unknown;
            feedSortAsc?: unknown;
          };
          const clamp = (v: unknown, [min, max]: readonly [number, number], fallback: number) =>
            typeof v === 'number' ? Math.min(max, Math.max(min, v)) : fallback;
          leftW = clamp(l.leftW, LIMITS.leftW, leftW);
          listH = clamp(l.listH, LIMITS.listH, listH);
          senderW = clamp(l.senderW, LIMITS.senderW, senderW);
          dateW = clamp(l.dateW, LIMITS.dateW, dateW);
          // Feeds list columns share the mail columns' limits (same table
          // widget).
          feedSenderW = clamp(l.feedSenderW, LIMITS.senderW, feedSenderW);
          feedDateW = clamp(l.feedDateW, LIMITS.dateW, feedDateW);
          // Feeds list sort: only trust a known column key; null = unsorted.
          if (l.feedSortKey === null || SORT_KEYS.includes(l.feedSortKey as SortKey)) {
            feedSortKey = l.feedSortKey as SortKey | null;
          }
          if (typeof l.feedSortAsc === 'boolean') feedSortAsc = l.feedSortAsc;
          msgZoom = clamp(l.msgZoom, LIMITS.msgZoom, msgZoom);
          // Sort order: only trust a known column key; null = unsorted.
          if (l.sortKey === null || SORT_KEYS.includes(l.sortKey as SortKey)) {
            sortKey = l.sortKey as SortKey | null;
          }
          if (typeof l.sortAsc === 'boolean') sortAsc = l.sortAsc;
          if (typeof l.unreadOnly === 'boolean') unreadOnly = l.unreadOnly;
          // Which folder roots were left open. Only known roles are trusted, so
          // a renamed/dropped role in a stale blob is simply ignored.
          if (Array.isArray(l.expanded)) {
            const open: Record<string, boolean> = {};
            for (const r of ROLES) if (l.expanded.includes(r)) open[r] = true;
            expandedRoles = open;
          }
          if (typeof l.feedsExpanded === 'boolean') feedsExpanded = l.feedsExpanded;
        } catch {
          // ignore a malformed blob - keep the defaults
        }
      }
      layoutLoaded = true;
    })();

    // No sync at start: the page reloads on every applied change to the app, so
    // a full sync each time would be wasteful. The first automatic sync fires
    // AUTO_SYNC_MS (2 min) after start via the interval below - setInterval's
    // first tick is one full interval in - and the Update button syncs on
    // demand.
    void loadTreeAccounts();
    autoSyncTimer = setInterval(autoSync, AUTO_SYNC_MS);

    // Feeds: load the tree rows, fetch on start (force=false, so the 30-min
    // guard still applies), and poll every 30 min. FeedsView reloads its items
    // off the backend's `feed://done` event, so nothing here has to tell it.
    void loadFeeds().then(() => refreshFeeds(null, false));
    feedAutoTimer = setInterval(() => void refreshFeeds(null, false), FEED_AUTO_MS);

    // The page's keyboard shortcuts, each explained below: Ctrl/Cmd+F,
    // Ctrl/Cmd+P, Esc, J, Shift+C, Up/Down and Delete.
    const onKeydown = (e: KeyboardEvent) => {
      // Ctrl/Cmd+F = find in the open message. While the focus sits inside the
      // message frame (a separate document this one never hears from) the key
      // comes through `app://find` instead (the main process catches it).
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        if (!selectedMessage) return;
        e.preventDefault();
        readingPaneRef?.openFind();
        return;
      }
      // Ctrl/Cmd+P = print the selected message. In the app the main process
      // catches the key first (wherever the focus is) and sends `app://print`;
      // this covers a plain browser.
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'p' || e.key === 'P')
      ) {
        e.preventDefault();
        printSelected();
        return;
      }
      if (
        e.key === 'Escape' &&
        (msgMenu || folderMenu || feedMenu || frameMenu || emlMenu || confirmEmpty)
      ) {
        e.stopPropagation();
        msgMenu = null;
        folderMenu = null;
        feedMenu = null;
        frameMenu = null;
        emlMenu = null;
        confirmEmpty = null;
        return;
      }
      // "j" moves the selected message to Spam (same as the reading pane's Spam
      // button and its guard: not in Drafts/Sent, nor in Spam itself). Bare
      // key, and only when not typing in a field / with a modal or menu up.
      if (
        (e.key === 'j' || e.key === 'J') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        selectedMessageId !== null &&
        sourceMessageId === null &&
        !msgMenu &&
        !frameMenu &&
        selected.role !== 'drafts' &&
        selected.role !== 'sent' &&
        selected.role !== 'spam'
      ) {
        const t = e.target as HTMLElement | null;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        e.preventDefault();
        markSpam();
        return;
      }
      // Shift+C = "Mark all as read" on the currently selected folder-tree
      // row - the same action as its right-click menu entry. Acts on whatever
      // is selected: a role root (every account) or an account leaf (that
      // account only). Mail view only; not while typing in a field or with a
      // modal / menu up. `markFolderRead` is optimistic + queued, so it can
      // always fire.
      if (
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key === 'C' || e.key === 'c') &&
        viewMode === 'mail' &&
        sourceMessageId === null &&
        !msgMenu &&
        !folderMenu &&
        !feedMenu &&
        !frameMenu &&
        !confirmEmpty
      ) {
        const t = e.target as HTMLElement | null;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        e.preventDefault();
        markFolderRead(selected.role, selected.accountId);
        return;
      }
      // Up/Down arrow = move the selection to the previous / next message in
      // the list as it is displayed (sortedMessages order). Only in the mail
      // view, with a message already selected, and not while typing in a field
      // or with a modal / menu up. preventDefault stops the list container
      // scrolling out from under us; at the two ends (no sibling) we let it
      // scroll normally.
      if (
        (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        viewMode === 'mail' &&
        selectedMessageId !== null &&
        sourceMessageId === null &&
        !msgMenu &&
        !frameMenu &&
        !folderMenu &&
        !feedMenu &&
        !confirmEmpty
      ) {
        const t = e.target as HTMLElement | null;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        const next = siblingMessage(selectedMessageId, e.key === 'ArrowDown' ? 1 : -1);
        if (!next) return;
        e.preventDefault();
        void selectMessage(next);
        void scrollSelectedIntoNearestView();
        return;
      }
      // Delete/Suppr removes the selected message (same as the reading-pane
      // button). Ignored while typing in a field so it can't fire from a form,
      // and while the source modal or a message menu is up (it would act on
      // something other than what is on screen).
      if (
        e.key !== 'Delete' ||
        selectedMessageId === null ||
        sourceMessageId !== null ||
        msgMenu ||
        frameMenu
      )
        return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      e.preventDefault();
      void deleteSelected();
    };
    window.addEventListener('keydown', onKeydown);

    // Settings > General's "Test sound" button (AppSettings) dispatches this.
    const onTestSound = () => playChime('test');
    window.addEventListener('app:test-sound', onTestSound);

    // The Settings dialog (mounted by +layout) announces account changes
    // (settings/AccountsSettings.svelte); the tree is fed from this page, so it
    // re-reads rather than sharing state.
    const onAccountsChanged = () => void loadTreeAccounts();
    window.addEventListener('accounts:changed', onAccountsChanged);

    // Settings -> Appearance's message-font preferences changed (see
    // msgFont.ts).
    const onMsgFontChanged = () => void loadMsgFont();
    window.addEventListener(MSG_FONT_EVENT, onMsgFontChanged);
    void loadMsgFont();

    // Same for feeds: a feed added/edited/deleted in Settings dispatches this;
    // reload the tree rows and fetch (a newly added feed has last_fetched=0, so
    // the guard lets it through even with force=false).
    const onFeedsChanged = () => void loadFeeds().then(() => refreshFeeds(null, false));
    window.addEventListener('feeds:changed', onFeedsChanged);

    // FeedsView marked a feed item read/unread (select, or its row menu); the
    // feed unread total changed, so refresh the tray - and, when marking unread
    // brings the icon back from hidden, chime, just like new mail arriving (see
    // refreshUnread's edge test).
    const onFeedsUnreadChanged = () => void refreshUnread();
    window.addEventListener('feeds:unread-changed', onFeedsUnreadChanged);

    // Files opened with this app (a file manager's "Open with", or the app set
    // as the default for a file type): .eml files open in the viewer; others
    // become the attachments of a new message - or join the one being written
    // when the compose window is already open.
    const offOpenFiles = window.tweakable?.onOpenFiles?.((paths: string[]) => {
      void openFilesWithApp(paths);
    });
    // Links opened with this app (a mailto: link, it being the default email
    // app): a new message (openUrlsWithApp).
    const offOpenUrls = window.tweakable?.onOpenUrls?.((urls: string[]) => {
      void openUrlsWithApp(urls);
    });

    // Non-passive + capture: it must be able to preventDefault Chromium's own
    // page zoom and to run before +layout's window handler (see onMsgWheel).
    window.addEventListener('wheel', onMsgWheel, { passive: false, capture: true });

    // Pushed events are attached here, BEFORE any startup work that could make
    // the backend emit (an event fired before its listener exists is simply
    // lost).
    const unlisten: Array<() => void> = [];
    // Ctrl+wheel over the message frame, caught by the main process (see
    // onCtrlWheel).
    unlisten.push(listen<{ dir: number }>('app://ctrl-wheel', onCtrlWheel));
    // Ctrl+F while the focus is inside the message frame (a separate document
    // this one never hears from) - the main process catches the key. Nothing to
    // search without an open message.
    unlisten.push(
      listen('app://find', () =>
        emlFiles.length ? emlViewerRef?.openFind() : readingPaneRef?.openFind(),
      ),
    );
    // Right-click on an image/link in the message frame (see
    // onFrameContextMenu).
    unlisten.push(listen('app://frame-context-menu', onFrameContextMenu));
    // Ctrl/Cmd+P caught by the main process (see printSelected).
    unlisten.push(listen('app://print', printSelected));
    // The sync reports each account as it starts polling it, so a run over
    // three mailboxes shows progress instead of one long freeze.
    unlisten.push(
      listen<{ accountName: string }>('sync://progress', (p) => {
        if (syncing && !syncStopping) {
          syncStatus = context.t(
            `Checking ${p.accountName}…`,
            `Vérification de ${p.accountName}…`,
            `${p.accountName} wird geprüft…`,
            `Comprobando ${p.accountName}…`,
            `${p.accountName}をチェック中…`,
          );
        }
      }),
    );
    // Each account's outcome as soon as it is polled: list its new mail now
    // rather than after every remaining account. Only when something changed.
    unlisten.push(
      listen<SyncResult>('sync://account-done', (r) => {
        if (r.ok && r.added + r.updated + r.removed + (r.rescued ?? 0) + (r.blocked ?? 0) > 0) {
          void reloadAfterSync();
        }
      }),
    );
    // The compose window saved a draft (and has closed): show the green
    // confirmation here and refresh the list so the new draft appears if the
    // Drafts view is open.
    unlisten.push(
      listen<{ sourceId: number | null; newId: number | null }>('draft://saved', (p) => {
        showDoneNotice(
          context.t(
            'Draft saved.',
            'Brouillon enregistré.',
            'Entwurf gespeichert.',
            'Borrador guardado.',
            '下書きを保存しました。',
          ),
        );
        const { sourceId, newId } = p ?? { sourceId: null, newId: null };
        void (async () => {
          await loadMessages();
          // The draft being read was re-saved: swap the reading pane to its
          // replacement.
          if (sourceId != null && sourceId === selectedMessageId && newId != null) {
            const next = messages.find((m) => m.id === newId);
            if (next) await selectMessage(next);
          }
        })();
      }),
    );
    // A message composed from a draft was sent: the backend deletes that draft
    // from Drafts.
    unlisten.push(
      listen<{ sourceId: number | null }>('draft://sent', (p) => {
        const sourceId = p?.sourceId ?? null;
        if (sourceId != null && sourceId === selectedMessageId) {
          selectedMessageId = null;
          selectedMessage = null;
        }
        void loadMessages();
      }),
    );
    // A sent message was mirrored into the Sent folder: refresh so it shows at
    // once.
    unlisten.push(listen('sent://added', () => void loadMessages()));
    // The tray icon could not be shown (no tray host on this desktop) - say so
    // once.
    unlisten.push(
      listen('app://tray-unavailable', () => {
        actionError = context.t(
          'The unread-mail tray icon could not be shown: this desktop has no system tray.',
          "L'icône de courrier non lu n'a pas pu être affichée : ce bureau n'a pas de zone de notification.",
          'Das Symbol für ungelesene E-Mails konnte nicht angezeigt werden: Dieser Desktop hat keinen Infobereich.',
          'No se pudo mostrar el icono de correo no leído: este escritorio no tiene bandeja del sistema.',
          '未読メールのトレイアイコンを表示できませんでした：このデスクトップにはシステムトレイがありません。',
        );
      }),
    );
    // Settings > General changed the tray blink preference.
    const onTrayPref = () => void loadTrayPref();
    window.addEventListener('settings:tray-pref', onTrayPref);
    unlisten.push(() => window.removeEventListener('settings:tray-pref', onTrayPref));
    void loadTrayPref();

    return () => {
      clearInterval(autoSyncTimer);
      clearInterval(feedAutoTimer);
      window.removeEventListener('accounts:changed', onAccountsChanged);
      window.removeEventListener(MSG_FONT_EVENT, onMsgFontChanged);
      window.removeEventListener('feeds:changed', onFeedsChanged);
      if (typeof offOpenFiles === 'function') offOpenFiles();
      if (typeof offOpenUrls === 'function') offOpenUrls();
      window.removeEventListener('feeds:unread-changed', onFeedsUnreadChanged);
      window.removeEventListener('app:test-sound', onTestSound);
      window.removeEventListener('keydown', onKeydown);
      window.removeEventListener('wheel', onMsgWheel, { capture: true });
      unlisten.forEach((fn) => fn());
    };
  });

  /**
   * Folders "Update" button: fetch new mail for the auto-sync accounts (the
   * button passes `autoOnly`, like the periodic poll, so an account opted out
   * of automatic sync is skipped here too - it is refreshed only by the
   * "Update" item of its own Inbox row menu). The backend does them one at a
   * time and reports per account, so one unreachable server does not hide what
   * the others found.
   * With an `accountId` it syncs only that one account (the folder menu's
   * per-account "Update"), regardless of its auto-sync setting - still every
   * folder of it, since the backend syncs all of an account's tree-role
   * folders.
   *
   * Only headers are downloaded - see selectMessage for the body. The button is
   * disabled while a run is in flight; `syncStatus` shows the account currently
   * being polled (pushed as `sync://progress`) and then the outcome.
   */
  async function updateFolders(accountId: number | null = null, autoOnly = false) {
    if (syncing) return;
    syncing = true;
    syncStopping = false;
    clearTimeout(syncStatusTimer);
    syncStatus = context.t(
      'Connecting…',
      'Connexion…',
      'Verbindung wird hergestellt…',
      'Conectando…',
      '接続中…',
    );
    syncFailures = [];
    try {
      const results = (await invokeStrict<SyncResult[]>('sync_run', { accountId, autoOnly })) ?? [];
      const added = results.reduce((n, r) => n + r.added, 0);
      const rescued = results.reduce((n, r) => n + (r.rescued ?? 0), 0);
      const blocked = results.reduce((n, r) => n + (r.blocked ?? 0), 0);
      syncFailures = results.filter((r) => !r.ok);
      const failed = syncFailures.length;
      // "N new messages", each language with its own plural (French keeps 0
      // singular): every outcome below says it.
      const news = {
        en: added === 1 ? '1 new message' : `${added} new messages`,
        fr: added > 1 ? `${added} nouveaux messages` : `${added} nouveau message`,
        de: added === 1 ? '1 neue Nachricht' : `${added} neue Nachrichten`,
        es: added === 1 ? '1 mensaje nuevo' : `${added} mensajes nuevos`,
        ja: `新着メッセージ${added}件`,
      };
      const outcome = syncStopping
        ? context.t(
            `Update stopped - ${news.en}`,
            `Mise à jour arrêtée - ${news.fr}`,
            `Aktualisierung angehalten - ${news.de}`,
            `Actualización detenida - ${news.es}`,
            `更新を中止しました：${news.ja}`,
          )
        : failed
          ? context.t(
              `${news.en}, ${failed === 1 ? '1 account' : `${failed} accounts`} failed`,
              `${news.fr}, ${failed === 1 ? '1 compte' : `${failed} comptes`} en échec`,
              `${news.de}, Fehler bei ${failed === 1 ? '1 Konto' : `${failed} Konten`}`,
              `${news.es}, ${failed === 1 ? '1 cuenta' : `${failed} cuentas`} con error`,
              `${news.ja}、${failed}件のアカウントで失敗`,
            )
          : context.t(
              `Up to date - ${news.en}`,
              `À jour - ${news.fr}`,
              `Aktuell - ${news.de}`,
              `Actualizado - ${news.es}`,
              `最新の状態：${news.ja}`,
            );
      const rescuedText = rescued
        ? context.t(
            `, ${rescued} rescued from spam`,
            `, ${rescued} ${rescued === 1 ? 'sauvé' : 'sauvés'} des pourriels`,
            `, ${rescued} aus dem Spam-Ordner gerettet`,
            `, ${rescued} ${rescued === 1 ? 'rescatado' : 'rescatados'} de Spam`,
            `、迷惑メールから${rescued}件を救出`,
          )
        : '';
      const blockedText = blocked
        ? context.t(
            `, ${blocked} moved to spam`,
            `, ${blocked} ${blocked === 1 ? 'déplacé' : 'déplacés'} vers les pourriels`,
            `, ${blocked} in den Spam-Ordner verschoben`,
            `, ${blocked} ${blocked === 1 ? 'movido' : 'movidos'} a Spam`,
            `、${blocked}件を迷惑メールに移動`,
          )
        : '';
      syncStatus = outcome + rescuedText + blockedText;
      await reloadAfterSync();
    } catch (e) {
      syncFailures = [];
      const reason = String(e);
      syncStatus = context.t(
        `Update failed: ${reason}`,
        `Échec de la mise à jour : ${reason}`,
        `Aktualisierung fehlgeschlagen: ${reason}`,
        `Error al actualizar: ${reason}`,
        `更新に失敗しました：${reason}`,
      );
    } finally {
      syncing = false;
      syncStopping = false;
      // Fade the outcome line out after 10s (the failure list under the tree
      // stays). A new run clears this timer first.
      syncStatusTimer = setTimeout(() => (syncStatus = ''), 10000);
    }
  }

  /**
   * The progress note's Stop button: end the run in flight. The backend stores
   * what the account being polled already fetched (the next sync takes the
   * rest) and skips the other accounts; updateFolders then shows "Update
   * stopped".
   */
  async function stopSync() {
    if (!syncing || syncStopping) return;
    syncStopping = true;
    syncStatus = context.t(
      'Stopping…',
      'Arrêt…',
      'Wird angehalten…',
      'Deteniendo…',
      '中止しています…',
    );
    await invoke('sync_stop');
  }

  /**
   * Reload the list after (part of) a sync and, if it gained a message, scroll
   * to the edge where new mail sits under the current sort so the arrivals are
   * visible (bottom for date ascending, top for date descending / the
   * newest-first default). Comparing against the rows on screen tells whether
   * new mail landed in THIS view (a sync may add to folders we are not
   * viewing).
   * Runs once per account as it finishes (`sync://account-done`) and once more
   * at the end of the run.
   */
  async function reloadAfterSync() {
    const before = new Set(messages.map((m) => m.id));
    await loadMessages();
    if (messages.some((m) => !before.has(m.id))) {
      const edge = newMailEdge();
      if (edge === 'bottom') await scrollListToEnd();
      else if (edge === 'top') await scrollListToStart();
    }
  }

  /**
   * The automatic sync (every AUTO_SYNC_MS). Reuses updateFolders, which guards
   * re-entry via `syncing`, so a tick that lands during a manual run (or a slow
   * previous tick) is skipped rather than stacking. Nothing to sync with no
   * accounts, so it waits until at least one exists.
   */
  function autoSync() {
    if (syncing || treeAccounts.length === 0) return;
    // Only the opted-in accounts, like the Update button.
    void updateFolders(null, true);
  }

  /**
   * The header "Update" button: refresh mail (the auto-sync accounts) AND every
   * feed. Feeds are forced (a manual update ignores the 30-min guard). The two
   * run independently - a user may have feeds but no mail account, or vice
   * versa.
   */
  function updateAll() {
    void updateFolders(null, true);
    void refreshFeeds(null, true);
  }

  /**
   * F5 while the focus is anywhere on the left Folders tree triggers an Update,
   * exactly as if the header button had been pressed - but only when no sync or
   * feed refresh is already in flight (the button's own disabled condition).
   */
  function onLeftKeydown(e: KeyboardEvent) {
    if (e.key !== 'F5') return;
    e.preventDefault();
    if (syncing || feedRefreshing) return;
    if (treeAccounts.length === 0 && feeds.length === 0) return;
    updateAll();
  }

  /**
   * Drag-resize handle: axis 'x', drag right grows. Value clamped to [min,
   * max].
   */
  function resizeLeft(e: PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startVal = leftW;
    const [min, max] = LIMITS.leftW;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      leftW = Math.min(max, Math.max(min, startVal + (ev.clientX - startX)));
    };
    const up = () => {
      el.releasePointerCapture(e.pointerId);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }

  /**
   * Drag-resize handle between the message list and the reading pane: axis 'y',
   * drag down grows the list. Value clamped to LIMITS.listH.
   */
  function resizeList(e: PointerEvent) {
    e.preventDefault();
    const startY = e.clientY;
    const startVal = listH;
    const [min, max] = LIMITS.listH;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      listH = Math.min(max, Math.max(min, startVal + (ev.clientY - startY)));
    };
    const up = () => {
      el.releasePointerCapture(e.pointerId);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }

  /**
   * Persist the layout (sizes, sorts, filter, zoom). Debounced: a resize drag
   * changes it on every move.
   * The folder tree's open roots ride along, stored as the list of expanded
   * role names (ordered by ROLES, so the blob doesn't churn on a re-expand).
   */
  let layoutTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    // reads the deps
    const expanded = ROLES.filter((r) => expandedRoles[r]);
    const value = JSON.stringify({
      leftW,
      listH,
      senderW,
      dateW,
      sortKey,
      sortAsc,
      unreadOnly,
      msgZoom,
      expanded,
      feedsExpanded,
      feedSenderW,
      feedDateW,
      feedSortKey,
      feedSortAsc,
    });
    if (!layoutLoaded) return;
    clearTimeout(layoutTimer);
    layoutTimer = setTimeout(() => {
      void invoke('settings_set', { key: LAYOUT_KEY, value });
    }, 400);
  });
</script>

<svelte:window
  ondragover={onWindowDragOver}
  ondragleave={onWindowDragLeave}
  ondrop={onWindowDrop}
/>

<main class="layout" class:busy={mutating || serverBusy}>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions (F5 = Update while focus is anywhere in the panel; the keydown bubbles up from its focusable rows) -->
  <section
    class="left"
    style="width: {leftW}px"
    aria-label={context.t('Folders', 'Dossiers', 'Ordner', 'Carpetas', 'フォルダー')}
    onkeydown={onLeftKeydown}
  >
    <header class="section-head">
      <h2 class="section-title">
        {context.t('Folders', 'Dossiers', 'Ordner', 'Carpetas', 'フォルダー')}
      </h2>
      <button
        class="section-action"
        disabled={syncing || feedRefreshing || (treeAccounts.length === 0 && feeds.length === 0)}
        onclick={updateAll}
        >{syncing || feedRefreshing
          ? context.t(
              'Updating…',
              'Mise à jour…',
              'Wird aktualisiert…',
              'Actualizando…',
              '更新しています…',
            )
          : context.t('Update', 'Mettre à jour', 'Aktualisieren', 'Actualizar', '更新')}</button
      >
    </header>
    <!-- Right-click under the tree (not on a row, which has its own menu): the
         "Open an .eml file…" menu. -->
    <div class="section-body" role="presentation" oncontextmenu={openEmlMenu}>
      <FolderTree
        {treeAccounts}
        {feeds}
        {unreadCounts}
        {viewMode}
        {selected}
        feedSelectedId={feedSelected.feedId}
        {expandedRoles}
        {feedsExpanded}
        onselectmail={selectMail}
        onselectfeed={selectFeed}
        ontogglerole={toggleRole}
        ontogglefeeds={toggleFeeds}
        onfoldermenu={openFolderMenu}
        onfeedmenu={openFeedMenu}
      />
      <TreeNotes
        {importStatus}
        {syncStatus}
        {syncing}
        {syncStopping}
        onstopsync={() => void stopSync()}
        {doneNotice}
        opError={ops.error}
        failures={syncFailures}
      />
    </div>
    <div
      class="resize-x"
      role="separator"
      aria-orientation="vertical"
      onpointerdown={resizeLeft}
      use:tip={context.t(
        'Drag to resize',
        'Glisser pour redimensionner',
        'Ziehen, um die Größe zu ändern',
        'Arrastra para cambiar el tamaño',
        'ドラッグしてサイズを変更',
      )}
    ></div>
  </section>

  <section class="right">
    {#if viewMode === 'mail'}
      <div class="pane-list" style="height: {listH}px">
        <!-- Right-click on the title bar: the "Open an .eml file…" menu. -->
        <!-- svelte-ignore a11y_no_static_element_interactions (a mouse-only shortcut; the folder menu's "Import messages…" and the file manager's "Open with" reach the same files) -->
        <header class="section-head" oncontextmenu={openEmlMenu}>
          <h2 class="section-title list-title">
            <svg
              class="lt-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
            <span class="lt-folder">{listTitle.folder}</span>
            {#if listTitle.account}
              <svg
                class="lt-sep"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M9 6l6 6-6 6" />
              </svg>
              <span class="lt-account">{listTitle.account}</span>
            {/if}
          </h2>
          <div class="head-actions">
            <!-- Search toggle: icon-only magnifier that reveals the input row
                 below. -->
            <button
              class="icon-btn"
              class:active={searchOpen}
              use:tip={context.t(
                'Search messages',
                'Rechercher dans les messages',
                'Nachrichten durchsuchen',
                'Buscar mensajes',
                'メッセージを検索',
              )}
              aria-label={context.t(
                'Search messages',
                'Rechercher dans les messages',
                'Nachrichten durchsuchen',
                'Buscar mensajes',
                'メッセージを検索',
              )}
              aria-expanded={searchOpen}
              onclick={toggleSearch}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <circle cx="10.5" cy="10.5" r="7" />
                <line x1="15.5" y1="15.5" x2="21" y2="21" />
              </svg>
            </button>
            <!-- Unread-only filter: when active, the list shows only unread
               messages (plus the open one). -->
            <button
              class="icon-btn toggle"
              class:on={unreadOnly}
              use:tip={context.t(
                'Show unread only',
                'Afficher seulement les non lus',
                'Nur ungelesene anzeigen',
                'Mostrar solo no leídos',
                '未読のみ表示',
              )}
              aria-label={context.t(
                'Show unread only',
                'Afficher seulement les non lus',
                'Nur ungelesene anzeigen',
                'Mostrar solo no leídos',
                '未読のみ表示',
              )}
              aria-pressed={unreadOnly}
              onclick={toggleUnreadOnly}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </button>
            <!-- Compose: opens the separate "New message" window. -->
            <button class="section-action new-msg-btn" onclick={newMessage}
              >{context.t(
                '+ New Message',
                '+ Nouveau message',
                '+ Neue Nachricht',
                '+ Nuevo mensaje',
                '+ 新規メッセージ',
              )}</button
            >
          </div>
        </header>
        {#if searchOpen}
          <!-- Filters the current list by subject / sender / body (searched in
               the DB - see loadMessages). Case-insensitive, debounced. -->
          <div class="search-bar">
            <svg
              class="search-lead"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="10.5" cy="10.5" r="7" />
              <line x1="15.5" y1="15.5" x2="21" y2="21" />
            </svg>
            <input
              bind:this={searchInput}
              class="search-input"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              placeholder={context.t(
                'Search subject, sender or content',
                "Rechercher dans l'objet, l'expéditeur ou le contenu",
                'Betreff, Absender oder Inhalt durchsuchen',
                'Buscar en asunto, remitente o contenido',
                '件名、差出人、本文を検索',
              )}
              bind:value={searchQuery}
              oninput={onSearchInput}
              onkeydown={onSearchKeydown}
            />
            {#if trimmedQuery}
              <span class="search-count">{foundText}</span>
            {/if}
            <!-- Always-present close: shuts the search section (same as
                 re-clicking the magnifier). -->
            <button
              class="icon-btn search-close"
              use:tip={context.t(
                'Close search',
                'Fermer la recherche',
                'Suche schließen',
                'Cerrar la búsqueda',
                '検索を閉じる',
              )}
              aria-label={context.t(
                'Close search',
                'Fermer la recherche',
                'Suche schließen',
                'Cerrar la búsqueda',
                '検索を閉じる',
              )}
              onclick={toggleSearch}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <line x1="6" y1="6" x2="18" y2="18" />
                <line x1="6" y1="18" x2="18" y2="6" />
              </svg>
            </button>
          </div>
        {/if}
        <!-- Paints over the ~1px paint seam the composited sticky header leaves
             at its top under a fractional devicePixelRatio (see
             .list-head-cap). It must live here, in the non-scrolling panel
             frame just above .section-body, so it does not scroll and cannot
             inherit the seam. -->
        <div class="list-head-cap" aria-hidden="true"></div>
        <div class="section-body" bind:this={listBody}>
          <!-- The sortable/resizable table is the shared MessageList (also used
               by the feeds view). Mail keeps its own comparator
               (sortedMessages) and maps to the shared row shape;
               onselect/oncontextmenu get a row id back, resolved to the Message
               via messageById. -->
          <MessageList
            rows={mailRows}
            {sortKey}
            {sortAsc}
            {senderW}
            {dateW}
            onwidths={(s, d) => {
              senderW = s;
              dateW = d;
            }}
            senderLabel={showRecipient ? context.t('To', 'À', 'An', 'Para', '宛先') : ''}
            selectedId={selectedMessageId}
            ctxTargetId={msgMenu?.message.id ?? null}
            emptyText={trimmedQuery
              ? context.t(
                  `No messages match "${trimmedQuery}".`,
                  `Aucun message ne correspond à « ${trimmedQuery} ».`,
                  `Keine Nachrichten passen zu „${trimmedQuery}“.`,
                  `Ningún mensaje coincide con “${trimmedQuery}”.`,
                  `「${trimmedQuery}」に一致するメッセージはありません。`,
                )
              : context.t(
                  'No messages here. Press "Update" to fetch mail.',
                  'Aucun message ici. Appuyez sur « Mettre à jour » pour relever le courrier.',
                  'Hier sind keine Nachrichten. Klicke auf „Aktualisieren“, um E-Mails abzurufen.',
                  'No hay mensajes aquí. Pulsa “Actualizar” para recibir el correo.',
                  'メッセージはありません。「更新」を押してメールを取得してください。',
                )}
            {formatDate}
            onsort={sortBy}
            onselect={(id) => {
              const m = messageById(id);
              if (m) void selectMessage(m);
            }}
            oncontextmenu={(e, id) => {
              const m = messageById(id);
              if (m) openMsgMenu(e, m);
            }}
          />
        </div>
        <div
          class="resize-y"
          role="separator"
          aria-orientation="horizontal"
          onpointerdown={resizeList}
          use:tip={context.t(
            'Drag to resize',
            'Glisser pour redimensionner',
            'Ziehen, um die Größe zu ändern',
            'Arrastra para cambiar el tamaño',
            'ドラッグしてサイズを変更',
          )}
        ></div>
      </div>

      <!-- The reading pane is the shared <ReadingPane> (also used by the feeds
           view). It owns the shell + the find bar + the zoom cluster + the body
           (MessageFrame); the two things that differ - the extra header buttons
           and the meta-row content - are passed as the `actions` / `meta`
           snippets below (they render in THIS component's scope, so their
           handlers, badges and CSS stay here). `msgZoom` + `onbodyel` keep the
           Ctrl+wheel paths (onCtrlWheel / onMsgWheel) driving the pane;
           readingPaneRef exposes openFind() for Ctrl+F / app://find. The
           remote-image POLICY and the Source / RemoteImages modals live here,
           as siblings. -->
      <!-- The attachments pill, shown in the reading pane's footer bar under
           the body (only passed when the open message has attachments). -->
      {#snippet attachmentsBar()}
        {#if selectedMessage}
          <AttachmentsBadge
            attachments={selectedMessage.attachments}
            messageId={selectedMessage.id}
            inSpam={selected.role === 'spam'}
          />
        {/if}
      {/snippet}
      <ReadingPane
        bind:this={readingPaneRef}
        {msgZoom}
        onmsgzoom={(z) => (msgZoom = z)}
        onbodyel={(el) => (readBodyEl = el)}
        open={!!selectedMessage}
        subject={selectedMessage?.subject ?? ''}
        emptyText={context.t(
          'Select a message to read it.',
          'Choisissez un message pour le lire.',
          'Wähle eine Nachricht aus, um sie zu lesen.',
          'Selecciona un mensaje para leerlo.',
          'メッセージを選択すると表示されます。',
        )}
        onemptycontextmenu={openEmlMenu}
        html={selectedMessage?.bodyHtml ?? ''}
        text={selectedMessage?.body ?? ''}
        loading={bodyLoading}
        error={bodyError}
        {remoteAllowed}
        {remoteBlocked}
        {forceDefaultFont}
        fontName={msgFontAuto ? msgFontName : ''}
        baseTerm={searchApplied}
        frameKey={selectedMessage ? `${selectedMessage.id}:${remoteAllowed}` : ''}
        onRequestAllowRemote={openAllowFlow}
        footer={selectedMessage?.attachments.length ? attachmentsBar : undefined}
      >
        {#snippet actions()}
          <!-- The message-font toggle, an icon next to find + zoom: highlighted
               while the favorite font is forced, plain while the sender's own
               font shows. The same flip as the row menu's "Show original font"
               / "Favorite font" item, under the same conditions (see
               forceDefaultFont). -->
          {#if msgFontAuto && openMessageSetsFont}
            {@const fontTip = forceDefaultFont
              ? context.t(
                  'Favorite font - click to show the original font',
                  "Police favorite - cliquer pour voir la police d'origine",
                  'Bevorzugte Schriftart - klicke, um die Originalschriftart anzuzeigen',
                  'Fuente favorita - haz clic para mostrar la fuente original',
                  'お気に入りのフォント：クリックすると元のフォントを表示',
                )
              : context.t(
                  'Original font - click to use the favorite font',
                  "Police d'origine - cliquer pour utiliser la police favorite",
                  'Originalschriftart - klicke, um die bevorzugte Schriftart zu verwenden',
                  'Fuente original - haz clic para usar la fuente favorita',
                  '元のフォント：クリックするとお気に入りのフォントを使用',
                )}
            <button
              class="icon-btn toggle font-toggle"
              class:on={forceDefaultFont}
              use:tip={fontTip}
              aria-label={context.t(
                'Favorite font',
                'Police favorite',
                'Bevorzugte Schriftart',
                'Fuente favorita',
                'お気に入りのフォント',
              )}
              aria-pressed={forceDefaultFont}
              onclick={() => (forceDefaultFont = !forceDefaultFont)}
            >
              <!-- A "T" type mark: inline SVG (no external assets). -->
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <polyline points="4 7 4 4 20 4 20 7" />
                <line x1="9" y1="20" x2="15" y2="20" />
                <line x1="12" y1="4" x2="12" y2="20" />
              </svg>
            </button>
          {/if}
          <!-- In the Drafts view: reopen the compose window with this draft's
               fields filled in (the main process stows the prefill, the compose
               window reads it - see continueDraft). Needs the body, so it waits
               for the same download the reading pane does. -->
          {#if selected.role === 'drafts'}
            <button
              class="section-action continue"
              disabled={bodyLoading || !!bodyError}
              onclick={continueDraft}
              >{context.t(
                'Continue…',
                'Continuer…',
                'Fortsetzen…',
                'Continuar…',
                '続きを書く…',
              )}</button
            >
          {:else}
            <!-- Reply / Reply-all / Forward: open the composer prefilled (the
                 same prefill path as Continue-draft). Not shown on Drafts,
                 which has "Continue…" instead. Disabled until the body has
                 downloaded, since they quote it (and forward re-attaches its
                 files). -->
            <button
              class="section-action primary"
              disabled={bodyLoading || !!bodyError}
              onclick={() => reply(false)}
              >{context.t('Reply', 'Répondre', 'Antworten', 'Responder', '返信')}</button
            >
            {#if replyAllApplies}
              <button
                class="section-action primary"
                disabled={bodyLoading || !!bodyError}
                onclick={() => reply(true)}
                >{context.t(
                  'Reply to all',
                  'Répondre à tous',
                  'Allen antworten',
                  'Responder a todos',
                  '全員に返信',
                )}</button
              >
            {/if}
            <button
              class="section-action"
              disabled={bodyLoading || !!bodyError}
              onclick={() => forward()}
              >{context.t('Forward', 'Transférer', 'Weiterleiten', 'Reenviar', '転送')}</button
            >
          {/if}
          <!-- "Spam" moves the message to its account's Spam folder. Not shown
               in Drafts/Sent (never spam) nor in Spam itself (already there).
               Optimistic: the row drops at once, the move runs in the
               background queue (see markSpam) - so no disabled/spinner. -->
          {#if selected.role !== 'drafts' && selected.role !== 'sent' && selected.role !== 'spam'}
            <button class="section-action" onclick={() => markSpam()}>
              {context.t('Spam', 'Pourriel', 'Spam', 'Spam', '迷惑メールにする')}
            </button>
          {/if}
          <!-- "Not spam" is the inverse, shown only in the Spam view: trust the
               sender (via the grain chooser) and move the message back to the
               Inbox, which also trains the server. See notSpam / applyNotSpam.
          -->
          {#if selected.role === 'spam'}
            <button class="section-action" onclick={() => void notSpam()}>
              {context.t(
                'Not spam',
                'Pas un pourriel',
                'Kein Spam',
                'No es spam',
                '迷惑メールではない',
              )}
            </button>
          {/if}
          <!-- "Delete" moves the message to Trash; in the Trash folder it is a
               permanent delete instead (the backend decides from the message's
               own folder, this label just follows the view). Optimistic: the
               row drops at once and the removal runs in the background queue
               (see deleteSelected) - so no disabled/spinner. -->
          <button class="section-action" onclick={deleteSelected}>
            {selected.role === 'trash'
              ? context.t(
                  'Delete permanently',
                  'Supprimer définitivement',
                  'Endgültig löschen',
                  'Eliminar definitivamente',
                  '完全に削除',
                )
              : context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}
          </button>
        {/snippet}
        {#snippet meta()}
          {#if selectedMessage}
            {@const from = parseAddr(selectedMessage.sender)}
            {@const to = parseAddr(
              showRecipient
                ? (selectedMessage.recipients[0] ?? selectedMessage.recipient)
                : accountRecipient(selectedMessage, accountOf(selectedMessage)),
            )}
            {@const replyTo = selectedMessage.replyTo.trim()}
            {@const showReplyTo =
              replyTo !== '' && parseAddr(replyTo).email.toLowerCase() !== from.email.toLowerCase()}
            {@const recipients = selectedMessage.recipients}
            {@const showRecipients = recipients.length > 1}
            <span class="meta-item">
              <!-- A small person icon marking the sender, before the name. A
                   PNG rather than the 👤 emoji: an emoji is drawn by the
                   platform's colour-emoji font and cannot be recoloured with
                   CSS. -->
              <img class="meta-sender-icon" src="/images/user.png" alt="" aria-hidden="true" />
              <span class="meta-value">
                {#if from.name}<span class="meta-name">{from.name}</span><span class="meta-email"
                    >&lt;{from.email}&gt;</span
                  >
                {:else}<span class="meta-email">{from.email}</span>{/if}
              </span>
              {#if showReplyTo}
                <MetaBadge
                  glyph="⇢"
                  label={context.t('Reply-To', 'Répondre à', 'Antwort an', 'Responder a', '返信先')}
                  value={replyTo}
                />
              {/if}
            </span>
            <span class="meta-item meta-to">
              <span class="meta-prefix">{context.t('to', 'à', 'an', 'para', '宛先')}</span>
              <span class="meta-value">
                {#if to.name}<span class="meta-name">{to.name}</span><span class="meta-email"
                    >&lt;{to.email}&gt;</span
                  >
                {:else}<span class="meta-email">{to.email}</span>{/if}
              </span>
              {#if showRecipients}
                <MetaBadge
                  icon="users"
                  label={context.t(
                    'Recipients',
                    'Destinataires',
                    'Empfänger',
                    'Destinatarios',
                    '受信者',
                  )}
                  value={recipients}
                />
              {/if}
            </span>
            <span class="meta-item meta-date">
              <span class="meta-value meta-datevalue"
                >{formatDate(selectedMessage.internalDate)}</span
              >
            </span>
          {/if}
        {/snippet}
      </ReadingPane>
      {#if sourceMessageId !== null}
        <SourceModal messageId={sourceMessageId} onclose={() => (sourceMessageId = null)} />
      {/if}
      {#if selectedMessage && remoteModalOpen}
        <RemoteImagesModal
          options={remoteAllowOptions}
          title={context.t(
            'Display images',
            'Afficher les images',
            'Bilder anzeigen',
            'Mostrar imágenes',
            '画像を表示',
          )}
          intro={context.t(
            'Always display images from:',
            'Toujours afficher les images de :',
            'Bilder immer anzeigen von:',
            'Mostrar siempre las imágenes de:',
            '次の差出人からの画像を常に表示：',
          )}
          onchoose={chooseAllow}
          onclose={() => (remoteModalOpen = false)}
        />
      {/if}
      {#if notSpamChoice.open}
        <RemoteImagesModal
          options={notSpamChoice.options}
          title={context.t(
            'Keep out of spam',
            'Garder hors des pourriels',
            'Nicht als Spam einstufen',
            'Mantener fuera de Spam',
            '迷惑メールにしない',
          )}
          intro={context.t(
            'Never file mail as spam from:',
            'Ne jamais classer en pourriel le courrier de :',
            'E-Mails nie als Spam einstufen von:',
            'No marcar nunca como spam el correo de:',
            '次の差出人からのメールを迷惑メールにしない：',
          )}
          onchoose={(key) => notSpamChoice.choose(key)}
          onclose={() => (notSpamChoice.open = false)}
        />
      {/if}
      {#if blockChoice.open}
        <RemoteImagesModal
          options={blockChoice.options}
          title={context.t(
            'Block sender',
            "Bloquer l'expéditeur",
            'Absender blockieren',
            'Bloquear remitente',
            '差出人をブロック',
          )}
          intro={context.t(
            'Move mail to spam from:',
            'Déplacer vers les pourriels le courrier de :',
            'E-Mails in den Spam-Ordner verschieben von:',
            'Mover a Spam el correo de:',
            '次の差出人からのメールを迷惑メールに移動：',
          )}
          onchoose={(key) => blockChoice.choose(key)}
          onclose={() => (blockChoice.open = false)}
        />
      {/if}
    {:else}
      <!-- Feeds view: its own list + reading pane (the same MessageList /
           ReadingPane). -->
      <FeedsView
        feedId={feedSelected.feedId}
        title={feedSelected.feedName}
        msgZoom={feedMsgZoom}
        onmsgzoom={(z) => (feedMsgZoom = z)}
        onbodyel={(el) => (feedBodyEl = el)}
        senderW={feedSenderW}
        dateW={feedDateW}
        onwidths={(s, d) => {
          feedSenderW = s;
          feedDateW = d;
        }}
        sortKey={feedSortKey}
        sortAsc={feedSortAsc}
        onsortchange={(k, a) => {
          feedSortKey = k;
          feedSortAsc = a;
        }}
      />
    {/if}
  </section>
</main>

{#if emlFiles.length}
  <!-- .eml files opened with the app (see openFilesWithApp). Before the error
       modal, which must show over it. -->
  <EmlViewer
    bind:this={emlViewerRef}
    files={emlFiles}
    accounts={treeAccounts}
    fontName={msgFontAuto ? msgFontName : ''}
    onclose={closeEmlViewer}
    onimported={(role, accountId) => void afterImport(role, accountId)}
  />
{/if}

{#if actionError}
  <!-- A failed message action (a flag the server rejected, a move/delete that
       could not reach the server, a failed save). Shown in a modal the user has
       to dismiss - not closable by clicking outside. Cleared on close. -->
  <ErrorModal message={actionError} onclose={() => (actionError = '')} />
{/if}

{#if suggestDefaultMail}
  <!-- The one-time "Open email links with this app?" card
       (maybeSuggestDefaultMail). -->
  <DefaultMailSuggestion onclose={() => (suggestDefaultMail = false)} />
{/if}

{#if msgMenu}
  <!-- Right-click menu on a message row (ContextMenu: an invisible backdrop
       catches the next click, or right-click, anywhere and dismisses it). -->
  <ContextMenu x={msgMenu.x} y={msgMenu.y} onclose={() => (msgMenu = null)}>
    <!-- Reply / Reply to all / Forward - open the composer prefilled from the
         row under the pointer (its body is fetched first if not yet
         downloaded).
         Not shown in Drafts, where the action is Continue editing, not reply.
    -->
    {#if selected.role !== 'drafts'}
      <button
        role="menuitem"
        onclick={() => {
          const m = msgMenu;
          msgMenu = null;
          if (m) void reply(false, m.message);
        }}>{context.t('Reply', 'Répondre', 'Antworten', 'Responder', '返信')}</button
      >
      {#if replyAllMakesSense(msgMenu.message)}
        <button
          role="menuitem"
          onclick={() => {
            const m = msgMenu;
            msgMenu = null;
            if (m) void reply(true, m.message);
          }}
          >{context.t(
            'Reply to all',
            'Répondre à tous',
            'Allen antworten',
            'Responder a todos',
            '全員に返信',
          )}</button
        >
      {/if}
      <button
        role="menuitem"
        onclick={() => {
          const m = msgMenu;
          msgMenu = null;
          if (m) void forward(m.message);
        }}>{context.t('Forward', 'Transférer', 'Weiterleiten', 'Reenviar', '転送')}</button
      >
      <div class="ctx-sep" role="separator"></div>
    {/if}
    <!-- One entry, the opposite of the state the row shows: an unread message
         offers "Mark as read" and vice versa (see setRead). -->
    <button
      role="menuitem"
      disabled={mutating}
      onclick={() => {
        const m = msgMenu;
        msgMenu = null;
        if (m) void setRead(m.message, m.message.unread);
      }}
      >{msgMenu.message.unread
        ? context.t(
            'Mark as read',
            'Marquer comme lu',
            'Als gelesen markieren',
            'Marcar como leído',
            '既読にする',
          )
        : context.t(
            'Mark as unread',
            'Marquer comme non lu',
            'Als ungelesen markieren',
            'Marcar como no leído',
            '未読にする',
          )}</button
    >
    <!-- "Move to" - a flyout listing every folder role except the current one.
         Hover (or click the parent) opens it; it flips leftward near the screen
         edge (moveLeft). Each target moves the message to that role of its own
         account. -->
    <div
      class="ctx-sub"
      role="none"
      onmouseenter={() => (moveOpen = true)}
      onmouseleave={() => (moveOpen = false)}
    >
      <button
        class="ctx-parent"
        class:open={moveOpen}
        role="menuitem"
        aria-haspopup="true"
        aria-expanded={moveOpen}
        disabled={mutating}
        onclick={() => (moveOpen = !moveOpen)}
      >
        <span>{context.t('Move to', 'Déplacer vers', 'Verschieben nach', 'Mover a', '移動先')}</span
        >
        <span class="ctx-caret" aria-hidden="true">{moveLeft ? '◂' : '▸'}</span>
      </button>
      {#if moveOpen}
        <div class="ctx-submenu" class:left={moveLeft} role="menu">
          {#each moveTargets as role (role)}
            <button
              role="menuitem"
              disabled={mutating}
              onclick={() => {
                const m = msgMenu;
                msgMenu = null;
                if (m) void moveMessage(m.message, role);
              }}>{roleLabel(context, role)}</button
            >
          {/each}
        </div>
      {/if}
    </div>
    <!-- "Spam": in the Inbox view, the same action as the reading pane's
         button, on the row under the pointer (see markSpam). -->
    {#if selected.role === 'inbox'}
      <button
        role="menuitem"
        onclick={() => {
          const m = msgMenu;
          msgMenu = null;
          if (m) markSpam(m.message.id);
        }}>{context.t('Spam', 'Pourriel', 'Spam', 'Spam', '迷惑メールにする')}</button
      >
    {/if}
    <!-- "Not spam": in the Spam view, the same action as the reading pane's
         button, on the row under the pointer (see notSpam / applyNotSpam). -->
    {#if selected.role === 'spam'}
      <button
        role="menuitem"
        onclick={() => {
          const m = msgMenu;
          msgMenu = null;
          if (m) void notSpam(m.message);
        }}
        >{context.t(
          'Not spam',
          'Pas un pourriel',
          'Kein Spam',
          'No es spam',
          '迷惑メールではない',
        )}</button
      >
    {/if}
    <!-- "Block sender": in the Inbox, Spam and Trash views. Opens the grain
         chooser and adds the sender to the block list. From the Inbox it also
         moves this message to Spam; in Spam/Trash it leaves the message where
         it is (see blockSender / applyBlock). -->
    {#if selected.role === 'inbox' || selected.role === 'spam' || selected.role === 'trash'}
      <button
        role="menuitem"
        disabled={mutating}
        onclick={() => {
          const m = msgMenu;
          msgMenu = null;
          if (m) void blockSender(m.message);
        }}
        >{context.t(
          'Block sender',
          "Bloquer l'expéditeur",
          'Absender blockieren',
          'Bloquear remitente',
          '差出人をブロック',
        )}</button
      >
    {/if}
    <div class="ctx-sep" role="separator"></div>
    <!-- "Show original font" / "Favorite font": a display toggle of the OPEN
         message, so only on its row, while the message-font feature is on
         (msgFontAuto, see forceDefaultFont) AND the message sets a font of its
         own (htmlSetsFont - otherwise both states look the same).
         Forced = the preferred font; off = the sender's own font. Display-only,
         so a reply still quotes the original font. Resets to forced when the
         message changes. -->
    {#if msgFontAuto && openMessageSetsFont && msgMenu.message.id === selectedMessageId}
      <button
        role="menuitem"
        onclick={() => {
          msgMenu = null;
          forceDefaultFont = !forceDefaultFont;
        }}
        >{forceDefaultFont
          ? context.t(
              'Show original font',
              "Voir la police d'origine",
              'Originalschriftart anzeigen',
              'Mostrar la fuente original',
              '元のフォントを表示',
            )
          : context.t(
              'Favorite font',
              'Police favorite',
              'Bevorzugte Schriftart',
              'Fuente favorita',
              'お気に入りのフォント',
            )}</button
      >
    {/if}
    <!-- "Source": the raw message in the Source modal (the backend downloads it
         first if the message never was opened). -->
    <button
      role="menuitem"
      onclick={() => {
        const m = msgMenu;
        msgMenu = null;
        if (m) sourceMessageId = m.message.id;
      }}>{context.t('Source', 'Source', 'Quelltext', 'Código fuente', 'ソース')}</button
    >
    <!-- "Save as…": the message as an .eml file (its raw source - see
         saveAsEml). -->
    <button
      role="menuitem"
      onclick={() => {
        const m = msgMenu;
        msgMenu = null;
        if (m) void saveAsEml(m.message);
      }}
      >{context.t(
        'Save as…',
        'Enregistrer sous…',
        'Speichern unter…',
        'Guardar como…',
        '名前を付けて保存…',
      )}</button
    >
    <!-- "Print…": the message with a header, through the system print dialog
         (see printMessage).
         Ctrl/Cmd+P does the same on the selected message. -->
    <button
      class="ctx-shortcut"
      role="menuitem"
      onclick={() => {
        const m = msgMenu;
        msgMenu = null;
        if (m) void printMessage(m.message);
      }}
    >
      <span>{context.t('Print…', 'Imprimer…', 'Drucken…', 'Imprimir…', '印刷…')}</span>
      <span class="ctx-key" aria-hidden="true">{printKeyLabel}</span>
    </button>
  </ContextMenu>
{/if}

{#if folderMenu}
  <!-- Right-click menu on a folder-tree row: "Update" on an account's Inbox row
       (syncs that one account), "Mark all as read" on every row, "Import
       messages…" where the target account is known, and "Delete all" on Trash /
       Spam / Sent (opens the confirmation). -->
  <ContextMenu x={folderMenu.x} y={folderMenu.y} onclose={() => (folderMenu = null)}>
    {#if folderMenu.role === 'inbox' && folderMenu.accountId !== null}
      <button
        role="menuitem"
        disabled={syncing}
        onclick={() => {
          const f = folderMenu;
          folderMenu = null;
          if (f) void updateFolders(f.accountId);
        }}>{context.t('Update', 'Mettre à jour', 'Aktualisieren', 'Actualizar', '更新')}</button
      >
    {/if}
    <button
      role="menuitem"
      onclick={() => {
        const f = folderMenu;
        folderMenu = null;
        if (f) markFolderRead(f.role, f.accountId);
      }}
      >{context.t(
        'Mark all as read',
        'Tout marquer comme lu',
        'Alle als gelesen markieren',
        'Marcar todo como leído',
        'すべて既読にする',
      )}</button
    >
    <!-- "Import messages…": .eml files into this folder of the row's account
         (on a root row only when there is a single account - see
         importAccountId). -->
    {#if importAccountId(folderMenu.accountId) !== null}
      <button
        role="menuitem"
        disabled={mutating}
        onclick={() => {
          const f = folderMenu;
          folderMenu = null;
          const accountId = f ? importAccountId(f.accountId) : null;
          if (f && accountId !== null) void importIntoFolder(f.role, accountId);
        }}
        >{context.t(
          'Import messages…',
          'Importer des messages…',
          'Nachrichten importieren…',
          'Importar mensajes…',
          'メッセージをインポート…',
        )}</button
      >
    {/if}
    {#if folderMenu.role === 'trash' || folderMenu.role === 'spam' || folderMenu.role === 'sent'}
      <button
        role="menuitem"
        disabled={mutating}
        onclick={() => {
          const f = folderMenu;
          folderMenu = null;
          if (f) confirmEmpty = { role: f.role, accountId: f.accountId };
        }}
        >{context.t(
          'Delete all',
          'Tout supprimer',
          'Alle löschen',
          'Eliminar todo',
          'すべて削除',
        )}</button
      >
    {/if}
  </ContextMenu>
{/if}

{#if feedMenu}
  <!-- Right-click menu on a Feeds-tree row: "Update" and "Mark all as read"
       this feed (a leaf) or every feed (the root). -->
  <ContextMenu x={feedMenu.x} y={feedMenu.y} onclose={() => (feedMenu = null)}>
    <button
      role="menuitem"
      disabled={feedRefreshing}
      onclick={() => {
        const m = feedMenu;
        feedMenu = null;
        if (m) void refreshFeeds(m.feedId, true);
      }}>{context.t('Update', 'Mettre à jour', 'Aktualisieren', 'Actualizar', '更新')}</button
    >
    <button
      role="menuitem"
      onclick={() => {
        const m = feedMenu;
        feedMenu = null;
        if (m) void markFeedRead(m.feedId);
      }}
      >{context.t(
        'Mark all as read',
        'Tout marquer comme lu',
        'Alle als gelesen markieren',
        'Marcar todo como leído',
        'すべて既読にする',
      )}</button
    >
  </ContextMenu>
{/if}

{#if emlMenu}
  <!-- Right-click menu on an empty spot (see openEmlMenu): open message files
       in the viewer. -->
  <ContextMenu x={emlMenu.x} y={emlMenu.y} onclose={() => (emlMenu = null)}>
    <button
      role="menuitem"
      onclick={() => {
        emlMenu = null;
        void openEmlDialog();
      }}
      >{context.t(
        'Open an .eml file…',
        'Ouvrir un fichier .eml…',
        'Eine .eml-Datei öffnen…',
        'Abrir un archivo .eml…',
        '.emlファイルを開く…',
      )}</button
    >
  </ContextMenu>
{/if}

{#if dropActive}
  <!-- Files dragged over the window (onWindowDrop): .eml files open in the
       viewer. Lets every pointer event through, to the window's handlers. -->
  <div class="drop-overlay" aria-hidden="true">
    <p>
      {context.t(
        'Drop .eml files to open them',
        'Déposez des fichiers .eml pour les ouvrir',
        'Lege .eml-Dateien hier ab, um sie zu öffnen',
        'Suelta archivos .eml para abrirlos',
        '.emlファイルをドロップして開く',
      )}
    </p>
  </div>
{/if}

{#if frameMenu}
  <!-- Right-click menu over an image or link in the message frame (forwarded by
       the main process - the sealed frame has no menu of its own). Over the
       .eml viewer when the message is shown there. -->
  <ContextMenu
    x={frameMenu.x}
    y={frameMenu.y}
    layer={emlFiles.length > 0 ? 'viewer' : 'page'}
    onclose={() => (frameMenu = null)}
  >
    {#if frameMenu.imageUrl}
      <button
        role="menuitem"
        onclick={() => {
          const u = frameMenu?.imageUrl;
          if (u) void openImage(u);
        }}>{context.t('Open', 'Ouvrir', 'Öffnen', 'Abrir', '開く')}</button
      >
      <button
        role="menuitem"
        onclick={() => {
          const u = frameMenu?.imageUrl;
          if (u) void saveImage(u);
        }}
        >{context.t(
          'Save image',
          "Enregistrer l'image",
          'Bild speichern',
          'Guardar imagen',
          '画像を保存',
        )}</button
      >
      {#if isRemoteImage(frameMenu.imageUrl)}
        <button
          role="menuitem"
          onclick={() => {
            const u = frameMenu?.imageUrl;
            if (u) void copyLocation(u);
          }}
          >{context.t(
            'Copy image location',
            "Copier l'adresse de l'image",
            'Bildadresse kopieren',
            'Copiar la dirección de la imagen',
            '画像のアドレスをコピー',
          )}</button
        >
      {/if}
    {/if}
    {#if frameMenu.linkUrl}
      <button
        role="menuitem"
        onclick={() => {
          const u = frameMenu?.linkUrl;
          if (u) void copyLocation(u);
        }}
        >{context.t(
          'Copy link location',
          "Copier l'adresse du lien",
          'Linkadresse kopieren',
          'Copiar la dirección del enlace',
          'リンクのアドレスをコピー',
        )}</button
      >
    {/if}
  </ContextMenu>
{/if}

{#if confirmEmpty}
  <!-- The confirmation before emptying a folder (EmptyFolderDialog). -->
  <EmptyFolderDialog
    role={confirmEmpty.role}
    account={confirmEmpty.accountId === null
      ? null
      : (treeAccounts.find((a) => a.id === confirmEmpty?.accountId)?.name ?? '')}
    onconfirm={emptyFolderConfirmed}
    oncancel={() => (confirmEmpty = null)}
  />
{/if}

<style lang="scss">
  // Two regions side by side: a resizable left panel ("Folders") and the right
  // side. The left width persists (one `settings` row, key `layout`, a JSON
  // blob), clamped to LIMITS on restore.
  .layout {
    flex: 1;
    display: flex;
    min-height: 0;
    // While a waiting action runs (Move to, an import) or a fetch
    // the user waits on (an image opened full size, a body fetched for reply /
    // print) the pointer shows the "busy" cursor everywhere - a catch-all cue,
    // and the only feedback for an action started from a menu, which closes the
    // moment it is clicked.
    &.busy,
    &.busy * {
      cursor: progress;
    }
  }

  .left {
    position: relative;
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: var(--color-surface);
    // No border-right here: the `.resize-x` handle draws the visible divider.
    // The handle is absolutely positioned over the panel's right edge, so the
    // panel reserves its 8px: without that the content (and its scrollbar) runs
    // underneath the divider and the bar is clipped by it.
    padding-right: 8px;
  }

  // The right side is a vertical stack: a message list on top (fixed height,
  // persisted, drag-resizable) and the reading pane filling the rest below.
  .right {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  // Top pane: the message list. Its height persists (the `layout` blob's
  // `listH`), clamped to LIMITS.listH; the reading pane takes whatever's left.
  .pane-list {
    position: relative;
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--color-bg);
    color: var(--color-text);
    // Reserve the drag divider's 8px at the bottom (it is absolutely positioned
    // over this pane). Without it the scroll area - and therefore the last 8px
    // of its scrollbar - sits underneath the divider. `box-sizing: border-box`
    // (the global reset) keeps the pane's persisted `listH` height exact.
    padding-bottom: 8px;
  }

  // The reading pane's own styles are in ReadingPane.svelte; this file styles
  // the list pane and the content of the snippets it passes to the pane.

  // Covers a sub-pixel paint bleed at the top of the message list under a
  // fractional devicePixelRatio (e.g. 2.7; clean at integer dpr / 100%).
  // The `.section-body` scroll layer clips its top edge a hair high on the
  // device grid, so ~1px of the topmost row paints just ABOVE the scroll area,
  // up into the title bar's bottom edge. It sits flush in layout (no gap) and
  // the bleeding layer composites above ordinary content, so nothing painted
  // inside the scroller - or merely opaque - hides it: the cover must be a
  // composited layer, positioned UPWARD into the title bar (not down over the
  // header, which is opaque and fine).
  //
  // `.list-head-cap` is a zero-height flex item right before `.section-body`
  // (`.pane-list` has no flex gap, so it adds no space and its top always
  // aligns with the scroll area's top - search bar open or not). Its `::after`
  // paints the panel colour upward over the bleed, and `translateZ(0)`
  // composites it so it wins over the accelerated scroll layer.
  .list-head-cap {
    position: relative;
    z-index: 2;
    height: 0;
  }

  .list-head-cap::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    // The exact device row the bleed lands on shifts with the zoom, so a strip
    // reaching only DOWN to the scroll-area top would leave a rounding gap at
    // its own bottom edge at some zooms. Instead it straddles the boundary
    // generously in BOTH directions - the scroll area top sits 4px down inside
    // this 6px strip - so no rounding can open a gap on either side. It stays
    // invisible because each half is painted its own colour: the panel colour
    // above the boundary (over the title bar), the header colour below it (over
    // the opaque column header, whose label is further down under its padding),
    // with the title bar's 1px separator redrawn at the seam. All theme vars,
    // so it tracks the palette.
    bottom: -2px;
    height: 6px;
    background: linear-gradient(
      to bottom,
      var(--color-bg) 0 3px,
      var(--color-border) 3px 4px,
      var(--color-surface) 4px 6px
    );
    transform: translateZ(0);
    pointer-events: none;
  }

  // "Move to" flyout. The parent row holds the submenu, positioned to its side.
  .ctx-sub {
    position: relative;
    display: flex;
    flex-direction: column;

    .ctx-parent {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      // Keep the parent highlighted while its submenu is open.
      &.open:not(:disabled) {
        background: var(--color-menu-hover);
        color: var(--color-menu-hover-text);
      }
    }

    .ctx-caret {
      font-size: 0.7rem;
      opacity: 0.7;
    }
  }

  .ctx-submenu {
    position: absolute;
    top: -5px; // line the first item up with the parent (menu padding is 4px).
    left: 100%;
    margin-left: 2px;
    min-width: 140px;
    display: flex;
    flex-direction: column;
    padding: 4px;
    background: var(--color-menu-bg);
    border: 1px solid var(--color-menu-border);
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);

    // Near the right edge, open to the left of the parent instead.
    &.left {
      left: auto;
      right: 100%;
      margin-left: 0;
      margin-right: 2px;
    }
  }

  // The meta row's CHILDREN (its container is ReadingPane's): this component's
  // `meta` snippet renders them, so their styles are here.

  // One From/To/Date group = an inline label + value. min-width:0 lets it
  // shrink below its content so the value can ellipsise.
  .meta-item {
    display: flex;
    align-items: baseline;
    gap: 5px;
    min-width: 0;
  }

  // The recipient and date groups each carry a thin vertical rule on their
  // left, separating From | To | Date on one line.
  .meta-to,
  .meta-date {
    border-left: 1px solid var(--color-border-strong);
    padding-left: 16px;
  }

  // Date is short - never shrinks or wraps.
  .meta-date {
    flex: none;
  }

  // A quiet lowercase prefix ("to") before the recipient - no field label on
  // the sender, which reads as the sender by position.
  .meta-prefix {
    flex: none;
    color: var(--color-text-muted);
  }

  .meta-value {
    min-width: 0;
    color: var(--color-text);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  // The person icon before the sender name: small, muted, never shrinks. Sized
  // in em so it tracks the header font; the source PNG is near-square.
  .meta-sender-icon {
    flex: none;
    width: 0.95em;
    height: 0.95em;
    object-fit: contain;
    opacity: 0.7;
    align-self: center;
  }

  // The display name leads (bold, near-black); the <address> follows, muted.
  .meta-name {
    font-weight: 600;
    color: var(--color-heading);
  }

  // The To name is not bold, so the sender line leads (in every view, Sent /
  // Drafts included).
  .meta-to .meta-name {
    font-weight: 400;
  }

  .meta-email {
    margin-left: 5px;
    color: var(--color-text-muted);
  }

  // Date has no label - right-aligned and muted, it reads as metadata.
  .meta-datevalue {
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  // Horizontal drag-resize handle between the two panes (drag down grows the
  // list). Mirrors `.resize-x` but on the Y axis; it sits at the pane's bottom.
  // The 8px element is the hit area; the centered `::before` line is the
  // always- visible divider (see `.resize-x` for the shared treatment).
  .resize-y {
    position: absolute;
    left: 0;
    bottom: 0;
    width: 100%;
    height: 8px;
    cursor: ns-resize;
    z-index: 5;
    touch-action: none;
    // Opaque: the pane reserves this band as padding, so nothing scrolls under
    // it, but a solid background keeps the divider reading as a hard edge
    // between the two panes rather than a gap.
    background: var(--color-bg);

    &::before {
      content: '';
      position: absolute;
      left: 0;
      right: 0;
      top: 50%;
      transform: translateY(-50%);
      height: 2px;
      background: var(--color-border-strong);
      transition: background 0.12s ease;
    }

    &:hover::before,
    &:active::before {
      height: 3px;
      background: var(--color-primary-dark);
    }
  }

  // Section title bar: the title on the left, its actions on the right.
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px 5px 12px;
    border-bottom: 1px solid var(--color-border);
  }

  .section-title {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--color-heading);
  }

  // The message-list title grows with the selection (role, then account
  // address), so it truncates rather than wrapping - the search button must
  // keep its place on the row. It is a small flex row: a folder glyph, the
  // role name, then (for a single account) a chevron and the address as a
  // quiet chip.
  .section-title.list-title {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .list-title .lt-icon {
    flex: none;
    width: 15px;
    height: 15px;
    color: var(--color-text-muted);
  }

  .list-title .lt-folder {
    flex: none;
    color: var(--color-heading);
    font-size: 0.98rem;
  }

  .list-title .lt-sep {
    flex: none;
    width: 12px;
    height: 12px;
    color: var(--color-text-muted);
    opacity: 0.7;
  }

  // The account address can be long - it is the part that truncates, so the
  // folder name and the chrome always stay readable. A defined chip (fill +
  // border + full-contrast text) so it stands out from the role name even in a
  // monochrome palette, where a colour tint would read as too faint.
  .list-title .lt-account {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    padding: 1.5px 8px;
    font-size: 0.86rem;
    font-weight: 500;
    letter-spacing: 0;
    color: var(--color-text);
    background: var(--color-surface-alt);
    border: 1px solid var(--color-border-strong);
    border-radius: 5px;
  }

  // Small, quiet button for a section title bar (the default button style is
  // the loud primary one).
  .section-action {
    flex: none;
    padding: 0.15rem 0.5rem;
    font-size: 0.75rem;
    font-weight: 500;
    line-height: 1.3;
    // At rest: a soft fill and a strong border, so it reads as a button.
    background: var(--color-hover);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 4px;

    // Hover lifts a step further: a stronger fill, the accent border and the
    // heading text colour.
    &:hover {
      background: var(--color-select);
      border-color: var(--color-accent);
      color: var(--color-heading);
    }
  }

  // Primary blue action buttons: the "+ New Message" button in the message-list
  // header, and the "Continue…" button on a draft in the reading pane. Both are
  // `.section-action`s lifted to the primary blue so they read as the main
  // action, not another toolbar control. `.section-action.continue`
  // out-specifies the base `.section-action` fill while keeping the
  // reading-pane padding; the Reply / Reply-all buttons
  // (`.section-action.primary`) share the same lift.
  .new-msg-btn,
  .section-action.continue,
  .section-action.primary {
    font-weight: 600;
    background: var(--color-action);
    border-color: var(--color-action);
    color: var(--color-action-text);

    &:hover:not(:disabled) {
      // Darker than the resting blue (not lighter) so the white label keeps
      // strong contrast on hover.
      background: var(--color-action-hover);
      border-color: var(--color-action-hover);
      color: var(--color-action-text);
    }
  }

  // Groups the header's action controls (search toggle, unread-only filter,
  // "+ New Message") on the right.
  .head-actions {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  // Icon-only square button (the search toggle, the unread-only filter, the
  // search's close ✕). Quiet by default, lights up on hover and when active.
  .icon-btn {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;

    svg {
      width: 15px;
      height: 15px;
    }

    &:hover {
      background: var(--color-hover);
      color: var(--color-text);
    }

    // Selected (the search bar open, the unread-only filter on): the
    // message-font toggle's "on" look - the hover fill + the Reply button's
    // blue for a bold glyph and the border.
    &.active,
    &.toggle.on {
      background: var(--color-hover);
      color: var(--color-action);
      border-color: var(--color-action);

      svg {
        stroke-width: 3;
      }
    }
  }

  // The icon toggles at rest (the search toggle, the unread-only filter) show a
  // muted glyph - a touch lighter than full text - and take NO hover
  // background.
  // The ✕ close button (.search-close) and the active / on state keep the
  // standard icon-btn look.
  .icon-btn:not(.search-close):not(.active):not(.on) {
    color: var(--color-text-muted);

    // No hover background: hover brightens the glyph to the heading colour and
    // shows a border for feedback.
    &:hover {
      background: transparent;
      color: var(--color-heading);
      border-color: var(--color-border-strong);
    }
  }

  // The message-font toggle sits among the reading pane's text buttons, so it
  // takes their height (~20px) rather than the 24px icon square, and like them
  // it always shows its border (the other icon buttons' hover look is its
  // resting look; hover lifts the border to the accent, as theirs).
  // On (the favorite font forced) = the shared selected look (see .icon-btn): a
  // bold blue glyph and a blue border. `.toggle` keeps these later rules ahead
  // of the `.icon-btn:not(...)` muted rest/hover rules above.
  .icon-btn.toggle.font-toggle {
    width: 20px;
    height: 20px;
    color: var(--color-heading);
    border-color: var(--color-border-strong);

    svg {
      width: 12px;
      height: 12px;
    }

    &:hover {
      border-color: var(--color-accent);
    }

    // The Reply button's blue for the glyph and the border, so "on" reads at a
    // glance.
    &.on {
      color: var(--color-action);
      border-color: var(--color-action);
    }

    &.on svg {
      stroke-width: 3;
    }

    // Keep the "on" fill under the pointer (the muted hover rule above clears
    // the background).
    &.on:hover {
      background: var(--color-hover);
    }
  }

  // The revealed search row, between the header and the list body. A recessed
  // channel: a slightly darker fill with soft inset shadows on the top and
  // bottom edges, so the band reads as sunken/distinct without any hard rules.
  .search-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 8px;
    background: var(--color-surface);
    box-shadow:
      inset 0 3px 3px -3px rgba(0, 0, 0, 0.8),
      inset 0 -3px 3px -3px rgba(0, 0, 0, 0.8);
  }

  .search-lead {
    flex: none;
    width: 14px;
    height: 14px;
    color: var(--color-text-muted);
  }

  // The field colours (--color-field-*), set apart from the surface band so it
  // reads as a proper input, with their own text / placeholder colours (both
  // palettes).
  .search-input {
    flex: 1;
    min-width: 0;
    padding: 3px 6px;
    font: inherit;
    font-size: 0.8rem;
    // An amber tint (the find bar's too, in ReadingPane) layered over the field
    // background, so the field keeps its readable text colour.
    background:
      linear-gradient(var(--color-search-active), var(--color-search-active)), var(--color-field-bg);
    color: var(--color-field-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 4px;
    outline: none;

    &::placeholder {
      color: var(--color-field-placeholder);
    }

    &:focus {
      border-color: var(--color-primary-dark);
    }
  }

  // Match count next to the query.
  .search-count {
    flex: none;
    font-size: 0.72rem;
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .search-close svg {
    width: 13px;
    height: 13px;
  }

  .section-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }

  // The "Drop to open" overlay (onWindowDragOver), above everything - the .eml
  // viewer included.
  .drop-overlay {
    position: fixed;
    inset: 0;
    z-index: 2000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--color-surface) 70%, transparent);
    border: 3px dashed var(--color-accent);
    pointer-events: none;

    p {
      padding: 0.8rem 1.4rem;
      background: var(--color-surface);
      border-radius: 8px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
      font-size: 1.1rem;
    }
  }

  // Drag-resize handle on the left panel's right edge (drag right grows). The
  // 8px element is the hit area; the centered `::before` line is the always-
  // visible divider (same treatment as `.resize-y` between the right panes).
  .resize-x {
    position: absolute;
    top: 0;
    right: 0;
    width: 8px;
    height: 100%;
    cursor: ew-resize;
    z-index: 5;
    touch-action: none;

    &::before {
      content: '';
      position: absolute;
      top: 0;
      bottom: 0;
      left: 50%;
      transform: translateX(-50%);
      width: 2px;
      background: var(--color-border-strong);
      transition: background 0.12s ease;
    }

    &:hover::before,
    &:active::before {
      width: 3px;
      background: var(--color-primary-dark);
    }
  }
</style>
