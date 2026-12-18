// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

import { expect, test, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// END-TO-END tests - a real browser driving the running app (the page + its own
// Node backend + its SQLite database). Run with `npm run test:e2e` (after a
// one-time `npx playwright install chromium`).
//
// What a browser can reach: everything but a real mail server (the IMAP / SMTP
// flows need one - they are covered by the unit tests of their parts). The
// feeds test serves its own RSS document from a throwaway local HTTP server, so
// it exercises the whole fetch -> parse -> store -> read path.
//
// The tests share ONE server + database (a fresh one per run) and build on each
// other (the vault is set up once), so they run in order.
test.describe.configure({ mode: 'serial' });

const RSS = `<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel><title>Example news</title>
    <item><title>First story</title><link>https://example.com/1</link><guid>s1</guid>
      <pubDate>Tue, 10 Jun 2025 04:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>The body of the first story.</p>]]></content:encoded></item>
  </channel>
</rss>`;

let feedServer: Server;
let feedUrl = '';

test.beforeAll(async () => {
  feedServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rss+xml' });
    res.end(RSS);
  });
  await new Promise<void>((resolve) => feedServer.listen(0, '127.0.0.1', resolve));
  feedUrl = `http://127.0.0.1:${(feedServer.address() as AddressInfo).port}/feed.xml`;
});

test.afterAll(async () => {
  await new Promise((resolve) => feedServer.close(resolve));
});

async function openSettings(page: Page, section: string) {
  // The titlebar's gear (the empty folder tree has a "Settings" link too).
  await page.locator('header.tb').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: section, exact: true }).click();
}

test('shows the mail layout', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Folders' })).toBeVisible();
  for (const role of ['Inbox', 'Sent', 'Drafts', 'Backup', 'Spam', 'Trash']) {
    await expect(page.getByRole('button', { name: role, exact: true })).toBeVisible();
  }
  await expect(page.getByText('No accounts yet - add one in Settings.')).toBeVisible();
  await expect(page.getByText('Select a message to read it.')).toBeVisible();

  // Its "Settings" is a link to Settings > Accounts.
  await page.locator('.tree-empty').getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Mail accounts' })).toBeVisible();
  await expect(page.getByRole('button', { name: '+ Add account' })).toBeVisible();
});

test('sets up the vault with the first account', async ({ page }) => {
  await page.goto('/');
  await openSettings(page, 'Accounts');
  await page.getByRole('button', { name: 'Add account' }).click();

  // No master password yet: the vault setup comes first, then the account
  // dialog.
  const setup = page.getByRole('dialog', { name: 'Set a master password' });
  await expect(setup).toBeVisible();
  await setup.getByLabel('Master password', { exact: true }).fill('e2e master');
  await setup.getByLabel('Confirm master password').fill('e2e master');
  await setup.getByRole('button', { name: 'Create' }).click();
  await expect(setup).toHaveCount(0);

  const dialog = page.getByRole('dialog', { name: 'New account' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Account name').fill('ann@example.com');
  await dialog.getByLabel('IMAP server name').fill('imap.example.com');
  await dialog.getByLabel('User name').fill('ann@example.com');
  await dialog.getByLabel('Password', { exact: true }).fill('imap secret');
  await dialog.getByLabel('SMTP server name').fill('smtp.example.com');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);

  // Stored (sealed in the vault) and shown, also after a reload.
  await page.reload();
  await openSettings(page, 'Accounts');
  await expect(page.getByText('ann@example.com').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('No accounts yet - add one in Settings.')).toHaveCount(0);
});

test('adds, edits and deletes a contact', async ({ page }) => {
  await page.goto('/');
  await openSettings(page, 'Contacts');
  await page.getByRole('button', { name: 'Add contact' }).click();
  let dialog = page.getByRole('dialog', { name: 'New contact' });
  await dialog.getByLabel('Display name').fill('Bob Example');
  await dialog.getByLabel('Email address').fill('bob@example.org');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Bob Example')).toBeVisible();

  await page.getByText('Bob Example').dblclick();
  dialog = page.getByRole('dialog', { name: 'Edit contact' });
  await dialog.getByLabel('Display name').fill('Bobby Example');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.reload();
  await openSettings(page, 'Contacts');
  await expect(page.getByText('Bobby Example')).toBeVisible();

  await page.getByText('Bobby Example').dblclick();
  dialog = page.getByRole('dialog', { name: 'Edit contact' });
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click(); // the confirm step
  await expect(page.getByText('No contacts yet.')).toBeVisible();
});

test('reports a refused save instead of pretending it worked', async ({ page }) => {
  await page.goto('/');
  await openSettings(page, 'Blocked senders');
  for (const key of ['spam.example', 'junk.example']) {
    await page.getByRole('button', { name: 'Add blocked sender' }).click();
    const dialog = page.getByRole('dialog', { name: 'New blocked sender' });
    await dialog.getByLabel('Address or domain').fill(key);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText(key)).toBeVisible();
  }

  // Renaming one entry onto the other's key: the backend refuses, the error
  // shows, and the dialog stays open with what was typed.
  await page.getByText('junk.example').dblclick();
  const dialog = page.getByRole('dialog', { name: 'Edit blocked sender' });
  await dialog.getByLabel('Address or domain').fill('spam.example');
  await dialog.getByRole('button', { name: 'Save' }).click();
  const error = page.getByRole('alertdialog', { name: 'Something went wrong' });
  await expect(error).toContainText('spam.example is already in the list.');
  await error.getByRole('button', { name: 'OK' }).click();
  await expect(dialog.getByLabel('Address or domain')).toHaveValue('spam.example');
});

