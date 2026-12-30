<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The rich-text (HTML) body editor for the compose / reply window.
  //
  // Built on Squire (`squire-rte`) - Fastmail's email editor - because it keeps
  // the *HTML as the source of truth* rather than a schema/model, so it can
  // round-trip arbitrary third-party HTML intact (what a reply that quotes the
  // original message needs). Schema-based editors (Tiptap, Quill) normalize the
  // HTML into their own model and drop what it cannot express.
  //
  // The toolbar exposes ALL of Squire's built-in editing commands (marks,
  // lists, quote/indent, alignment, direction, font/colour, undo/redo, clear),
  // even the ones rarely used - deliberately: the full default set is surfaced.
  //
  // Squire 2.x REQUIRES a sanitizer for any HTML it takes in (setHTML / insert
  // / paste). The editor runs in the app's *privileged* origin (not the sealed
  // reading-pane iframe), so quoting an untrusted sender's HTML without
  // sanitizing would be script execution in the app - DOMPurify is the
  // boundary.
  //
  // Undo/redo (Ctrl-Z, Ctrl-Shift-Z / Ctrl-Y) is Squire's own history stack,
  // bound by Squire itself - the toolbar buttons just call undo()/redo().
  //
  // Remote images: the page's CSP lets images load only from the app itself, so
  // a quoted message's remote images show only when its sender's images are
  // allowed (`remoteImages`, the same rule as the reading pane) - then every
  // HTML coming in is pointed at the app's image proxy, and every HTML going
  // out (getHtml, the onhtml mirror) is turned back to the original URLs, so a
  // draft or a sent message never carries the app's local address.
  //
  // Body zoom: the toolbar's − / % / + cluster (and Ctrl/Cmd + wheel over the
  // body) scales the editing surface only - display only, never part of the
  // HTML. Persisted (setting `composeZoom`), so every compose window opens at
  // the chosen size. See "Body zoom" below.
  //============================================================================

  import { onMount } from 'svelte';
  import Squire from 'squire-rte';
  import DOMPurify from 'dompurify';
  import { getAppContext } from '$lib/common/context.svelte';
  import { tip } from '$lib/client/tooltip';
  import { invoke } from '$lib/client/backend';
  import { appearancePrefs, followAppearancePrefs } from '$lib/client/appearancePrefs.svelte';
  import EmojiModal from '$lib/client/EmojiModal.svelte';
  import { proxifyRemoteImages, restoreRemoteImages } from '$lib/client/messageHtml';
  import { htmlToPlainText, keepPreservedNewlines, showNewLine } from '$lib/client/composeText';

  const context = getAppContext();

  /**
   * `onhtml` is one-way *out*: it mirrors the editor content on every change so
   * the parent can read it at send time. `initialHtml` seeds the editor once (a
   * reply quote / a signature); feeding the HTML back in is deliberately NOT
   * done, or it would fight the editor as the source of truth. `onAttach` is
   * fired by the paperclip toolbar button. Attachments are NOT part of the body
   * HTML (they become separate MIME parts at send time), so the editor only
   * triggers the picker - the compose page owns the attachment list.
   * `autofocus` (mount only) puts the caret in the editor as soon as it is
   * ready, at the very start of the content - what a reply wants (type above
   * the quoted original) instead of focusing the To field. `remoteImages`
   * (mount only, like `initialHtml`; setHtml carries its own) lets the
   * content's remote images load through the image proxy - see the header.
   */
  const {
    initialHtml = '',
    autofocus = false,
    remoteImages = false,
    onAttach,
    onhtml = (_html: string) => {},
  }: {
    onhtml?: (html: string) => void;
    initialHtml?: string;
    autofocus?: boolean;
    remoteImages?: boolean;
    onAttach?: () => void;
  } = $props();

  /**
   * Whether the HTML coming in now may show remote images: seeded on mount,
   * then set by each setHtml (a new prefill for an already-open window). Read
   * by the sanitizer.
   */
  let allowRemote = false;

  let root: HTMLDivElement;
  /**
   * The body's scroll container (around `root`, which is zoomed and never
   * scrolls itself).
   */
  let scrollEl: HTMLDivElement;
  let toolbarEl: HTMLDivElement | undefined;
  let editor: Squire | null = null;
  /**
   * The last HTML mirrored out (what getHtml returns before the editor exists).
   */
  let html = '';

  /**
   * Active state of the togglable marks, refreshed as the cursor/selection
   * moves.
   * Keyed by the tag Squire uses (hasFormat matches the exact tag).
   */
  const MARK_TAGS = ['B', 'I', 'U', 'S', 'SUB', 'SUP', 'CODE'] as const;
  type MarkTag = (typeof MARK_TAGS)[number];
  const active = $state<Record<MarkTag, boolean>>({
    B: false,
    I: false,
    U: false,
    S: false,
    SUB: false,
    SUP: false,
    CODE: false,
  });

  /**
   * The little URL bar for the link button. `savedRange` keeps the selection
   * alive while focus is in the URL input (and while the image picker is open).
   */
  let prompting = $state<null | 'link'>(null);
  let urlValue = $state('');
  let urlInput = $state<HTMLInputElement>();
  let savedRange: Range | null = null;

  /**
   * Inline image insert: a hidden native file picker. Images are embedded as
   * data: URIs carrying the ORIGINAL bytes (no re-encoding) so what is sent is
   * exactly what was picked - same quality/size, animated GIFs keep animating.
   * The send step (src/lib/server/mail/mimeBuild.ts) rewrites each data: image
   * into a cid: part of a multipart/related.
   * URL-based images are deliberately not offered.
   */
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  let imageInput = $state<HTMLInputElement>();
  let imageError = $state('');

  /**
   * The emoji picker modal. Emoji are inserted as plain Unicode text (no
   * image), so they travel in the UTF-8 body like any character. The caret is
   * saved in `savedRange` while the modal has the focus, like the image picker.
   */
  let emojiOpen = $state(false);

  /**
   * Drag-and-drop of image files onto the editor (onDragOver / onDrop).
   * `dragOver` highlights the editor while a drag hovers it.
   */
  let dragOver = $state(false);

  /**
   * Font / size pickers (a "" value = clear, i.e. back to the document
   * default). Each font's name in every language (as word processors name the
   * generic families).
   */
  const FONT_FAMILIES = [
    {
      key: '',
      en: 'Default font',
      fr: 'Police par défaut',
      de: 'Standardschrift',
      es: 'Fuente predeterminada',
      ja: '既定のフォント',
      stack: null,
    },
    {
      key: 'sans',
      en: 'Sans-serif',
      fr: 'Sans empattement',
      de: 'Serifenlos',
      es: 'Sin serifa',
      ja: 'ゴシック体',
      stack: 'Arial, Helvetica, sans-serif',
    },
    {
      key: 'serif',
      en: 'Serif',
      fr: 'Avec empattement',
      de: 'Mit Serifen',
      es: 'Con serifa',
      ja: '明朝体',
      stack: "Georgia, 'Times New Roman', serif",
    },
    {
      key: 'mono',
      en: 'Monospace',
      fr: 'Chasse fixe',
      de: 'Feste Breite',
      es: 'Monoespaciada',
      ja: '等幅',
      stack: "'Courier New', monospace",
    },
  ];
  const FONT_SIZES = ['', '10px', '13px', '16px', '18px', '24px', '32px'];
  let fontFamily = $state('');
  let fontSize = $state('');

  /**
   * Squire's mandated HTML -> safe DOM step. DOMPurify drops scripts / event
   * handlers / unknown protocols but keeps the formatting tags and inline
   * styles an email body relies on.
   * Allowed remote images are pointed at the image proxy here, so it covers
   * every way in, and the newlines a `white-space: pre*` style shows become
   * <br>s (composeText.ts), or Squire would join those lines.
   */
  function sanitizeToDOMFragment(dirty: string): DocumentFragment {
    const fragment = DOMPurify.sanitize(dirty, { RETURN_DOM_FRAGMENT: true });
    keepPreservedNewlines(fragment);
    if (allowRemote) proxifyRemoteImages(fragment);
    return fragment;
  }

  /**
   * The editor's HTML with every image-proxy URL turned back to the original
   * remote URL (see the header). Parsed in an inert <template> (nothing loads),
   * and only when there is a proxied image at all: an inline image makes the
   * HTML multi-MB.
   */
  function editorHtml(e: Squire): string {
    const out = e.getHTML();
    if (!out.includes('/api/imgproxy?u=')) return out;
    const template = document.createElement('template');
    template.innerHTML = out;
    restoreRemoteImages(template.content);
    return template.innerHTML;
  }

  /**
   * Code styling is applied as INLINE styles on the <code>/<pre> Squire creates
   * (via tagAttributes), NOT editor CSS - so it travels with getHTML() and the
   * recipient sees the same thing. Uses literal colours (the recipient has none
   * of our CSS vars). Squire makes inline <code> for a mid-line selection and a
   * <pre> block when whole lines are selected, so both are styled.
   */
  const CODE_STYLE =
    'font-family: Consolas, Monaco, "Courier New", monospace; font-size: 0.9em; ' +
    'background-color: #f2f2f4; border: 1px solid #dcdce0; border-radius: 4px; padding: 0.1em 0.35em;';
  const PRE_STYLE =
    'font-family: Consolas, Monaco, "Courier New", monospace; font-size: 0.9em; ' +
    'background-color: #f6f6f7; border: 1px solid #dcdce0; border-radius: 6px; ' +
    'padding: 0.7em 0.9em; white-space: pre-wrap; overflow-x: auto;';
  /**
   * Links get an inline style too, for the same reason: a muted (not flashy)
   * blue + underline that travels with getHTML() so the recipient sees it, not
   * the browser default. Literal colour (the recipient has none of our vars).
   */
  const LINK_STYLE = 'color: #2557a7; text-decoration: underline;';

  /**
   * True while an image is selected: Squire then shows a resize-handle overlay
   * (`.squire-image-resize-container`) inside the root. getHTML() removes and
   * re-appends that overlay every call - harmless normally, but during a resize
   * drag it tears out the handle under the pointer, so the drag jumps/aborts.
   * We must NOT call getHTML() while it is present.
   */
  function resizeActive(): boolean {
    return !!root?.querySelector('.squire-image-resize-container');
  }

  /**
   * Set when a sync was skipped because the resize overlay was up; flushed once
   * the image is deselected (see refreshState).
   */
  let pendingSync = false;

  /**
   * Immediate mirror-out, used after discrete commands and on load. Deferred
   * while the resize overlay is up - see resizeActive.
   */
  function syncHtml() {
    if (!editor) return;
    if (resizeActive()) {
      pendingSync = true;
      return;
    }
    html = editorHtml(editor);
    onhtml(html);
    pendingSync = false;
  }

  /**
   * Debounced mirror-out for typing. getHTML() serializes the whole document,
   * and an inline image makes that a multi-MB string - re-running it on every
   * keystroke would lag. The parent only reads `html` at send time, so
   * mirroring shortly after the user stops typing is enough.
   */
  let syncTimer: ReturnType<typeof setTimeout> | undefined;

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncHtml, 300);
  }

  /**
   * Read the editor's current HTML synchronously, bypassing the debounced
   * mirror-out. Send calls this so a click within the 300ms debounce window (or
   * while a sync was deferred) still captures the very latest content.
   */
  export function getHtml(): string {
    return editor ? editorHtml(editor) : html;
  }

  /**
   * Replace the editor's content (Continue draft / reply / forward when the
   * compose window is ALREADY open, so `initialHtml` - which only seeds on
   * mount
   * - cannot). Goes through the same DOMPurify sanitizer as any other input.
   *   `remote` = the new
   * content's remote images may load (the `remoteImages` rule).
   */
  export function setHtml(value: string, remote = false): void {
    if (!editor) return;
    allowRemote = remote;
    editor.setHTML(value ?? '');
    editor.focus();
    syncHtml();
  }

  /**
   * Put the caret at the very start of the content and focus (a reply/reply-all
   * landing on an ALREADY-open window - the mount path uses the `autofocus`
   * prop instead). Start, not end, so the user types above the quoted original.
   */
  export function focusStart(): void {
    if (!editor) return;
    editor.focus();
    editor.moveCursorToStart();
  }

  /**
   * == Body zoom - the toolbar's − / % / + cluster and Ctrl/Cmd + wheel over
   * the body. CSS `zoom` on the Squire root (like the reading pane's plain-text
   * body), so text, images and quoted content all scale; the HTML itself is
   * untouched, so nothing of it reaches a draft or a sent message. The root
   * never scrolls: the scroll container is the unzoomed `scrollEl` around it.
   * Same range and step as the reading pane's message zoom. ==//
   */
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.1;
  const ZOOM_KEY = 'composeZoom';
  let zoom = $state(1);
  /**
   * Set once the stored zoom is loaded or the user zoomed first (the load then
   * must not undo it).
   */
  let zoomSettled = false;
  let zoomSaveTimer: ReturnType<typeof setTimeout> | undefined;
  followAppearancePrefs();

  function clampZoom(v: number): number {
    // Round to one decimal so repeated steps don't drift (1.2000000000000002).
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(v * 10) / 10));
  }

  function setZoom(v: number) {
    zoomSettled = true;
    const z = clampZoom(v);
    if (z === zoom) return;
    zoom = z;
    // Debounced: a wheel spin changes it on every notch.
    clearTimeout(zoomSaveTimer);
    zoomSaveTimer = setTimeout(() => {
      void invoke('settings_set', { key: ZOOM_KEY, value: String(z) });
    }, 400);
  }
  const zoomIn = () => setZoom(zoom + ZOOM_STEP);
  const zoomOut = () => setZoom(zoom - ZOOM_STEP);
  const zoomReset = () => setZoom(1);

  async function loadZoom() {
    const stored = Number(await invoke<string | null>('settings_get', { key: ZOOM_KEY }));
    if (zoomSettled || !Number.isFinite(stored) || stored <= 0) return;
    zoomSettled = true;
    zoom = clampZoom(stored);
  }

  /**
   * Ctrl/Cmd + wheel over the body zooms it (not the whole window). Attached by
   * hand: it must be non-passive to cancel Chromium's own page zoom, and
   * `stopPropagation` keeps it from reaching +layout's window-level handler,
   * which would zoom the window.
   */
  function onBodyWheel(e: WheelEvent) {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.deltaY < 0) zoomIn();
    else if (e.deltaY > 0) zoomOut();
  }

  /**
   * Squire's image-resize overlay (squire-rte 2.4.10, private `_imageResizer`)
   * assumes an unzoomed root: it places its handles from getBoundingClientRect,
   * which inside a CSS-zoomed root are ZOOMED pixels, and its drag turns
   * pointer pixels straight into the image's CSS width. Both are divided by the
   * zoom here, so the handles sit on the image and follow the pointer at any
   * zoom.
   * If a Squire upgrade renames these, nothing breaks - the handles are only
   * misplaced off 100%.
   */
  type ImageResizer = {
    _root: HTMLElement;
    _currentImage: HTMLImageElement | null;
    _resizeContainer: HTMLElement | null;
    _startX: number;
    _startY: number;
    _positionResizeContainer?: () => void;
    _onPointerMove?: (e: PointerEvent) => void;
  };

  function adaptImageResizerToZoom(e: Squire) {
    const r = (e as unknown as { _imageResizer?: ImageResizer })._imageResizer;
    const move = r?._onPointerMove;
    if (!r || typeof r._positionResizeContainer !== 'function' || typeof move !== 'function') {
      return;
    }
    r._positionResizeContainer = () => {
      const box = r._resizeContainer;
      const img = r._currentImage;
      if (!box || !img) return;
      const rootRect = r._root.getBoundingClientRect();
      const imgRect = img.getBoundingClientRect();
      box.style.top = `${(imgRect.top - rootRect.top) / zoom + r._root.scrollTop}px`;
      box.style.left = `${(imgRect.left - rootRect.left) / zoom + r._root.scrollLeft}px`;
      box.style.width = `${imgRect.width / zoom}px`;
      box.style.height = `${imgRect.height / zoom}px`;
    };
    r._onPointerMove = (ev: PointerEvent) => {
      // The pointer's travel since the drag started, scaled into the root's CSS
      // pixels.
      move.call(r, {
        preventDefault: () => ev.preventDefault(),
        clientX: r._startX + (ev.clientX - r._startX) / zoom,
        clientY: r._startY + (ev.clientY - r._startY) / zoom,
      } as PointerEvent);
    };
  }

  function refreshState() {
    if (!editor) return;
    for (const tag of MARK_TAGS) active[tag] = editor.hasFormat(tag);
    // The image was just deselected (overlay gone) and a sync was waiting -
    // capture the final resized state now.
    if (pendingSync && !resizeActive()) syncHtml();
  }

  onMount(() => {
    allowRemote = remoteImages;
    editor = new Squire(root, {
      blockTag: 'DIV',
      sanitizeToDOMFragment,
      // A copy's plain text keeps every line break shown (composeText.ts).
      toPlainText: (html: string) => htmlToPlainText(html),
      tagAttributes: {
        code: { style: CODE_STYLE },
        pre: { style: PRE_STYLE },
        a: { style: LINK_STYLE },
      },
    });
    // Shift+Enter: a line break inside the line's block (Enter starts a new
    // block; both look the same, the body has no space between blocks).
    // At the end of a line Squire's lone <br> shows nothing: showNewLine
    // makes the new line show (composeText.ts).
    editor.setKeyHandler('Shift-Enter', (self, event, range) => {
      event.preventDefault();
      self.splitBlock(true, range);
      showNewLine(self);
    });
    adaptImageResizerToZoom(editor);
    void loadZoom();
    scrollEl.addEventListener('wheel', onBodyWheel, { passive: false });
    if (initialHtml) editor.setHTML(initialHtml);
    syncHtml();
    // Reply/reply-all open with the caret already in the editor (at the top,
    // above the quote); the To field's autofocus is suppressed to match.
    if (autofocus) {
      editor.focus();
      editor.moveCursorToStart();
    }

    // Keep the formatting toolbar out of the Tab sequence, so Tab flows from
    // the Subject field straight into the editing surface (the contenteditable
    // root, which is tabbable by default) rather than through ~30 toolbar
    // controls.
    // They stay fully usable by mouse and by their keyboard shortcuts (Ctrl-B,
    // …).
    toolbarEl
      ?.querySelectorAll('button, select, input')
      .forEach((el) => el.setAttribute('tabindex', '-1'));
    editor.addEventListener('input', () => {
      scheduleSync();
      refreshState();
    });
    editor.addEventListener('pathChange', refreshState);
    editor.addEventListener('select', refreshState);
    editor.addEventListener('cursor', refreshState);

    return () => {
      clearTimeout(syncTimer);
      scrollEl.removeEventListener('wheel', onBodyWheel);
      editor?.destroy();
      editor = null;
    };
  });

  /**
   * Run an editor command, then keep focus + toolbar + mirrored html in step.
   */
  function run(fn: (e: Squire) => void) {
    if (!editor) return;
    fn(editor);
    editor.focus();
    refreshState();
    syncHtml();
  }

  function toggleMark(tag: MarkTag) {
    if (!editor) return;
    const on = editor.hasFormat(tag);
    switch (tag) {
      case 'B':
        on ? editor.removeBold() : editor.bold();
        break;
      case 'I':
        on ? editor.removeItalic() : editor.italic();
        break;
      case 'U':
        on ? editor.removeUnderline() : editor.underline();
        break;
      case 'S':
        on ? editor.removeStrikethrough() : editor.strikethrough();
        break;
      case 'SUB':
        on ? editor.removeSubscript() : editor.subscript();
        break;
      case 'SUP':
        on ? editor.removeSuperscript() : editor.superscript();
        break;
      case 'CODE':
        editor.toggleCode();
        break;
    }
    editor.focus();
    refreshState();
    syncHtml();
  }

  function startLinkPrompt() {
    if (!editor) return;
    // Remember where the cursor is - moving focus to the URL input drops it.
    savedRange = editor.getSelection();
    prompting = 'link';
    urlValue = '';
    queueMicrotask(() => urlInput?.focus());
  }

  function confirmPrompt() {
    if (!editor || !prompting) return;
    const url = urlValue.trim();
    if (url) {
      if (savedRange) editor.setSelection(savedRange);
      editor.focus();
      editor.makeLink(url);
      syncHtml();
    }
    closePrompt();
  }

  /**
   * Open the native OS file picker for an inline image. Save the caret first -
   * focus moving to the dialog drops the selection, and the image must land at
   * the cursor, not at the end.
   */
  function pickImage() {
    if (!editor) return;
    savedRange = editor.getSelection();
    imageError = '';
    imageInput?.click();
  }

  async function onImagePicked(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // let the same file be picked again next time
    if (!file || !editor) return;
    // Re-check the allowlist even though `accept` filters the dialog: the user
    // can switch it to "all files". SVG is deliberately excluded (a data: SVG
    // can carry script); HEIC/TIFF would not render in Chromium anyway.
    if (!IMAGE_TYPES.includes(file.type)) {
      imageError = context.t(
        "That image type isn't supported. Use PNG, JPEG, GIF or WebP.",
        "Ce type d'image n'est pas pris en charge. Utilisez PNG, JPEG, GIF ou WebP.",
        'Dieser Bildtyp wird nicht unterstützt. Verwende PNG, JPEG, GIF oder WebP.',
        'Ese tipo de imagen no es compatible. Usa PNG, JPEG, GIF o WebP.',
        'その画像の種類には対応していません。PNG、JPEG、GIF、WebPを使ってください。',
      );
      return;
    }
    let dataUrl: string;
    try {
      dataUrl = await readAsDataUrl(file);
    } catch {
      imageError = context.t(
        'Could not read that image file.',
        'Impossible de lire ce fichier image.',
        'Diese Bilddatei konnte nicht gelesen werden.',
        'No se pudo leer ese archivo de imagen.',
        'その画像ファイルを読み取れませんでした。',
      );
      return;
    }
    if (!editor) return;
    if (savedRange) editor.setSelection(savedRange);
    editor.focus();
    // The ORIGINAL bytes, untouched: no canvas re-encode, so quality/size are
    // preserved and an animated GIF keeps animating.
    editor.insertImage(dataUrl, {});
    savedRange = null;
    syncHtml();
  }

  function openEmoji() {
    if (!editor) return;
    savedRange = editor.getSelection();
    emojiOpen = true;
  }

  function insertEmoji(emoji: string) {
    emojiOpen = false;
    if (!editor) return;
    if (savedRange) editor.setSelection(savedRange);
    editor.focus();
    editor.insertPlainText(emoji, false);
    savedRange = null;
    syncHtml();
  }

  function closeEmoji() {
    emojiOpen = false;
    if (savedRange) editor?.setSelection(savedRange);
    savedRange = null;
    editor?.focus();
  }

  function readAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      // readAsDataURL always yields a `data:` string, so the result is a
      // string.
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error(reader.error?.message ?? 'Failed to read file'));
      reader.readAsDataURL(file);
    });
  }

  // --- Drag-and-drop of image files onto the editor ---
  /**
   * Plain HTML5 drag events (Electron hands the page real File objects). A drop
   * over the editor inserts each PNG / JPEG / GIF / WebP at the caret under the
   * pointer; anything else is skipped with a note. Same "original bytes, no
   * re-encode" rule as the picker.
   */
  function hasFiles(e: DragEvent): boolean {
    return !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  }

  function onDragOver(e: DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dragOver = true;
  }

  function onDragLeave(e: DragEvent) {
    // Leaving for a child of the editor is not leaving the editor.
    if (e.relatedTarget instanceof Node && root?.contains(e.relatedTarget)) return;
    dragOver = false;
  }

  function onDrop(e: DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragOver = false;
    void handleDrop([...(e.dataTransfer?.files ?? [])], { x: e.clientX, y: e.clientY });
  }

  /**
   * The caret under a point, but only if it lands inside the editor (so a drop
   * is never placed into unrelated chrome). Null -> insert at the current
   * selection.
   */
  function caretRangeAt(css: { x: number; y: number }): Range | null {
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
    };
    let range: Range | null = null;
    if (doc.caretRangeFromPoint) {
      range = doc.caretRangeFromPoint(css.x, css.y);
    } else if (doc.caretPositionFromPoint) {
      const pos = doc.caretPositionFromPoint(css.x, css.y);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
      }
    }
    return range && root?.contains(range.startContainer) ? range : null;
  }

  /**
   * Insert each dropped image file at the caret under the drop point.
   */
  async function handleDrop(files: File[], css: { x: number; y: number } | null) {
    if (!editor) return;
    editor.focus();
    const range = css ? caretRangeAt(css) : null;
    if (range) editor.setSelection(range);
    imageError = '';
    let rejected = false;
    for (const file of files) {
      if (!IMAGE_TYPES.includes(file.type)) {
        rejected = true;
        continue;
      }
      let dataUrl: string;
      try {
        dataUrl = await readAsDataUrl(file);
      } catch {
        rejected = true;
        continue;
      }
      if (editor) editor.insertImage(dataUrl, {});
    }
    if (rejected) {
      imageError = context.t(
        'Some dropped files were skipped - only PNG, JPEG, GIF and WebP images can be added.',
        'Certains fichiers déposés ont été ignorés - seules les images PNG, JPEG, GIF et WebP peuvent être ajoutées.',
        'Einige abgelegte Dateien wurden übersprungen - nur PNG-, JPEG-, GIF- und WebP-Bilder können hinzugefügt werden.',
        'Se omitieron algunos archivos soltados - solo se pueden añadir imágenes PNG, JPEG, GIF y WebP.',
        'ドロップしたファイルの一部はスキップされました：追加できるのはPNG、JPEG、GIF、WebPの画像だけです。',
      );
    }
    syncHtml();
  }

  function closePrompt() {
    prompting = null;
    urlValue = '';
    savedRange = null;
    editor?.focus();
  }

  function onUrlKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      confirmPrompt();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePrompt();
    }
  }

  function applyFontFamily() {
    const stack = FONT_FAMILIES.find((f) => f.key === fontFamily)?.stack ?? null;
    run((e) => e.setFontFace(stack));
  }

  function applyFontSize() {
    run((e) => e.setFontSize(fontSize || null));
  }
