// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// time.ts - the mail store's time unit.
//==============================================================================

/**
 * Current time in unix SECONDS (the mail store's time unit).
 */
export function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}
