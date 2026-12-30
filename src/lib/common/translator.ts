// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// translator.ts - the Translator type: what a shared helper needs to write in
// the interface language, the page's context or the server's alike.
//==============================================================================

/**
 * Anything with `t(en, fr, de, es, ja)`: the page's context or a request's on
 * the server, so a helper's text reads in the user's language.
 */
export type Translator = {
  t(en: string, fr: string, de: string, es: string, ja: string): string;
};
