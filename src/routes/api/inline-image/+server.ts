// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// /api/inline-image?t=<token> - an oversized inline image of the message on
// screen, registered by the page before it rendered the message
// (src/lib/server/mail/inlineImages.ts explains why).
//==============================================================================

import { inlineImage } from '$lib/server/mail/inlineImages';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ url }) => {
  const image = inlineImage(url.searchParams.get('t') ?? '');
  if (!image) return new Response(null, { status: 404 });
  return new Response(new Uint8Array(image.bytes), {
    headers: {
      'content-type': image.type,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      // Message content on the app's own origin: should it ever be opened as
      // a page (an SVG is a document), it runs nothing and loads nothing.
      'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    },
  });
};