</script>

<div
  class="editor"
  class:drag-over={dragOver}
  role="group"
  ondragover={onDragOver}
  ondragleave={onDragLeave}
  ondrop={onDrop}
>
  <div
    class="toolbar"
    bind:this={toolbarEl}
    role="toolbar"
    aria-label={context.t(
      'New message',
      'Nouveau message',
      'Neue Nachricht',
      'Nuevo mensaje',
      '新規メッセージ',
    )}
  >
    <!-- Marks -->
    <button
      type="button"
      class="tb-btn"
      class:active={active.B}
      aria-pressed={active.B}
      use:tip={context.t('Bold', 'Gras', 'Fett', 'Negrita', '太字')}
      onclick={() => toggleMark('B')}><span class="glyph bold">B</span></button
    >
    <button
      type="button"
      class="tb-btn"
      class:active={active.I}
      aria-pressed={active.I}
      use:tip={context.t('Italic', 'Italique', 'Kursiv', 'Cursiva', '斜体')}
      onclick={() => toggleMark('I')}><span class="glyph italic">I</span></button
    >
    <button
      type="button"
      class="tb-btn"
      class:active={active.U}
      aria-pressed={active.U}
      use:tip={context.t('Underline', 'Souligné', 'Unterstrichen', 'Subrayado', '下線')}
      onclick={() => toggleMark('U')}><span class="glyph underline">U</span></button
    >
    <button
      type="button"
      class="tb-btn"
      class:active={active.S}
      aria-pressed={active.S}
      use:tip={context.t('Strikethrough', 'Barré', 'Durchgestrichen', 'Tachado', '取り消し線')}
      onclick={() => toggleMark('S')}><span class="glyph strike">S</span></button
    >
    <button
      type="button"
      class="tb-btn"
      class:active={active.SUB}
      aria-pressed={active.SUB}
      use:tip={context.t('Subscript', 'Indice', 'Tiefgestellt', 'Subíndice', '下付き')}
      onclick={() => toggleMark('SUB')}><span class="glyph">x<sub>2</sub></span></button
    >
    <button
      type="button"
      class="tb-btn"
      class:active={active.SUP}
      aria-pressed={active.SUP}
      use:tip={context.t('Superscript', 'Exposant', 'Hochgestellt', 'Superíndice', '上付き')}
      onclick={() => toggleMark('SUP')}><span class="glyph">x<sup>2</sup></span></button
    >
    <button
      type="button"
      class="tb-btn"
      class:active={active.CODE}
      aria-pressed={active.CODE}
      use:tip={context.t('Code', 'Code', 'Code', 'Código', 'コード')}
      onclick={() => toggleMark('CODE')}><span class="glyph mono">&lt;/&gt;</span></button
    >

    <span class="tb-sep" aria-hidden="true"></span>

    <!-- Links / image -->
    <button
      type="button"
      class="tb-btn"
      class:active={prompting === 'link'}
      use:tip={context.t(
        'Insert link',
        'Insérer un lien',
        'Link einfügen',
        'Insertar enlace',
        'リンクを挿入',
      )}
      aria-label={context.t(
        'Insert link',
        'Insérer un lien',
        'Link einfügen',
        'Insertar enlace',
        'リンクを挿入',
      )}
      onclick={startLinkPrompt}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1" />
        <path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Remove link',
        'Retirer le lien',
        'Link entfernen',
        'Quitar enlace',
        'リンクを削除',
      )}
      aria-label={context.t(
        'Remove link',
        'Retirer le lien',
        'Link entfernen',
        'Quitar enlace',
        'リンクを削除',
      )}
      onclick={() => run((e) => e.removeLink())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M10 13a5 5 0 0 0 6.5.4l2-2a5 5 0 0 0-7-7l-1 1" />
        <path d="M14 11a5 5 0 0 0-6.5-.4l-2 2a5 5 0 0 0 7 7l1-1" />
        <line x1="3" y1="3" x2="21" y2="21" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Insert image',
        'Insérer une image',
        'Bild einfügen',
        'Insertar imagen',
        '画像を挿入',
      )}
      aria-label={context.t(
        'Insert image',
        'Insérer une image',
        'Bild einfügen',
        'Insertar imagen',
        '画像を挿入',
      )}
      onclick={pickImage}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <circle cx="8.5" cy="9.5" r="1.8" />
        <path d="M21 16l-5-5-6 6-3-3-4 4" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Insert emoji',
        'Insérer un émoji',
        'Emoji einfügen',
        'Insertar emoji',
        '絵文字を挿入',
      )}
      aria-label={context.t(
        'Insert emoji',
        'Insérer un émoji',
        'Emoji einfügen',
        'Insertar emoji',
        '絵文字を挿入',
      )}
      onclick={openEmoji}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M8 14.5a5 5 0 0 0 8 0" />
        <line x1="9" y1="9.5" x2="9" y2="10" /><line x1="15" y1="9.5" x2="15" y2="10" />
      </svg>
    </button>
    <span class="tb-sep" aria-hidden="true"></span>

    <!-- Lists + indent -->
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Bulleted list',
        'Liste à puces',
        'Aufzählung',
        'Lista con viñetas',
        '箇条書き',
      )}
      aria-label={context.t(
        'Bulleted list',
        'Liste à puces',
        'Aufzählung',
        'Lista con viñetas',
        '箇条書き',
      )}
      onclick={() => run((e) => e.makeUnorderedList())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <line x1="9" y1="6" x2="20" y2="6" /><line x1="9" y1="12" x2="20" y2="12" />
        <line x1="9" y1="18" x2="20" y2="18" />
        <circle cx="4.5" cy="6" r="1.2" fill="currentColor" stroke="none" />
        <circle cx="4.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
        <circle cx="4.5" cy="18" r="1.2" fill="currentColor" stroke="none" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Numbered list',
        'Liste numérotée',
        'Nummerierte Liste',
        'Lista numerada',
        '番号付きリスト',
      )}
      aria-label={context.t(
        'Numbered list',
        'Liste numérotée',
        'Nummerierte Liste',
        'Lista numerada',
        '番号付きリスト',
      )}
      onclick={() => run((e) => e.makeOrderedList())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <line x1="10" y1="6" x2="20" y2="6" /><line x1="10" y1="12" x2="20" y2="12" />
        <line x1="10" y1="18" x2="20" y2="18" />
        <text x="3" y="8" font-size="7" fill="currentColor" stroke="none">1</text>
        <text x="3" y="14" font-size="7" fill="currentColor" stroke="none">2</text>
        <text x="3" y="20" font-size="7" fill="currentColor" stroke="none">3</text>
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Remove list',
        'Retirer la liste',
        'Liste entfernen',
        'Quitar lista',
        'リストを解除',
      )}
      aria-label={context.t(
        'Remove list',
        'Retirer la liste',
        'Liste entfernen',
        'Quitar lista',
        'リストを解除',
      )}
      onclick={() => run((e) => e.removeList())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <line x1="4" y1="6" x2="20" y2="6" /><line x1="4" y1="12" x2="20" y2="12" />
        <line x1="4" y1="18" x2="20" y2="18" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Decrease indent',
        'Diminuer le retrait',
        'Einzug verkleinern',
        'Reducir sangría',
        'インデントを減らす',
      )}
      aria-label={context.t(
        'Decrease indent',
        'Diminuer le retrait',
        'Einzug verkleinern',
        'Reducir sangría',
        'インデントを減らす',
      )}
      onclick={() => run((e) => e.decreaseListLevel())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <line x1="8" y1="6" x2="20" y2="6" /><line x1="8" y1="12" x2="20" y2="12" />
        <line x1="8" y1="18" x2="20" y2="18" /><polyline points="7 9 4 12 7 15" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Increase indent',
        'Augmenter le retrait',
        'Einzug vergrößern',
        'Aumentar sangría',
        'インデントを増やす',
      )}
      aria-label={context.t(
        'Increase indent',
        'Augmenter le retrait',
        'Einzug vergrößern',
        'Aumentar sangría',
        'インデントを増やす',
      )}
      onclick={() => run((e) => e.increaseListLevel())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <line x1="8" y1="6" x2="20" y2="6" /><line x1="8" y1="12" x2="20" y2="12" />
        <line x1="8" y1="18" x2="20" y2="18" /><polyline points="4 9 7 12 4 15" />
      </svg>
    </button>

    <span class="tb-sep" aria-hidden="true"></span>

    <!-- Quote -->
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Increase quote level',
        'Augmenter le niveau de citation',
        'Zitatebene erhöhen',
        'Aumentar nivel de cita',
        '引用レベルを上げる',
      )}
      aria-label={context.t(
        'Increase quote level',
        'Augmenter le niveau de citation',
        'Zitatebene erhöhen',
        'Aumentar nivel de cita',
        '引用レベルを上げる',
      )}
      onclick={() => run((e) => e.increaseQuoteLevel())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M6 7H3v4h3l-1 4M14 7h-3v4h3l-1 4" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Decrease quote level',
        'Diminuer le niveau de citation',
        'Zitatebene verringern',
        'Reducir nivel de cita',
        '引用レベルを下げる',
      )}
      aria-label={context.t(
        'Decrease quote level',
        'Diminuer le niveau de citation',
        'Zitatebene verringern',
        'Reducir nivel de cita',
        '引用レベルを下げる',
      )}
      onclick={() => run((e) => e.decreaseQuoteLevel())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M6 7H3v4h3l-1 4M14 7h-3v4h3l-1 4" />
        <line x1="19" y1="6" x2="19" y2="18" />
      </svg>
    </button>

    <span class="tb-sep" aria-hidden="true"></span>

    <!-- Alignment -->
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Align left',
        'Aligner à gauche',
        'Linksbündig',
        'Alinear a la izquierda',
        '左揃え',
      )}
      aria-label={context.t(
        'Align left',
        'Aligner à gauche',
        'Linksbündig',
        'Alinear a la izquierda',
        '左揃え',
      )}
      onclick={() => run((e) => e.setTextAlignment('left'))}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <line x1="4" y1="6" x2="20" y2="6" /><line x1="4" y1="12" x2="14" y2="12" />
        <line x1="4" y1="18" x2="18" y2="18" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t('Align center', 'Centrer', 'Zentriert', 'Centrar', '中央揃え')}
      aria-label={context.t('Align center', 'Centrer', 'Zentriert', 'Centrar', '中央揃え')}
      onclick={() => run((e) => e.setTextAlignment('center'))}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <line x1="4" y1="6" x2="20" y2="6" /><line x1="7" y1="12" x2="17" y2="12" />
        <line x1="5" y1="18" x2="19" y2="18" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Align right',
        'Aligner à droite',
        'Rechtsbündig',
        'Alinear a la derecha',
        '右揃え',
      )}
      aria-label={context.t(
        'Align right',
        'Aligner à droite',
        'Rechtsbündig',
        'Alinear a la derecha',
        '右揃え',
      )}
      onclick={() => run((e) => e.setTextAlignment('right'))}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <line x1="4" y1="6" x2="20" y2="6" /><line x1="10" y1="12" x2="20" y2="12" />
        <line x1="6" y1="18" x2="20" y2="18" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t('Justify', 'Justifier', 'Blocksatz', 'Justificar', '両端揃え')}
      aria-label={context.t('Justify', 'Justifier', 'Blocksatz', 'Justificar', '両端揃え')}
      onclick={() => run((e) => e.setTextAlignment('justify'))}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <line x1="4" y1="6" x2="20" y2="6" /><line x1="4" y1="12" x2="20" y2="12" />
        <line x1="4" y1="18" x2="20" y2="18" />
      </svg>
    </button>

    <span class="tb-sep" aria-hidden="true"></span>

    <!-- Font family / size / colours -->
    <select
      class="tb-select"
      bind:value={fontFamily}
      onchange={applyFontFamily}
      aria-label={context.t('Font', 'Police', 'Schriftart', 'Fuente', 'フォント')}
    >
      {#each FONT_FAMILIES as f (f.key)}
        <option value={f.key}>{context.t(f.en, f.fr, f.de, f.es, f.ja)}</option>
      {/each}
    </select>
    <select
      class="tb-select size"
      bind:value={fontSize}
      onchange={applyFontSize}
      aria-label={context.t('Size', 'Taille', 'Größe', 'Tamaño', 'サイズ')}
    >
      {#each FONT_SIZES as s (s)}
        <option value={s}
          >{s === ''
            ? context.t(
                'Default size',
                'Taille par défaut',
                'Standardgröße',
                'Tamaño predeterminado',
                '既定のサイズ',
              )
            : s}</option
        >
      {/each}
    </select>
    <label
      class="tb-color"
      use:tip={context.t(
        'Text color',
        'Couleur du texte',
        'Textfarbe',
        'Color del texto',
        '文字の色',
      )}
    >
      <span class="swatch text" aria-hidden="true">A</span>
      <input type="color" oninput={(e) => run((ed) => ed.setTextColor(e.currentTarget.value))} />
    </label>
    <label
      class="tb-color"
      use:tip={context.t(
        'Highlight color',
        'Couleur de surlignage',
        'Hervorhebungsfarbe',
        'Color de resaltado',
        '蛍光ペンの色',
      )}
    >
      <span class="swatch hl" aria-hidden="true">A</span>
      <input
        type="color"
        oninput={(e) => run((ed) => ed.setHighlightColor(e.currentTarget.value))}
      />
    </label>

    <span class="tb-sep" aria-hidden="true"></span>

    <!-- Clear + history -->
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t(
        'Clear formatting',
        'Effacer la mise en forme',
        'Formatierung entfernen',
        'Borrar formato',
        '書式のクリア',
      )}
      aria-label={context.t(
        'Clear formatting',
        'Effacer la mise en forme',
        'Formatierung entfernen',
        'Borrar formato',
        '書式のクリア',
      )}
      onclick={() => run((e) => e.removeAllFormatting())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M6 5h13M9 5l-2 14M13 5l-1 7" /><line x1="15" y1="15" x2="21" y2="21" />
        <line x1="21" y1="15" x2="15" y2="21" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t('Undo', 'Annuler', 'Rückgängig machen', 'Deshacer', '元に戻す')}
      aria-label={context.t('Undo', 'Annuler', 'Rückgängig machen', 'Deshacer', '元に戻す')}
      onclick={() => run((e) => e.undo())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M4 8h11a5 5 0 0 1 0 10H9" /><polyline points="8 4 4 8 8 12" />
      </svg>
    </button>
    <button
      type="button"
      class="tb-btn"
      use:tip={context.t('Redo', 'Rétablir', 'Wiederholen', 'Rehacer', 'やり直す')}
      aria-label={context.t('Redo', 'Rétablir', 'Wiederholen', 'Rehacer', 'やり直す')}
      onclick={() => run((e) => e.redo())}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M20 8H9a5 5 0 0 0 0 10h6" /><polyline points="16 4 20 8 16 12" />
      </svg>
    </button>

    <!-- Body zoom: − / % / +, the percentage resets (see "Body zoom"). Display
         only. Hidden like every zoom cluster when Settings > Appearance turns
         the zoom control off (Ctrl+wheel still zooms). Pushed right with the
         attach button, so it stays apart from the formatting controls. tabindex
         -1 like the rest of the toolbar (it can appear after mount). -->
    {#if appearancePrefs.zoomControl}
      <div class="tb-zoom">
        <button
          type="button"
          class="zoom"
          tabindex="-1"
          disabled={zoom <= ZOOM_MIN}
          use:tip={context.t('Zoom out', 'Zoom arrière', 'Verkleinern', 'Alejar', '縮小')}
          aria-label={context.t('Zoom out', 'Zoom arrière', 'Verkleinern', 'Alejar', '縮小')}
          onclick={zoomOut}>−</button
        >
        <button
          type="button"
          class="zoom pct"
          tabindex="-1"
          use:tip={context.t(
            'Reset the zoom',
            'Réinitialiser le zoom',
            'Zoom zurücksetzen',
            'Restablecer el zoom',
            'ズームをリセット',
          )}
          onclick={zoomReset}>{Math.round(zoom * 100)}%</button
        >
        <button
          type="button"
          class="zoom"
          tabindex="-1"
          disabled={zoom >= ZOOM_MAX}
          use:tip={context.t('Zoom in', 'Zoom avant', 'Vergrößern', 'Acercar', '拡大')}
          aria-label={context.t('Zoom in', 'Zoom avant', 'Vergrößern', 'Acercar', '拡大')}
          onclick={zoomIn}>+</button
        >
      </div>
    {/if}

    <!-- Attach a file: not a body edit - it triggers the compose page's file
         picker, which adds the file to the message's attachment list. Pushed to
         the far right of the toolbar and labelled, so it stands apart from the
         formatting controls. -->
    <button type="button" class="tb-attach" onclick={() => onAttach?.()}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path
          d="M21 11l-8.5 8.5a5 5 0 0 1-7-7L14 4a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"
        />
      </svg>
      <span
        >{context.t(
          'Attach a file',
          'Joindre un fichier',
          'Datei anhängen',
          'Adjuntar un archivo',
          'ファイルを添付',
        )}</span
      >
    </button>
  </div>

  <!-- Hidden native picker for inline images (opened by the image toolbar
       button). `accept` filters the dialog; onImagePicked re-checks the type.
  -->
  <input
    bind:this={imageInput}
    class="image-input"
    type="file"
    accept="image/png,image/jpeg,image/gif,image/webp"
    onchange={onImagePicked}
  />

  {#if imageError}
    <div class="image-error" role="alert">
      <span>{imageError}</span>
      <button
        type="button"
        onclick={() => (imageError = '')}
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
      >
    </div>
  {/if}

  {#if prompting}
    <div class="url-bar">
      <input
        bind:this={urlInput}
        bind:value={urlValue}
        type="text"
        placeholder={context.t(
          'https://example.com',
          'https://example.com',
          'https://example.com',
          'https://example.com',
          'https://example.com',
        )}
        onkeydown={onUrlKeydown}
      />
      <button type="button" class="url-confirm" onclick={confirmPrompt}
        >{context.t('Insert', 'Insérer', 'Einfügen', 'Insertar', '挿入')}</button
      >
      <button type="button" class="url-cancel" onclick={closePrompt}
        >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button
      >
    </div>
  {/if}

  <div bind:this={scrollEl} class="surface-scroll">
    <div bind:this={root} class="surface" style="--z: {zoom}"></div>
  </div>
</div>

{#if emojiOpen}
  <EmojiModal onpick={insertEmoji} onclose={closeEmoji} />
{/if}

<style lang="scss">
  .editor {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--color-border-strong);
    border-radius: 6px;
    overflow: hidden;
    background: var(--color-bg);
  }

  // While an image file is dragged over the editable area (native drag-drop).
  .editor.drag-over {
    border-color: var(--color-accent);
    box-shadow: inset 0 0 0 2px var(--color-accent);
  }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    padding: 4px 6px;
    background: var(--color-surface);
    border-bottom: 1px solid var(--color-border);
  }

  .tb-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid transparent;
    border-radius: 5px;
    cursor: pointer;

    svg {
      width: 17px;
      height: 17px;
    }

    .glyph {
      font-size: 0.95rem;
      line-height: 1;
    }
    .glyph.bold {
      font-weight: 700;
    }
    .glyph.italic {
      font-style: italic;
      font-family: Georgia, 'Times New Roman', serif;
    }
    .glyph.underline {
      text-decoration: underline;
    }
    .glyph.strike {
      text-decoration: line-through;
    }
    .glyph.mono {
      font-family: 'Courier New', monospace;
      font-size: 0.72rem;
    }

    &:hover {
      color: var(--color-text);
      background: var(--color-hover);
    }

    &.active {
      color: var(--color-text);
      background: var(--color-surface-alt);
      border-color: var(--color-border-strong);
    }
  }

  // The attach button: labelled and outlined in the Send button's blue
  // (outline, not a fill, so it does not compete with Send), pushed to the far
  // right of the toolbar (margin-left: auto) so it is easy to spot.
  .tb-attach {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    margin-left: auto;
    padding: 0 0.7rem 0 0.55rem;
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--color-attach);
    background: var(--color-bg);
    border: 1px solid var(--color-attach);
    border-radius: 5px;
    cursor: pointer;

    svg {
      width: 16px;
      height: 16px;
    }

    &:hover {
      color: var(--color-action-text);
      background: var(--color-action);
    }
  }

  // The body-zoom cluster (− / % / +): the reading pane's zoom buttons, at the
  // toolbar's height.
  // It takes over the attach button's `margin-left: auto`, so the two sit
  // together on the right.
  .tb-zoom {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-left: auto;

    + .tb-attach {
      margin-left: 8px;
    }

    .zoom {
      min-width: 22px;
      height: 24px;
      padding: 0 4px;
      font-size: 0.78rem;
      font-weight: 500;
      text-align: center;
      background: var(--color-hover);
      color: var(--color-text);
      border: 1px solid var(--color-border-strong);
      border-radius: 4px;
      cursor: pointer;

      &.pct {
        min-width: 42px;
        font-variant-numeric: tabular-nums;
      }

      &:hover:not(:disabled) {
        background: var(--color-select);
        border-color: var(--color-accent);
        color: var(--color-heading);
      }

      &:disabled {
        opacity: 0.35;
        cursor: default;
      }
    }
  }

  .tb-sep {
    width: 1px;
    height: 18px;
    margin: 0 4px;
    background: var(--color-border);
  }

  .tb-select {
    height: 28px;
    // Room for the longest "default" label (German, Spanish); a long font
    // name is cut.
    max-width: 150px;
    padding: 0 0.3rem;
    font-size: 0.78rem;
    // Match the toolbar fill so the pickers blend into the bar.
    background: var(--color-surface);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 5px;
    cursor: pointer;

    &.size {
      max-width: 140px;
    }
  }

  // A colour picker: a small swatch label with the native colour input overlaid
  // invisibly on top so the whole thing is clickable but wears our styling.
  .tb-color {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border: 1px solid transparent;
    border-radius: 5px;
    cursor: pointer;

    &:hover {
      background: var(--color-hover);
    }

    .swatch {
      font-size: 0.78rem;
      font-weight: 700;
      line-height: 1;
      color: var(--color-text);
    }
    .swatch.text {
      border-bottom: 3px solid #d23b3b;
    }
    .swatch.hl {
      background: #f2e14c;
      color: #333;
      padding: 0 2px;
      border-radius: 2px;
    }

    input[type='color'] {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      opacity: 0;
      cursor: pointer;
      border: none;
      padding: 0;
    }
  }

  // The image picker itself is invisible; the toolbar button drives it.
  .image-input {
    display: none;
  }

  // A rejected image (unsupported type, unreadable file). Dismissable.
  .image-error {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px 5px 10px;
    font-size: 0.78rem;
    color: var(--color-error);
    background: var(--color-surface);
    border-bottom: 1px solid var(--color-border);

    span {
      flex: 1;
      min-width: 0;
    }

    button {
      flex: none;
      width: 20px;
      height: 20px;
      padding: 0;
      font-size: 0.75rem;
      line-height: 1;
      color: var(--color-text-muted);
      background: transparent;
      border: 1px solid transparent;
      border-radius: 4px;
      cursor: pointer;

      &:hover {
        color: var(--color-text);
        background: var(--color-hover);
      }
    }
  }

  .url-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 6px;
    background: var(--color-surface);
    border-bottom: 1px solid var(--color-border);

    input {
      flex: 1;
      min-width: 0;
      padding: 0.2rem 0.4rem;
      font-size: 0.8rem;
      background: var(--color-bg);
      color: var(--color-text);
      border: 1px solid var(--color-border-strong);
      border-radius: 5px;

      &:focus {
        outline: none;
        border-color: var(--color-accent-dark);
      }
    }
  }

  .url-confirm,
  .url-cancel {
    flex: none;
    padding: 0.2rem 0.55rem;
    font-size: 0.78rem;
    border-radius: 5px;
    cursor: pointer;
    border: 1px solid var(--color-border-strong);
  }
  .url-confirm {
    background: var(--color-surface-alt);
    color: var(--color-text);
    &:hover {
      border-color: var(--color-accent);
    }
  }
  .url-cancel {
    background: transparent;
    color: var(--color-text-muted);
    &:hover {
      color: var(--color-text);
      border-color: var(--color-accent);
    }
  }

  // The body's scroll container. Unzoomed, around the zoomed root (see "Body
  // zoom"); a flex column so the root always fills it (a click under the text
  // still lands in the editor).
  .surface-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    background: #ffffff;
  }

  // The editable area itself (Squire owns its contents / the caret).
  .surface {
    --z: 1;
    flex: 1 0 auto;
    // Body zoom (display only - see "Body zoom"). It stays in normal flow, so
    // the scroll container's scrollbar measures it correctly at any scale.
    zoom: var(--z);
    // Positioning context for Squire's image resize-handle container: it
    // appends an absolutely-positioned overlay to this root and sets its
    // top/left as offsets FROM this element. Without `relative` those offsets
    // resolve against the page, dropping the handles in the top-left corner
    // (over From/To).
    position: relative;
    padding: 8px 10px;
    // Comfortable writing/reading size for the body (larger than the compact
    // app chrome). This is the editor display size only; it is not baked into
    // the sent HTML unless the user picks a size from the toolbar.
    font-size: 1rem;
    line-height: 1.5;
    // The body is written on the same light canvas the recipient sees (and a
    // quoted original keeps its own colours), in the dark palette too.
    background: #ffffff;
    color: #1a1a1a;

    :global(:focus) {
      outline: none;
    }

    // Keep quoted-email markup readable and, crucially, contained - the editor
    // shares the app origin/stylesheet, so scope message styling here.
    :global(blockquote) {
      margin: 0 0 0 0.4rem;
      padding-left: 0.7rem;
      border-left: 2px solid #c4c4cc;
      color: #6b6b73;
    }
    :global(img) {
      max-width: 100%;
      height: auto;
    }
    // Links Squire creates carry the inline LINK_STYLE above (baked in so the
    // recipient sees it); this is only the display fallback for links that
    // arrive WITHOUT inline styles (a pasted or quoted reply).
    :global(a) {
      color: #2557a7;
      text-decoration: underline;
    }
    // Code from the toolbar carries its own inline styling (see CODE_STYLE /
    // PRE_STYLE - baked in so the recipient sees it). These rules are only a
    // display fallback for code that arrives WITHOUT inline styles, e.g. a
    // pasted or quoted reply.
    :global(code),
    :global(pre) {
      font-family: 'Courier New', monospace;
      font-size: 0.9em;
      background: var(--color-surface-alt);
      border: 1px solid var(--color-border);
      border-radius: 4px;
    }
    :global(code) {
      padding: 0.1em 0.35em;
    }
    :global(pre) {
      padding: 0.6em 0.8em;
      white-space: pre-wrap;
    }
  }
</style>