test('subscribes to a feed and reads its items', async ({ page }) => {
  await page.goto('/');
  await openSettings(page, 'Feeds');
  await page.getByRole('button', { name: 'Add feed' }).click();
  const dialog = page.getByRole('dialog', { name: 'New feed' });
  await dialog.getByLabel('Display name').fill('Example news');
  await dialog.getByLabel('Feed URL').fill(feedUrl);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press('Escape'); // closes Settings

  // A newly added feed is fetched at once; the Feeds root appears in the folder
  // tree.
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Feeds/ })
    .click();
  await page.getByText('First story').click();
  const body = page.frameLocator('.read-frame iframe');
  await expect(body.getByText('The body of the first story.')).toBeVisible();
});

test('zooms the compose body (buttons, Ctrl+wheel, kept for the next window)', async ({ page }) => {
  await page.goto('/compose');
  const zoomIn = page.getByRole('button', { name: 'Zoom in', exact: true });
  const pct = page.locator('.tb-zoom .pct');
  const surface = page.locator('.surface');
  await expect(pct).toHaveText('100%');

  await zoomIn.click();
  await zoomIn.click();
  await expect(pct).toHaveText('120%');
  await expect(surface).toHaveCSS('zoom', '1.2');

  // Ctrl+wheel over the body zooms the body (not the window).
  await surface.click();
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await expect(pct).toHaveText('130%');

  // Kept for the next compose window (the save is debounced).
  await page.waitForTimeout(800);
  await page.reload();
  await expect(page.locator('.tb-zoom .pct')).toHaveText('130%');

  // An inserted image's resize handles sit on the image at any zoom (Squire's
  // overlay is corrected for the zoom - see adaptImageResizerToZoom).
  for (let i = 0; i < 7; i++) await zoomIn.click();
  await expect(pct).toHaveText('200%');
  // A 64 x 48 red PNG.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAYklEQVR4nO3PQQkAMAzAwAqrfyZrIvY4BoEIuMzZ/brhgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACx67nJIA4m9ID9wAAAAASUVORK5CYII=',
    'base64',
  );
  await page.locator('.surface').click();
  await page.locator('.image-input').setInputFiles({
    name: 'dot.png',
    mimeType: 'image/png',
    buffer: png,
  });
  const img = page.locator('.surface img');
  await expect(img).toBeVisible();
  await img.click();
  const handles = page.locator('.squire-image-resize-container');
  await expect(handles).toBeVisible();
  const a = (await img.boundingBox())!;
  const b = (await handles.boundingBox())!;
  for (const [x, y] of [
    [a.x, b.x],
    [a.y, b.y],
    [a.width, b.width],
    [a.height, b.height],
  ]) {
    expect(Math.abs(x - y)).toBeLessThan(2);
  }

  // Back to 100% for any later test.
  await page.locator('.tb-zoom .pct').click();
  await expect(pct).toHaveText('100%');
});

/**
 * The plain text a copy of the whole compose body puts on the clipboard (the
 * copy event Squire handles, with a clipboard the test reads back).
 */
async function copyComposeBody(page: Page): Promise<string> {
  return page.locator('.surface').evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const data = new DataTransfer();
    el.dispatchEvent(
      new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }),
    );
    return data.getData('text/plain');
  });
}

