// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// frameHover.ts - which message frame the pointer is over. A Ctrl+wheel over
// the sealed message <iframe> never reaches the page: the main process catches
// the zoom gesture (Electron's zoom-changed) and sends only its direction
// (app://ctrl-wheel), because on native Wayland it cannot know where the
// pointer is. The page knows: each <MessageFrame>'s <iframe> reports the
// pointer entering and leaving it here (trackFrameHover), and the Ctrl+wheel
// paths ask whether that frame is inside their pane.
//==============================================================================

/**
 * The message frame under the pointer, or null. A frame removed from the page
 * while under the pointer gets no leave event: trackFrameHover's destroy
 * forgets it, and pointerOverFrameIn checks it is still in the document.
 */
let hovered: Element | null = null;

/**
 * The action on a message frame's <iframe> (`use:trackFrameHover`): it records
 * the pointer entering and leaving it, and forgets the frame when it goes.
 */
export function trackFrameHover(frame: HTMLElement) {
  const enter = () => frameEntered(frame);
  const leave = () => frameLeft(frame);
  frame.addEventListener('pointerenter', enter);
  frame.addEventListener('pointerleave', leave);
  return {
    destroy() {
      frame.removeEventListener('pointerenter', enter);
      frame.removeEventListener('pointerleave', leave);
      frameLeft(frame);
    },
  };
}

/**
 * The pointer entered a message frame.
 */
export function frameEntered(frame: Element): void {
  hovered = frame;
}

/**
 * The pointer left a message frame, or the frame left the page.
 */
export function frameLeft(frame: Element): void {
  if (hovered === frame) hovered = null;
}

/**
 * Whether the pointer is over a message frame inside `container` (a reading
 * pane's body).
 */
export function pointerOverFrameIn(container: Node | null | undefined): boolean {
  return !!container && !!hovered && hovered.isConnected && container.contains(hovered);
}
