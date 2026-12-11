// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// frameHover.test.ts - the Ctrl+wheel over a message frame finds the right
// pane from the frame the pointer entered, not from a pointer position.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { frameEntered, frameLeft, pointerOverFrameIn, trackFrameHover } from './frameHover';

/**
 * A stand-in for an element: a node that knows its children and whether it is
 * still in the document.
 */
function fakeNode(children: object[] = []) {
  return {
    isConnected: true,
    contains(other: unknown) {
      return other === this || children.includes(other as object);
    },
  } as unknown as Element & { isConnected: boolean };
}

describe('pointerOverFrameIn', () => {
  it('finds the entered frame in its pane only', () => {
    const frame = fakeNode();
    const pane = fakeNode([frame]);
    const otherPane = fakeNode();
    frameEntered(frame);
    expect(pointerOverFrameIn(pane)).toBe(true);
    expect(pointerOverFrameIn(otherPane)).toBe(false);
    expect(pointerOverFrameIn(null)).toBe(false);
    frameLeft(frame);
    expect(pointerOverFrameIn(pane)).toBe(false);
  });

  it('keeps the newer frame when an older one reports leaving late', () => {
    const oldFrame = fakeNode();
    const newFrame = fakeNode();
    const pane = fakeNode([newFrame]);
    frameEntered(oldFrame);
    frameEntered(newFrame);
    frameLeft(oldFrame);
    expect(pointerOverFrameIn(pane)).toBe(true);
    frameLeft(newFrame);
  });

  it('forgets a frame removed from the page under the pointer', () => {
    const frame = fakeNode();
    const pane = fakeNode([frame]);
    frameEntered(frame);
    (frame as { isConnected: boolean }).isConnected = false;
    expect(pointerOverFrameIn(pane)).toBe(false);
  });
});

describe('trackFrameHover', () => {
  /**
   * A frame that takes real events (Node's EventTarget) and sits in `pane`.
   */
  function fakeFrame() {
    const frame = Object.assign(new EventTarget(), { isConnected: true });
    const pane = fakeNode([frame]);
    return { frame: frame as unknown as HTMLElement, pane };
  }

  it('follows the pointer entering and leaving the frame', () => {
    const { frame, pane } = fakeFrame();
    const action = trackFrameHover(frame);
    frame.dispatchEvent(new Event('pointerenter'));
    expect(pointerOverFrameIn(pane)).toBe(true);
    frame.dispatchEvent(new Event('pointerleave'));
    expect(pointerOverFrameIn(pane)).toBe(false);
    action.destroy();
  });

  it('forgets the frame when it is destroyed under the pointer', () => {
    const { frame, pane } = fakeFrame();
    const action = trackFrameHover(frame);
    frame.dispatchEvent(new Event('pointerenter'));
    action.destroy();
    expect(pointerOverFrameIn(pane)).toBe(false);
    frame.dispatchEvent(new Event('pointerenter'));
    expect(pointerOverFrameIn(pane)).toBe(false);
  });
});
