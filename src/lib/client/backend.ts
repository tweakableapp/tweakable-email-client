// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// backend.ts - how the page talks to the app's own backend and main process.
//
//  - invoke(name, args) / invokeStrict(name, args): run a backend command (POST
//    /api/cmd/<name>, see src/lib/server/commands.ts). invoke() is lenient - a
//    failure is logged to the console and yields undefined, for reads where
//    "nothing" is a fine answer; invokeStrict() throws a CmdError carrying the
//    backend's message, for everything the user must hear about.
//  - listen(name, cb): subscribe to a pushed event. `sync://...`, `feed://...`,
//    `draft://...` and `sent://...` come from the backend (Server-Sent Events,
//    /api/events); `app://...` ones come from the app's own main process
//    (electron/email-client.cjs -> preload `window.tweakable.email.on`), e.g.
//    app://find (Ctrl+F), app://ctrl-wheel, app://link-hover - the full list is
//    MAIL_EVENTS in electron/preload.cjs.
//==============================================================================

import { normalizeLang, translate } from '../common/i18n';

/**
 * A backend command's error. `String(e)` is the plain message (no "Error: "
 * prefix).
 */
export class CmdError extends Error {
  override toString() {
    return this.message;
  }
}

/**
 * The interface language sent along, so a backend message comes back in it
 * (and the errors worded here use it too). Set by the layout.
 */
let lang = 'en';

export function setBackendLang(next: string) {
  lang = normalizeLang(next);
}

async function call(name: string, args?: Record<string, unknown>): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`/api/cmd/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lang': lang },
      body: JSON.stringify(args ?? {}),
    });
  } catch (e) {
    const reason = String(e);
    throw new CmdError(
      translate(
        lang,
        `the app's backend is unreachable (${reason})`,
        `le backend de l'application est injoignable (${reason})`,
        `das Backend der App ist nicht erreichbar (${reason})`,
        `no se puede conectar con el backend de la app (${reason})`,
        `アプリのバックエンドに接続できません（${reason}）`,
      ),
    );
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const status = res.status;
    throw new CmdError(
      String(
        body?.error ??
          translate(
            lang,
            `${name} failed (HTTP ${status})`,
            `échec de ${name} (HTTP ${status})`,
            `${name} fehlgeschlagen (HTTP ${status})`,
            `falló ${name} (HTTP ${status})`,
            `${name}に失敗しました（HTTP ${status}）`,
          ),
      ),
    );
  }
  return body?.result ?? null;
}

/**
 * Run a backend command; any failure is logged and yields undefined.
 */
export async function invoke<T = any>(
  name: string,
  args?: Record<string, unknown>,
): Promise<T | undefined> {
  try {
    return (await call(name, args)) as T;
  } catch (e) {
    console.warn(`[backend] ${name}: ${String(e)}`);
    return undefined;
  }
}

/**
 * Run a backend command; a failure throws a CmdError with the backend's
 * message.
 */
export async function invokeStrict<T = any>(
  name: string,
  args?: Record<string, unknown>,
): Promise<T> {
  return (await call(name, args)) as T;
}

/**
 * Append a line to the app's log (the backend's output, read by the Assistant),
 * fire-and-forget.
 */
export function logClient(level: 'info' | 'warn' | 'error', message: string, source = 'ui') {
  void invoke('logs_add', { level, source, message });
}

// --- pushed events -----------------------------------------------------------

let source: EventSource | null = null;

function eventSource(): EventSource | null {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return null;
  source ??= new EventSource('/api/events');
  return source;
}

/**
 * Subscribe to a pushed event; returns the unsubscribe function.
 */
export function listen<T = any>(name: string, cb: (payload: T) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  if (name.startsWith('app://')) {
    const off = window.tweakable?.email?.on?.(name.slice('app://'.length), cb);
    return typeof off === 'function' ? off : () => {};
  }
  const es = eventSource();
  if (!es) return () => {};
  const handler = (e: MessageEvent) => {
    let payload: any;
    try {
      payload = JSON.parse(e.data);
    } catch {
      payload = null;
    }
    cb(payload as T);
  };
  es.addEventListener(name, handler as EventListener);
  return () => es.removeEventListener(name, handler as EventListener);
}

// --- the main process (native dialogs, the compose window, the tray, ...) ----

/**
 * The app's own main-process bridge for the mail features (preload
 * `window.tweakable.email`).
 */
export function mailBridge(): any {
  return typeof window !== 'undefined' ? window.tweakable?.email : undefined;
}
