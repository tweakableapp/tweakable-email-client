<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
FolderTree.svelte - the main screen's folder tree (the left panel's body).
Role-first, like Thunderbird's "unified folders": each ROLE is a root and the
accounts hang under it, NOT one subtree per account. Collapsed, a root means
that role across every account at once (the unified view); expanded, a child
means that one account's folder for the role. Aliases never appear here - they
are identities of an account, not accounts. The Feeds root comes last, its feeds
as leaves. The page owns the selection, the open roots and the right-click
menus; this draws them.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import { labelParts } from '$lib/common/i18n';
  import { accountLabel, aliasSummary, roleLabel, ROLES, type Role } from '$lib/common/mailLabels';
  import type { TreeAccount, UnreadCount } from '$lib/client/mailTypes';
  import { tip } from '$lib/client/tooltip';

  const context = getAppContext();

  const {
    treeAccounts,
    feeds,
    unreadCounts,
    viewMode,
    selected,
    feedSelectedId,
    expandedRoles,
    feedsExpanded,
    onselectmail,
    onselectfeed,
    ontogglerole,
    ontogglefeeds,
    onfoldermenu,
    onfeedmenu,
  }: {
    treeAccounts: TreeAccount[];
    feeds: { id: number; name: string; url: string }[];
    unreadCounts: UnreadCount[];
    viewMode: 'mail' | 'feed';
    /**
     * `accountId` null = the role's root (all accounts).
     */
    selected: { role: Role; accountId: number | null };
    /**
     * The feed shown in the feeds view (null = the Feeds root, "All feeds").
     */
    feedSelectedId: number | null;
    expandedRoles: Record<string, boolean>;
    feedsExpanded: boolean;
    onselectmail: (role: Role, accountId: number | null) => void;
    onselectfeed: (feedId: number | null) => void;
    ontogglerole: (role: Role) => void;
    ontogglefeeds: () => void;
    onfoldermenu: (e: MouseEvent, role: Role, accountId: number | null) => void;
    onfeedmenu: (e: MouseEvent, feedId: number | null) => void;
  } = $props();

  /**
   * A mail row highlights only while the mail view is live (so opening a feed
   * visually deselects the folder tree, and vice versa).
   */
  function isSelected(role: Role, accountId: number | null): boolean {
    return viewMode === 'mail' && selected.role === role && selected.accountId === accountId;
  }

  /**
   * The Feeds root / a feed leaf highlights only while the feeds view is live.
   */
  function isFeedSelected(feedId: number | null): boolean {
    return viewMode === 'feed' && feedSelectedId === feedId;
  }

  /**
   * A role's unread total across every account (the unified root badge).
   */
  function roleUnread(role: Role): number {
    let n = 0;
    for (const c of unreadCounts) if (c.role === role) n += c.count;
    return n;
  }

  /**
   * One account's unread total under a role (the child badge).
   */
  function accountUnread(role: Role, accountId: number): number {
    for (const c of unreadCounts) if (c.role === role && c.accountId === accountId) return c.count;
    return 0;
  }

  /**
   * Feeds badges - the feeds equivalent of roleUnread / accountUnread. The
   * backend returns one `feeds` row per feed with unread, its `accountId`
   * carrying the feed id (feeds have no per-account split): a leaf reads its
   * own count, the "Feeds" root sums them.
   */
  function feedsRootUnread(): number {
    let n = 0;
    for (const c of unreadCounts) if (c.role === 'feeds') n += c.count;
    return n;
  }

  function feedUnread(feedId: number): number {
    for (const c of unreadCounts) if (c.role === 'feeds' && c.accountId === feedId) return c.count;
    return 0;
  }

  /**
   * Identities beyond the default one = the aliases, shown as "(+ 2 aliases)".
   * Same wording as the accounts list in the settings dialog (shared keys).
   */
  function aliasLabel(account: TreeAccount): string {
    return aliasSummary(context, account.identities?.length ?? 1);
  }

  /**
   * The empty tree's sentence, cut where its Settings link goes.
   */
  const emptyParts = $derived(
    labelParts(
      context.t(
        'No accounts yet - add one in {settings}.',
        "Aucun compte pour l'instant - ajoutez-en un dans les {settings}.",
        'Noch keine Konten - füge eines unter {settings} hinzu.',
        'Aún no hay cuentas - añade una en {settings}.',
        'アカウントはまだありません。{settings}で追加してください。',
      ),
    ),
  );

  /**
   * The empty tree's "Settings" link: open Settings on its Accounts section
   * (AppSettings.svelte listens for this app-internal event).
   */
  function openAccountsSettings() {
    window.dispatchEvent(
      new CustomEvent('tweakable:open-settings', { detail: { section: 'accounts' } }),
    );
  }
