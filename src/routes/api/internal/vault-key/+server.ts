// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// /api/internal/vault-key - the vault key hand-over with the app's OWN main
// process, which caches the key with Electron safeStorage (OS keyring) so later
// launches unlock silently. Only the main process can call it: it passes a
// per-launch random token (EMAIL_MAIN_TOKEN, set in the backend's environment
// by electron/email-client.cjs) in the `x-main-token` header. No token
// configured = disabled.
//   GET  -> { key } (base64) while unlocked, { key: null } while locked
//   POST { key } -> { ok } - unlock with a cached key (false = stale: the main
//   process drops it)
//==============================================================================

import { json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { exportKey, sameSecret, unlockWithKey } from '$lib/server/vault/vault';
import { logInfo } from '$lib/server/log';
import type { RequestHandler } from './$types';

function allowed(request: Request): boolean {
  const expected = process.env.EMAIL_MAIN_TOKEN;
  const got = request.headers.get('x-main-token');
  return !!expected && !!got && sameSecret(got, expected);
}

export const GET: RequestHandler = ({ request }) => {
  if (!allowed(request)) return new Response(null, { status: 403 });
  return json({ key: exportKey() });
};

export const POST: RequestHandler = async ({ request }) => {
  if (!allowed(request)) return new Response(null, { status: 403 });
  const body = await request.json().catch(() => null);
  const ok =
    typeof body?.key === 'string' && (await unlockWithKey(ContextServer.createBasic(), body.key));
  if (ok) logInfo('vault', 'unlocked from the cached key');
  return json({ ok });
};
