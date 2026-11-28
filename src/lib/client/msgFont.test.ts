// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// htmlSetsFont: the row menu offers "Show original font" only for a message
// that sets a font.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { htmlSetsFont } from './msgFont';

describe('htmlSetsFont', () => {
  it('finds a font-family in a style attribute', () => {
    expect(htmlSetsFont('<p style="color:red; font-family: Georgia, serif">Hi</p>')).toBe(true);
    expect(htmlSetsFont("<div style='font-family:&quot;Times New Roman&quot;'>x</div>")).toBe(true);
  });

  it('finds the font shorthand and a <style> block', () => {
    expect(htmlSetsFont('<td style="font: 13px Arial">x</td>')).toBe(true);
    expect(htmlSetsFont('<style>body { font-family: Verdana; }</style><p>x</p>')).toBe(true);
  });

  it('finds a font list that starts with a quoted family', () => {
    expect(
      htmlSetsFont(
        "<style>a { font-style: italic; font-family: 'Helvetica Neue', Helvetica, sans-serif }</style>",
      ),
    ).toBe(true);
    expect(htmlSetsFont('<p style="font-family: \'Segoe UI\', Arial">x</p>')).toBe(true);
    expect(htmlSetsFont('<p style=\'font-family: "Segoe UI"\'>x</p>')).toBe(true);
  });

  it('finds an old <font face>', () => {
    expect(htmlSetsFont('<font face="Comic Sans MS" size="3">x</font>')).toBe(true);
  });

  it('ignores a message that sets no font', () => {
    expect(htmlSetsFont('')).toBe(false);
    expect(htmlSetsFont('<p style="font-size: 14px; font-weight: bold; color: #333">x</p>')).toBe(
      false,
    );
    expect(htmlSetsFont('<font color="red" size="2">x</font>')).toBe(false);
    expect(htmlSetsFont('<p style="font-family: inherit">x</p>')).toBe(false);
    expect(htmlSetsFont("<p style='font-family: inherit'>x</p>")).toBe(false);
  });

  it('ignores body text that only talks about CSS', () => {
    expect(htmlSetsFont('<p>Set font-family: Arial in your stylesheet.</p>')).toBe(false);
  });
});
