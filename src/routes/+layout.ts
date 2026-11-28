// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

/**
 * The app is a single-page app: it renders in the window only (no server-side
 * rendering - the mail views read the window, the DOM parser and the
 * main-process bridge from the first line). The server still seeds the
 * interface language (+layout.server.ts).
 */
export const ssr = false;
