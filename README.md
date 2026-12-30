# Tweakable Email Client

A desktop email client for several IMAP / SMTP accounts, with RSS feeds, built as a **Tweakable app** on
the **Tweakable Desktop** Kit (major 1): the user reshapes it by asking the Tweakable Assistant.

- **Accounts** with their aliases (the addresses each one may send from) and a "main account" for new
  messages; passwords sealed in an encrypted vault (a master password, Argon2id + XChaCha20-Poly1305,
  the key cached in the OS keyring).
- **One folder tree across all accounts**, by role: Inbox, Sent, Drafts, Backup, Spam, Trash.
- **A message list and a reading pane**: find, zoom, the message source, attachments, `.eml` files
  opened, saved and imported.
- **A compose window**: rich text, inline images, attachments, drafts, reply / reply all / forward, a
  type-ahead and a picker over the address book.
- **Remote images** blocked until allowed per sender, then loaded through a local proxy.
- **A spam safety net**: trusted senders rescued out of Spam, blocked senders' mail moved to it.
- Contacts with a Thunderbird CSV import, RSS / Atom / JSON feeds, an unread-mail tray icon with a
  sound, light and dark themes, in English, French, German, Spanish and Japanese.

A paid app: a 14-day trial, then Tweakable Pro.

This README describes the app as shipped. The app is malleable: once its user reshapes it, the code
is the truth and this README can differ from it (the Assistant keeps `AGENTS.md` in step, not this
file).

## Getting it

Download it from
[its page on the Tweakable website](https://tweakable.app/kits/tweakable-desktop/apps/tweakable-email-client):
with the Kit, or the app alone for an installed Tweakable Desktop.
To install an app file, double-click it, or use the Assistant's Settings > Global >
Apps > "Import an app...". It starts with no account: Settings opens on Accounts.

## Layout

A full-stack SvelteKit (adapter-node) app in TypeScript, with its own Node backend, its own SQLite
database (`data.db`, on `node:sqlite`) and its own Electron main process.

- `tweakable.json` - the manifest (identity `tweakable-email-client`, target Kit, build / run
  contract, paid).
- `electron/` - the main process (`main.cjs`; the app's own part in `email-client.cjs`: the compose
  window, printing, the file dialogs, the vault key cache, the unread tray in `unread-tray.cjs`).
- `src/` - the pages (`src/routes/`: the main window, the compose window), the components
  (`src/lib/client/`, Settings' sections in `settings/`) and the backend (`src/lib/server/`: IMAP /
  SMTP / MIME and the sync in `mail/`, the vault, accounts, the address book, feeds, settings).
- `AGENTS.md` - the guide the Tweakable Assistant reads; read it before changing the app.

## Development

Run it from source on a checkout of the
[Tweakable Desktop](https://github.com/tweakableapp/tweakable-desktop) core (an unpackaged core), from the
core's folder:

```sh
KIT_APP_DIR=<this folder> npm start
```

Without a core, `npm install` then `npm run dev` serves the app in a browser - without the Electron
side: no titlebar actions, compose window, tray, file dialogs, cached vault key or Assistant.

An app installer for an installed Kit is built and signed with the core's tools:
`npm run app:linux -- --app <this folder>`, then `npm run app:sign`.

Checks:

```sh
npm run check        # svelte-check
npm run lint         # prettier + eslint
npm test             # unit tests (vitest)
npm run test:e2e     # end-to-end (Playwright; once: npx playwright install chromium)
```

## Contributing

Bug reports and ideas are welcome as issues; questions go to Discussions. Pull requests are not accepted
yet. See [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) for a security problem.

The code was developed privately: this repository's history starts at the version it was first published
at.

## License

Source-available under the Tweakable License - see [LICENSE](LICENSE) ([LICENSE.fr](LICENSE.fr)).