test('keeps line breaks in the compose body through paste and copy', async ({ page }) => {
  await page.goto('/compose');
  const surface = page.locator('.surface');
  await surface.click();

  // Pasted HTML whose lines are newlines in a `white-space: pre-wrap` style
  // (what many programs copy): two lines, not one.
  await surface.evaluate((el) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'Kind regards\nhttps://example.com');
    data.setData(
      'text/html',
      '<div style="white-space: pre-wrap;"><span>Kind regards</span>\n<span>https://example.com</span></div>',
    );
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await expect
    .poll(() => surface.evaluate((el) => (el as HTMLElement).innerText.trim()))
    .toBe('Kind regards\nhttps://example.com');
  expect(await copyComposeBody(page)).toBe('Kind regards\nhttps://example.com');

  // A line break or a space that stands alone between two pieces of text is
  // kept by the copy (Squire's own copy dropped it).
  await surface.evaluate((el) => {
    el.innerHTML =
      '<div style="white-space: pre-wrap;"><span>Kind regards</span>\n<span>https://example.com</span></div>' +
      '<div><b>Jane</b> <i>Doe</i></div><div><br></div><div>Last line<br></div>';
  });
  expect(await copyComposeBody(page)).toBe(
    'Kind regards\nhttps://example.com\nJane Doe\n\nLast line',
  );
});

test('Shift+Enter at the end of a line shows the new line at once', async ({ page }) => {
  await page.goto('/compose');
  const surface = page.locator('.surface');
  await surface.click();
  await page.keyboard.type('Hello');
  const linesHeight = () =>
    surface.evaluate((el) => el.firstElementChild!.getBoundingClientRect().height);
  const oneLine = await linesHeight();

  // One press: the new line shows at once (the block grows a line).
  await page.keyboard.press('Shift+Enter');
  expect(await linesHeight()).toBeGreaterThan(oneLine * 1.5);
  await page.keyboard.type('x');
  await expect
    .poll(() => surface.evaluate((el) => (el as HTMLElement).innerText.trim()))
    .toBe('Hello\nx');

  // Two presses: one empty line between.
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('y');
  await expect
    .poll(() => surface.evaluate((el) => (el as HTMLElement).innerText.trim()))
    .toBe('Hello\nx\n\ny');
});

test('Settings > Open with: "Make it my default email app" asks the core', async ({ page }) => {
  // A stand-in for the preload bridge (a browser has no core): another app
  // is the default until the button asks for it.
  await page.addInitScript(() => {
    let isDefault = false;
    const calls: string[] = [];
    (window as unknown as { __calls: string[] }).__calls = calls;
    (window as unknown as { tweakable: unknown }).tweakable = {
      platform: 'linux',
      defaultHandler: async (scheme: string, action: string) => {
        calls.push(`${scheme}:${action}`);
        if (action === 'set') isDefault = true;
        return { state: isDefault ? 'default' : 'not-default' };
      },
    };
  });
  await page.goto('/');
  // With no account the dialog switches to Accounts once its account list is
  // loaded: let that request finish, so it does not switch away from Open with
  // under the test.
  await page.locator('header.tb').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: 'Open with', exact: true }).click();
  const card = page.getByTestId('default-mail');
  await expect(card).toContainText('Email links open in another app.');
  await card.getByRole('button', { name: 'Make it my default email app' }).click();
  await expect(card).toContainText('Email links open a new message in this app.');
  await expect(card.getByRole('button')).toHaveCount(0);
  const calls = await page.evaluate(() => (window as unknown as { __calls: string[] }).__calls);
  expect(calls).toContain('mailto:set');
});

/**
 * A small message file in a throwaway folder (the backend reads it from the
 * disk); `cleanup` removes it.
 */
