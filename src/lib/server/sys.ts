// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// sys.ts - small OS helpers for the backend: open a web link in the default
// browser (the OAuth consent page, a link clicked in a message), open a local
// file with its default app (an attachment, an image at full size), check the
// files opened with the app, and the app's temp folder. The page asks the app's
// main process for the native dialogs instead - see electron/email-client.cjs.
//==============================================================================

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function launch(cmd: string, args: string[]) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

/**
 * Open an http(s) URL in the default browser. Anything else is refused.
 */
export function openExternalUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`not a valid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`refused to open a non-web link: ${parsed.protocol}`);
  }
  openWithDefaultApp(parsed.toString());
}

/**
 * Open a local file (or a URL) with the OS default app. Only spawns the opener,
 * never waits.
 */
export function openWithDefaultApp(target: string): void {
  // explorer.exe opens a URL in the default browser and a file with its default
  // app, and - unlike `cmd /c start` - never re-parses the `&` of a URL as a
  // command separator.
  if (process.platform === 'win32') launch('explorer.exe', [target]);
  else if (process.platform === 'darwin') launch('open', [target]);
  else launch('xdg-open', [target]);
}

/**
 * The regular files among `paths`, in the attach-picker shape `{ path, name,
 * size }` (files opened with the app become a new message's attachments).
 * Folders and missing paths are left out.
 */
export function fileInfos(paths: string[]): { path: string; name: string; size: number }[] {
  const out: { path: string; name: string; size: number }[] = [];
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      if (st.isFile()) out.push({ path: p, name: path.basename(p), size: st.size });
    } catch {
      // gone or unreadable - skipped
    }
  }
  return out;
}

/**
 * The app's own temp folder (created on demand), e.g. for an attachment opened
 * with its app.
 */
export function appTempDir(...sub: string[]): string {
  const dir = path.join(os.tmpdir(), 'tweakable-email-client', ...sub);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
