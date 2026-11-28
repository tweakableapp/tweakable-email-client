// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// events.ts - the backend -> page push channel (Server-Sent Events on
// /api/events).
//
// Every open window of the app (the main window, the compose window) subscribes
// once; the backend broadcasts named events to all of them: the sync progress
// (sync://progress, sync://account-done, sync://done), the feed refresh
// (feed://progress, feed://done), and what the compose window did
// (draft://saved, draft://sent, sent://added). The page side is listen() in
// src/lib/client/backend.ts.
//==============================================================================

type Listener = (name: string, payload: unknown) => void;

const listeners = new Set<Listener>();
/**
 * Ends every open stream (see below).
 */
const closers = new Set<() => void>();

// On SIGTERM (the app's main process stopping this backend - every applied
// change restarts it), end the open streams: adapter-node's graceful shutdown
// waits for every open connection, and an event stream never finishes on its
// own - without this, the stopping backend hangs until it is force-killed 3 s
// later, on every apply. Requests still in flight finish normally. A listener
// replaces Node's default exit on SIGTERM, so exit ourselves when no server
// shutdown handler is there to do it.
process.once('SIGTERM', () => {
  for (const close of closers) close();
  if (process.listenerCount('SIGTERM') === 0) process.exit(0);
});

/**
 * Broadcast an event to every connected window.
 */
export function emit(name: string, payload: unknown = null): void {
  for (const l of listeners) {
    try {
      l(name, payload);
    } catch {
      // a closed stream - it unsubscribes itself
    }
  }
}

/**
 * A Response streaming the events to one window until it disconnects.
 */
export function eventStream(signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };
      const listener: Listener = (name, payload) =>
        send(`event: ${name}\ndata: ${JSON.stringify(payload ?? null)}\n\n`);
      listeners.add(listener);
      // A comment line now and then keeps the connection from idling out.
      const ping = setInterval(() => send(': ping\n\n'), 25_000);
      cleanup = () => {
        clearInterval(ping);
        listeners.delete(listener);
        closers.delete(cleanup);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      closers.add(cleanup);
      signal.addEventListener('abort', () => cleanup());
      send(': connected\n\n');
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  });
}
