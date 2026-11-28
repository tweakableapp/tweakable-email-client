// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// /api/cmd/<name> - run one backend command (src/lib/server/commands.ts) with
// the JSON body as its arguments. The page's `invoke()`
// (src/lib/client/backend.ts) is the only caller. The interface language rides
// in the `x-lang` header, so a thrown message comes back in the user's
// language.
//==============================================================================

import { json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { COMMANDS } from '$lib/server/commands';
import { errText, logWarn } from '$lib/server/log';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request }) => {
  const handler = COMMANDS[params.name];
  if (!handler) return json({ error: `unknown command: ${params.name}` }, { status: 404 });
  const context = ContextServer.createBasic(request.headers.get('x-lang') ?? 'en');
  const args = await request.json().catch(() => ({}));
  try {
    const result = await handler(context, args ?? {});
    return json({ result: result ?? null });
  } catch (e) {
    const message = errText(e);
    logWarn('cmd', `${params.name}: ${message}`);
    return json({ error: message }, { status: 400 });
  }
};
