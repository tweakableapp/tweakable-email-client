// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// A lightweight hover tooltip rendered in the APP document, used in place of
// native `title=` tooltips. A native tooltip is drawn by the browser outside
// the page, in the system's tooltip style, so it never quite matches the UI;
// this one is ordinary web content, so it uses the exact same font/rendering as
// everything else and scales with the page zoom for free.
//
// Usage:  <button use:tip={'Search messages'}> ... </button>
// The value may change reactively (e.g. an expand/collapse label); `update`
// keeps the live tooltip and the accessible name in step.
//
// One shared element is reused for every target (only one tooltip is ever
// visible). It is anchored to the pointer, below-right like a native tooltip,
// and clamped to the viewport.
//==============================================================================

let el: HTMLDivElement | null = null;
let showTimer: number | undefined;
/**
 * the node the pending/visible tip belongs to
 */
let current: HTMLElement | null = null;
/**
 * last pointer position, in zoomed-CSS px (same space as fixed pos)
 */
let px = 0;
let py = 0;

/**
 * ms of hover before it appears, like a native tooltip
 */
const SHOW_DELAY = 450;
/**
 * offset from the pointer
 */
const CURSOR_DX = 12;
const CURSOR_DY = 18;
/**
 * keep this far from the viewport edges
 */
const MARGIN = 4;

function ensureEl(): HTMLDivElement {
  if (el) return el;
  const t = document.createElement('div');
  t.className = 'app-tooltip';
  t.setAttribute('role', 'tooltip');
  t.style.position = 'fixed';
  t.style.top = '0';
  t.style.left = '0';
  t.style.zIndex = '2147483647';
  t.style.visibility = 'hidden';
  t.style.pointerEvents = 'none';
  document.body.appendChild(t);
  // A scroll or the window losing focus should never leave a tip stranded -
  // hide on either (capture so it fires for inner scrollers).
  window.addEventListener('scroll', hide, true);
  window.addEventListener('blur', hide);
  el = t;
  return t;
}

function hide() {
  clearTimeout(showTimer);
  showTimer = undefined;
  current = null;
  if (el) el.style.visibility = 'hidden';
}

function place(text: string) {
  const t = ensureEl();
  t.textContent = text;
  // Measure hidden, then position and reveal.
  t.style.visibility = 'hidden';
  t.style.left = '0px';
  t.style.top = '0px';
  const tw = t.offsetWidth;
  const th = t.offsetHeight;
  let left = px + CURSOR_DX;
  let top = py + CURSOR_DY;
  if (left + tw > window.innerWidth - MARGIN) left = px - tw - CURSOR_DX; // flip left
  if (left < MARGIN) left = MARGIN;
  if (top + th > window.innerHeight - MARGIN) top = py - th - CURSOR_DY; // flip above
  if (top < MARGIN) top = MARGIN;
  t.style.left = `${left}px`;
  t.style.top = `${top}px`;
  t.style.visibility = 'visible';
}

export function tip(node: HTMLElement, text: string) {
  let label = text ?? '';
  // Give the element the accessible name a `title` would give, but only if it
  // does not already name itself some other way.
  let ariaOwned = false;
  if (label && !node.getAttribute('aria-label') && !node.getAttribute('aria-labelledby')) {
    node.setAttribute('aria-label', label);
    ariaOwned = true;
  }

  function onEnter(e: MouseEvent) {
    if (!label) return;
    px = e.clientX;
    py = e.clientY;
    clearTimeout(showTimer);
    current = node;
    showTimer = window.setTimeout(() => {
      if (current === node) place(label);
    }, SHOW_DELAY);
  }

  function onMove(e: MouseEvent) {
    // Track the pointer until the tip appears, so it shows where the cursor is.
    px = e.clientX;
    py = e.clientY;
  }

  function onLeave() {
    if (current === node) hide();
    else clearTimeout(showTimer);
  }

  function onDown() {
    // A press (clicking the button, grabbing the handle) dismisses it at once.
    if (current === node) hide();
  }

  node.addEventListener('mouseenter', onEnter);
  node.addEventListener('mousemove', onMove);
  node.addEventListener('mouseleave', onLeave);
  node.addEventListener('pointerdown', onDown);

  return {
    update(next: string) {
      label = next ?? '';
      if (ariaOwned) {
        if (label) node.setAttribute('aria-label', label);
        else node.removeAttribute('aria-label');
      }
      if (current === node && el && el.style.visibility === 'visible') {
        if (label) place(label);
        else hide();
      }
    },
    destroy() {
      node.removeEventListener('mouseenter', onEnter);
      node.removeEventListener('mousemove', onMove);
      node.removeEventListener('mouseleave', onLeave);
      node.removeEventListener('pointerdown', onDown);
      if (ariaOwned) node.removeAttribute('aria-label');
      if (current === node) hide();
    },
  };
}
