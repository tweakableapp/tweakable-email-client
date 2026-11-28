// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// portal.ts - a Svelte action that moves an element to the end of <body>, so a
// dialog or a menu opened from inside a component (a Settings section) is laid
// out and styled from the top of the page - none of its host's rules
// (`.a-set-col p`...) reach it - while its owner still creates and removes it.
// `enabled: false` leaves it in place (a dropdown positioned under its button).
//==============================================================================

export function portal(node: HTMLElement, enabled = true) {
  if (enabled) document.body.appendChild(node);
  return {
    destroy() {
      if (enabled) node.remove();
    },
  };
}