</script>

<ul class="tree">
  {#each ROLES as role (role)}
    <li>
      <!-- Right-click any row for the folder menu (built by the page): "Mark
           all as read" (this role; on the root, every account), plus "Delete
           all" on Trash / Spam / Sent. -->
      <!-- svelte-ignore a11y_no_static_element_interactions (a wrapper: its buttons take focus, and the menu key fires contextmenu from them) -->
      <div
        class="row"
        class:selected={isSelected(role, null)}
        oncontextmenu={(e) => onfoldermenu(e, role, null)}
      >
        <button
          class="twisty"
          class:open={expandedRoles[role]}
          disabled={treeAccounts.length === 0}
          use:tip={expandedRoles[role]
            ? context.t(
                'Hide the accounts',
                'Masquer les comptes',
                'Konten ausblenden',
                'Ocultar las cuentas',
                'アカウントを非表示',
              )
            : context.t(
                'Show each account',
                'Afficher chaque compte',
                'Jedes Konto anzeigen',
                'Mostrar cada cuenta',
                '各アカウントを表示',
              )}
          aria-label={expandedRoles[role]
            ? context.t(
                'Hide the accounts',
                'Masquer les comptes',
                'Konten ausblenden',
                'Ocultar las cuentas',
                'アカウントを非表示',
              )
            : context.t(
                'Show each account',
                'Afficher chaque compte',
                'Jedes Konto anzeigen',
                'Mostrar cada cuenta',
                '各アカウントを表示',
              )}
          aria-expanded={!!expandedRoles[role]}
          onclick={() => ontogglerole(role)}>{expandedRoles[role] ? '▼' : '❖'}</button
        >
        <button
          class="label"
          onclick={() => onselectmail(role, null)}
          ondblclick={() => ontogglerole(role)}
        >
          <span class="label-text">{roleLabel(context, role)}</span>
          {#if roleUnread(role) > 0}
            <span class="unread-badge">{roleUnread(role)}</span>
          {/if}
        </button>
      </div>
      {#if expandedRoles[role]}
        <ul class="children">
          {#each treeAccounts as account (account.id)}
            <li>
              <!-- svelte-ignore a11y_no_static_element_interactions (a wrapper: its buttons take focus, and the menu key fires contextmenu from them) -->
              <div
                class="row"
                class:selected={isSelected(role, account.id)}
                oncontextmenu={(e) => onfoldermenu(e, role, account.id)}
              >
                <span class="twisty-spacer"></span>
                <button class="label" onclick={() => onselectmail(role, account.id)}>
                  <span class="label-text">{accountLabel(account)}</span>
                  {#if aliasLabel(account)}
                    <span class="alias-count">({aliasLabel(account)})</span>
                  {/if}
                  {#if accountUnread(role, account.id) > 0}
                    <span class="unread-badge">{accountUnread(role, account.id)}</span>
                  {/if}
                </button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </li>
  {/each}
  <!-- The Feeds root: one more tree row like a mail role, but its twisty
       expands to the individual feeds as leaves (like accounts under a
       role). Right-click offers "Update" and "Mark all as read"; there is no
       separate feeds panel (the Folders header's Update button refreshes the
       feeds too). Hidden entirely when no feed is configured. -->
  {#if feeds.length > 0}
    <li>
      <!-- svelte-ignore a11y_no_static_element_interactions (a wrapper: its buttons take focus, and the menu key fires contextmenu from them) -->
      <div
        class="row"
        class:selected={isFeedSelected(null)}
        oncontextmenu={(e) => onfeedmenu(e, null)}
      >
        <button
          class="twisty"
          class:open={feedsExpanded}
          use:tip={feedsExpanded
            ? context.t(
                'Hide the feeds',
                'Masquer les flux',
                'Feeds ausblenden',
                'Ocultar los canales',
                'フィードを非表示',
              )
            : context.t(
                'Show each feed',
                'Afficher chaque flux',
                'Jeden Feed anzeigen',
                'Mostrar cada canal',
                '各フィードを表示',
              )}
          aria-label={feedsExpanded
            ? context.t(
                'Hide the feeds',
                'Masquer les flux',
                'Feeds ausblenden',
                'Ocultar los canales',
                'フィードを非表示',
              )
            : context.t(
                'Show each feed',
                'Afficher chaque flux',
                'Jeden Feed anzeigen',
                'Mostrar cada canal',
                '各フィードを表示',
              )}
          aria-expanded={feedsExpanded}
          onclick={ontogglefeeds}>{feedsExpanded ? '▼' : '❖'}</button
        >
        <button class="label" onclick={() => onselectfeed(null)} ondblclick={ontogglefeeds}>
          <span class="label-text"
            >{context.t('Feeds', 'Flux', 'Feeds', 'Canales', 'フィード')}</span
          >
          {#if feedsRootUnread() > 0}
            <span class="unread-badge">{feedsRootUnread()}</span>
          {/if}
        </button>
      </div>
      {#if feedsExpanded}
        <ul class="children">
          {#each feeds as feed (feed.id)}
            <li>
              <!-- svelte-ignore a11y_no_static_element_interactions (a wrapper: its buttons take focus, and the menu key fires contextmenu from them) -->
              <div
                class="row"
                class:selected={isFeedSelected(feed.id)}
                oncontextmenu={(e) => onfeedmenu(e, feed.id)}
              >
                <span class="twisty-spacer"></span>
                <button class="label" onclick={() => onselectfeed(feed.id)} use:tip={feed.url}>
                  <span class="label-text">{feed.name.trim() || feed.url}</span>
                  {#if feedUnread(feed.id) > 0}
                    <span class="unread-badge">{feedUnread(feed.id)}</span>
                  {/if}
                </button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </li>
  {/if}
</ul>
{#if treeAccounts.length === 0 && feeds.length === 0}
  <p class="tree-empty">
    {#each emptyParts as part, i (i)}
      {#if part.slot === 'settings'}
        <button class="tree-empty-link" type="button" onclick={openAccountsSettings}
          >{context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')}</button
        >
      {:else}{part.text}{/if}
    {/each}
  </p>
{/if}

<style lang="scss">
  // Folder tree: a role at the root ("Inbox"), the accounts under it. The row
  // is a flex line of [twisty][label] so the labels align whether or not a row
  // has children.
  .tree,
  .children {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  // A horizontal gutter so a selected/hovered row's highlight insets from the
  // panel edges - it clears the `.resize-x` divider on the right and lets the
  // row's rounded corners show. The top padding keeps the first row's highlight
  // off the header's separator line.
  .tree {
    padding: 6px 8px 0;
  }

  // Just enough to read as one level in; the twisty column already offsets the
  // children by its own width.
  .children {
    padding-left: 4px;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 2px;
    border-radius: 4px;

    &:hover {
      background: var(--color-hover);
    }

    &.selected {
      background: var(--color-select);
    }
  }

  // Both parts of a row are buttons; neither may look like one.
  .twisty,
  .label {
    background: transparent;
    border: 0;
    padding: 0;
    color: var(--color-text);
    font: inherit;
    font-weight: 400;
    line-height: 1.6;

    &:hover {
      background: transparent;
    }
  }

  .twisty {
    flex: none;
    width: 16px;
    // The plain text colour, not the global button's.
    color: var(--color-text);
    font-size: 0.7rem;

    &:disabled {
      opacity: 0;
      cursor: default;
    }
  }

  .twisty-spacer {
    flex: none;
    width: 16px;
  }

  .label {
    flex: 1;
    min-width: 0;
    padding: 1px 4px;
    // The global `button` rule is an inline-flex with centred content, so a
    // left-aligned label needs the justification overridden, not just
    // `text-align`.
    justify-content: flex-start;
    gap: 5px;
    text-align: left;
    font-size: 0.85rem;
    overflow: hidden;
    white-space: nowrap;
  }

  .label-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  // "(+ 2 aliases)" = how many aliases (identities beyond the default) this
  // account has.
  .alias-count {
    flex: none;
    color: var(--color-text-muted);
    font-size: 0.78rem;
  }

  // Unread count pill at the right end of a folder row (role root: the sum over
  // accounts; account child: that account's own). `margin-left: auto` pushes it
  // past the elided label text to the trailing edge.
  .unread-badge {
    flex: none;
    margin-left: auto;
    min-width: 1.1rem;
    padding: 0 5px;
    border-radius: 9px;
    background: var(--color-action);
    color: var(--color-action-text);
    font-size: 0.72rem;
    font-weight: 600;
    line-height: 1.35;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }

  .tree-empty {
    margin: 8px 12px;
    font-size: 0.8rem;
    color: var(--color-text-muted);
  }
  // "Settings" in the empty-tree line: a link (not the app's filled button
  // look) that opens Settings on Accounts.
  .tree-empty-link {
    display: inline;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    color: var(--color-link);
    text-decoration: underline;
    text-underline-offset: 2px;

    &:hover {
      background: none;
      text-decoration-thickness: 2px;
    }
  }
</style>
