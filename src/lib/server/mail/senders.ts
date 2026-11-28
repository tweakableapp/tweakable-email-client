// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// senders.ts - pure helpers about sender addresses: the keys of the sender
// lists (image permissions, known addresses, blocked senders) and the domain
// grains the "allow / trust / block" choosers offer. No database access.
//==============================================================================

/**
 * The bare address of `addr`, trimmed and lowercased (Unicode-aware): `Bob
 * <Bob@X.com>` -> `bob@x.com`. A display name is stripped here so every caller
 * can hand over whatever the header held. Also the key of every sender list (a
 * bare DOMAIN passes through lowercased).
 */
export function normalizeSender(addr: string): string {
  const s = (addr ?? '').trim();
  const a = s.lastIndexOf('<');
  const b = s.lastIndexOf('>');
  const bare = a >= 0 && b > a + 1 ? s.slice(a + 1, b) : s;
  return bare.trim().toLowerCase();
}

/**
 * The domain part of an address, lowercased (empty without an `@`):
 * `a@Mail.X.com` -> `mail.x.com`.
 */
export function senderDomain(addr: string): string {
  const bare = normalizeSender(addr);
  const i = bare.lastIndexOf('@');
  return i >= 0 ? bare.slice(i + 1).replace(/^\.+|\.+$/g, '') : '';
}

/**
 * Second-level labels that sit directly under a 2-letter country TLD
 * (example.co.uk).
 */
const SLD = ['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gr'];

/**
 * The registrable ("organizational") domain of a hostname: `mail.example.com`
 * -> `example.com`, `foo.example.co.uk` -> `example.co.uk`. A small built-in
 * heuristic, NOT the full Public Suffix List (a large external asset
 * deliberately not shipped): the last two labels, three when the second-to-last
 * is a known second-level label under a ccTLD. A rare miss just means one extra
 * label.
 */
export function registrableDomain(host: string): string {
  const labels = (host ?? '')
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase()
    .split('.')
    .filter(Boolean);
  const n = labels.length;
  if (n <= 2) return labels.join('.');
  const tld = labels[n - 1];
  const sld = labels[n - 2];
  if (tld.length === 2 && SLD.includes(sld)) return labels.slice(n - 3).join('.');
  return labels.slice(n - 2).join('.');
}

const FREEMAIL = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'gmx.com',
  'gmx.net',
  'gmx.de',
  'mail.com',
  'zoho.com',
  'yandex.com',
  'yandex.ru',
  'fastmail.com',
  'tutanota.com',
  'tuta.com',
  'hey.com',
]);

/**
 * Whether a registrable domain is a shared mailbox provider (Gmail, Outlook,
 * ...) - where a domain-wide allow / trust / block would cover millions of
 * unrelated senders. The UI then only offers the exact address.
 */
export function isFreemail(registrable: string): boolean {
  return FREEMAIL.has((registrable ?? '').toLowerCase());
}

/**
 * The keys a sender can match in an address-or-domain list: the address, its
 * domain, its registrable domain.
 */
export function senderKeys(addr: string): string[] {
  const keys: string[] = [];
  const bare = normalizeSender(addr);
  if (bare) keys.push(bare);
  const dom = senderDomain(addr);
  if (dom) {
    keys.push(dom);
    const reg = registrableDomain(dom);
    if (reg && reg !== dom) keys.push(reg);
  }
  return keys;
}

/**
 * Does `sender` match an address-or-domain key set? Exact address, or a domain
 * entry matching its sending / registrable domain. Address keys carry an `@`,
 * domain keys do not, so they never cross-match.
 */
export function matchesSenderSet(set: Set<string>, sender: string): boolean {
  if (set.has(normalizeSender(sender))) return true;
  const dom = senderDomain(sender);
  if (!dom) return false;
  return set.has(dom) || set.has(registrableDomain(dom));
}

/**
 * The allow-scope options for a sender (the yellow bar / "Not spam" / "Block
 * sender" choosers).
 */
export function senderScopes(email: string) {
  const sendingDomain = senderDomain(email);
  const registrable = registrableDomain(sendingDomain);
  return {
    address: normalizeSender(email),
    sendingDomain,
    registrableDomain: registrable,
    isFreemail: isFreemail(registrable),
  };
}
