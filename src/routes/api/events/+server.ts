// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// /api/events - the backend -> page push channel (Server-Sent Events). See
// src/lib/server/events.ts.
//==============================================================================

import { eventStream } from '$lib/server/events';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request }) => eventStream(request.signal);
