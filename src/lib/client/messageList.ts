// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Shared types + sorting for the message-list table (MessageList.svelte), so
// the mail list and the feeds list look and sort identically. The mail list
// keeps its own comparator over the richer Message type; the feeds list uses
// `sortRows` here over the normalized `ListRow` - both follow the same rules.
//==============================================================================

/**
 * One row of the list, normalized from a mail Message or a feed item. `date` is
 * unix seconds (0 = none); `hasAttachment` is always false for feeds.
 */
export type ListRow = {
  id: number;
  hasAttachment: boolean;
  subject: string;
  sender: string;
  date: number;
  unread: boolean;
};

/**
 * The sort keys, one per column header: `attachments` sorts by the indicator
 * column, `subject` / `sender` / `date` by their text or date.
 */
export const SORT_KEYS = ['attachments', 'subject', 'sender', 'date'] as const;
export type SortKey = (typeof SORT_KEYS)[number];

/**
 * Column-width clamps for the resizable Sender/Date columns (Subject is the
 * flexible remainder). Kept here so the table's resize and the parents'
 * persisted restore agree on the bounds.
 */
export const COL_LIMITS = {
  senderW: [32, 720] as const,
  dateW: [90, 560] as const,
};

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/**
 * Sort a copy of `rows` by the chosen key (null = leave as given), with the
 * same rules as the mail list's comparator in +page: each key compares its
 * field, with a direction flip.
 */
export function sortRows(rows: ListRow[], key: SortKey | null, asc: boolean): ListRow[] {
  if (!key) return rows;
  const dir = asc ? 1 : -1;
  return [...rows].sort((a, b) => {
    let cmp = 0;
    if (key === 'attachments') cmp = Number(a.hasAttachment) - Number(b.hasAttachment);
    else if (key === 'date') cmp = a.date - b.date;
    else if (key === 'subject' || key === 'sender') cmp = collator.compare(a[key], b[key]);
    return cmp * dir;
  });
}
