// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// inlineImagePath.ts - the path of the backend route that serves a message's
// OVERSIZED inline images, shared by the page (the frame's CSP, the short
// URLs: src/lib/client/inlineImages.ts) and the backend (its store:
// src/lib/server/mail/inlineImages.ts).
//==============================================================================

/**
 * The route the frame loads an oversized inline image from
 * (/api/inline-image?t=<token>); the frame's CSP lists exactly this path.
 */
export const INLINE_IMAGE_PATH = '/api/inline-image';