function writeHelloEml() {
  const dir = mkdtempSync(join(tmpdir(), 'tweakable-e2e-eml-'));
  const file = join(dir, 'Hello.eml');
  writeFileSync(
    file,
    'From: Bob <bob@example.com>\r\nTo: ann@example.com\r\nSubject: Hello\r\n' +
      'Date: Tue, 10 Jun 2025 04:00:00 +0000\r\nContent-Type: text/plain\r\n\r\nHi Ann.\r\n',
  );
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the .eml viewer\'s "Import into…" menu is not cut by the viewer', async ({ page }) => {
  // A message file "opened with" the app: the stand-in bridge hands its path to
  // the page as the core would (a file manager's double-click).
  const { file, cleanup } = writeHelloEml();
  await page.addInitScript(() => {
    (window as unknown as { tweakable: unknown }).tweakable = {
      platform: 'linux',
      onOpenFiles: (cb: (paths: string[]) => void) => {
        (window as unknown as { __openFiles: typeof cb }).__openFiles = cb;
        return () => {};
      },
    };
  });
  // Short, so the menu needs more room than the viewer leaves under its button.
  await page.setViewportSize({ width: 900, height: 420 });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.evaluate(
    (p) => (window as unknown as { __openFiles: (paths: string[]) => void }).__openFiles([p]),
    file,
  );
  const viewer = page.getByRole('dialog').filter({ hasText: 'Message file' });
  await expect(viewer.getByText('Hello', { exact: true }).first()).toBeVisible();

  await viewer.getByRole('button', { name: 'Import into…' }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  // Out of the viewer (its overflow clipped it), inside the window, and every
  // folder reachable (the menu scrolls when it is too tall).
  expect(await menu.evaluate((el) => el.parentElement === document.body)).toBe(true);
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(900);
  expect(box.y + box.height).toBeLessThanOrEqual(420);
  const trash = menu.getByRole('menuitem', { name: 'Trash' });
  await trash.scrollIntoViewIfNeeded();
  await expect(trash).toBeInViewport();
  cleanup();
});

test('a right-click on an empty spot opens an .eml file in the viewer', async ({ page }) => {
  // The stand-in bridge's file dialog "picks" the message file.
  const { file, cleanup } = writeHelloEml();
  await page.addInitScript((path) => {
    (window as unknown as { tweakable: unknown }).tweakable = {
      platform: 'linux',
      email: { openFilesDialog: async () => [path] },
    };
  }, file);
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const viewer = page.getByRole('dialog', { name: 'Message file' });

  const underTree = page.locator('section.left > .section-body');
  const treeBox = (await underTree.boundingBox())!;
  const spots = [
    () => underTree.click({ button: 'right', position: { x: 20, y: treeBox.height - 10 } }),
    () => page.locator('.pane-list > header.section-head h2').click({ button: 'right' }),
    () => page.getByText('Select a message to read it.').click({ button: 'right' }),
  ];
  for (const rightClick of spots) {
    await rightClick();
    await page.getByRole('menuitem', { name: 'Open an .eml file…' }).click();
    await expect(viewer.getByText('Hello', { exact: true }).first()).toBeVisible();
    await viewer.getByRole('button', { name: 'Close' }).click();
    await expect(viewer).toHaveCount(0);
  }

  // A folder row keeps its own menu.
  await page.getByRole('button', { name: 'Inbox', exact: true }).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Mark all as read' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Open an .eml file…' })).toHaveCount(0);
  cleanup();
});

test('an .eml file dropped on the window opens in the viewer', async ({ page }) => {
  // The stand-in preload maps a dropped File to its path on the disk.
  const { file, cleanup } = writeHelloEml();
  await page.addInitScript((path) => {
    (window as unknown as { tweakable: unknown }).tweakable = {
      platform: 'linux',
      email: {
        pathsForFiles: (files: File[]) =>
          files.map((f) => (f.name === 'Hello.eml' ? path : `/elsewhere/${f.name}`)),
      },
    };
  }, file);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  /**
   * Drag files with these names over the list, then drop them (or leave).
   */
  const drag = (names: string[], drop: boolean) =>
    page.evaluate(
      ({ names, drop }) => {
        const dt = new DataTransfer();
        for (const n of names) dt.items.add(new File(['x'], n));
        const target = document.querySelector('.pane-list')!;
        target.dispatchEvent(
          new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }),
        );
        if (drop) {
          target.dispatchEvent(
            new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }),
          );
        }
      },
      { names, drop },
    );

  await drag(['Hello.eml'], false);
  await expect(page.getByText('Drop .eml files to open them')).toBeVisible();
  await drag(['Hello.eml'], true);
  await expect(page.getByText('Drop .eml files to open them')).toHaveCount(0);
  const viewer = page.getByRole('dialog', { name: 'Message file' });
  await expect(viewer.getByText('Hello', { exact: true }).first()).toBeVisible();
  await viewer.getByRole('button', { name: 'Close' }).click();

  // Another kind of file is refused, with a message.
  await drag(['notes.txt'], true);
  await expect(page.getByText('Only .eml files (email messages) can be opened')).toBeVisible();
  await expect(viewer).toHaveCount(0);
  cleanup();
});
