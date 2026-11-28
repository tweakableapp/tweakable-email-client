// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// log.ts - the backend's diagnostic log lines.
//
// The app's main process (electron/main.cjs) passes this server's stdout/stderr
// on to the core, which keeps it for the assistant, so a plain console line IS
// the log. Each line is prefixed with its area (`[sync] ...`, `[send] ...`) so
// the log reads well.
//
// Never log a secret (password, OAuth token, the vault key) or a message body.
//==============================================================================

export function logInfo(source: string, message: string): void {
  console.log(`[${source}] ${message}`);
}

export function logWarn(source: string, message: string): void {
  console.warn(`[${source}] ${message}`);
}

export function logError(source: string, message: string): void {
  console.error(`[${source}] ${message}`);
}

/**
 * A thrown value as a short message (an Error's message, else its string form).
 */
export function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
