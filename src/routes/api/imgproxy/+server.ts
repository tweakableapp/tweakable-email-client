// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// /api/imgproxy?u=<base64url(url)> - an allowed sender's remote image, fetched
// server-side (src/lib/server/mail/imgproxy.ts). The message frame's CSP lists
// only this proxy.
//==============================================================================

import { ContextServer } from '$lib/server/context';
import { decodeProxyTarget, fetchImage, ProxyError } from '$lib/server/mail/imgproxy';
import { errText, logWarn } from '$lib/server/log';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url }) => {
  try {
    // An English context: the error only reaches the log (an <img> shows no
    // text).
    const context = ContextServer.createBasic();
    const [bytes, type] = await fetchImage(context, decodeProxyTarget(url.searchParams.get('u')));
    return new Response(new Uint8Array(bytes), {
      headers: { 'content-type': type, 'cache-control': 'private, max-age=3600' },
    });
  } catch (e) {
    logWarn('imgproxy', errText(e));
    return new Response(null, { status: e instanceof ProxyError ? e.status : 502 });
  }
};
