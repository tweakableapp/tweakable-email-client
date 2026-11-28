// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

//==============================================================================
// hoverTip.svelte.ts - when a tooltip (Tooltip.svelte) shows: once the pointer
// has rested TOOLTIP_DELAY_MS on an element, and again after the delay on the
// next one (never at once) - and only when the element's text is cut (an
// ellipsis: isTruncated), so a text read whole gets none. It closes as soon
// as the pointer leaves, and on a press; a click with the pointer resting
// on the element shows it again after the delay.
//
// A component keeps one HoverTip and renders `current` with <Tooltip>. Its
// elements use `on` as an attachment (or call `wait` / `leave` / `close`
// from their own pointer events).
//==============================================================================

import type { Attachment } from 'svelte/attachments';

/**
 * How long the pointer rests on an element before its tooltip shows.
 */
export const TOOLTIP_DELAY_MS = 500;

/**
 * Whether the element's text is cut (by its `text-overflow: ellipsis`): the
 * text is wider than the room it has. The rounded scroll width misses an
 * overflow of a fraction of a pixel, so the text's exact width is measured
 * too.
 */
export function isTruncated(el: HTMLElement) {
  if (el.scrollWidth > el.clientWidth) return true;
  const range = document.createRange();
  range.selectNodeContents(el);
  return range.getBoundingClientRect().width - el.getBoundingClientRect().width > 0.5;
}

/**
 * The tooltip to show: its text, the element it is about, and the one it
 * pops above (or below).
 */
export interface Tip {
  text: string;
  anchor: HTMLElement;
  row: HTMLElement;
}

/**
 * The element the pointer is over: what its tooltip says (read when it
 * shows), the element it pops above, and where the pointer last was on it.
 */
interface Hover {
  anchor: HTMLElement;
  text: () => string;
  row: HTMLElement;
  x: number;
  y: number;
}

/**
 * One component's tooltip: at most one shown at a time.
 */
export class HoverTip {
  /**
   * The tooltip shown, or null.
   */
  current: Tip | null = $state(null);
  #timer: ReturnType<typeof setTimeout> | undefined;
  #hover: Hover | null = null;

  /**
   * The pointer came over `anchor`: its tooltip shows after the delay, if
   * it is still there and its text is cut (measured then: a column may have
   * been resized meanwhile). `text`, or a function giving it when it shows.
   */
  wait(
    e: PointerEvent,
    anchor: HTMLElement,
    text: string | (() => string),
    row: HTMLElement = anchor,
  ) {
    const getText = typeof text === 'string' ? () => text : text;
    this.#hover = { anchor, text: getText, row, x: e.clientX, y: e.clientY };
    clearTimeout(this.#timer);
    // A button pressed: a click or a drag starting, not a pause on the text.
    if (!e.buttons) this.#arm();
  }

  /**
   * The tooltip of the element the pointer is over shows after the delay -
   * if the pointer is still on it then (the list may have been sorted or
   * scrolled under it meanwhile).
   */
  #arm() {
    clearTimeout(this.#timer);
    const hover = this.#hover;
    if (!hover) return;
    this.#timer = setTimeout(() => {
      const { anchor, row, x, y } = hover;
      if (this.#hover !== hover || !anchor.isConnected) return;
      if (!anchor.contains(document.elementFromPoint(x, y))) return;
      const text = hover.text();
      if (text && isTruncated(anchor)) this.current = { text, anchor, row };
    }, TOOLTIP_DELAY_MS);
  }

  /**
   * No tooltip: the one shown closes, the one about to show does not.
   */
  close = () => {
    clearTimeout(this.#timer);
    this.current = null;
  };

  /**
   * The pointer left the element: no tooltip, and none comes back for it.
   */
  leave = () => {
    this.#hover = null;
    this.close();
  };

  /**
   * The content changed (e.g. the list's rows): the tooltip shown closes, and
   * the one of the element the pointer rests on shows again after the delay.
   */
  refresh = () => {
    this.close();
    this.#arm();
  };

  /**
   * An attachment (`{@attach tips.on(() => text)}`): the element gets the
   * tooltip `text()` - read when it shows. `row`, a CSS selector: the element
   * around it the bubble pops above (or below), e.g. its list row, so it
   * does not cover the line it is about. A press (a click, a drag) cancels
   * it; once the button is released with the pointer still on the element
   * (a click on a list row), it shows again after the delay.
   */
  on(text: () => string, row?: string): Attachment<HTMLElement> {
    return (el) => {
      const enter = (e: PointerEvent) =>
        this.wait(e, el, text, (row && el.closest<HTMLElement>(row)) || el);
      // Only the main button: a right click opens a context menu instead.
      const release = (e: PointerEvent) => {
        if (e.button === 0) enter(e);
      };
      el.addEventListener('pointerenter', enter);
      el.addEventListener('pointerleave', this.leave);
      el.addEventListener('pointerdown', this.close);
      el.addEventListener('pointerup', release);
      return () => {
        el.removeEventListener('pointerenter', enter);
        el.removeEventListener('pointerleave', this.leave);
        el.removeEventListener('pointerdown', this.close);
        el.removeEventListener('pointerup', release);
        if (this.#hover?.anchor === el) this.leave();
      };
    };
  }
}
