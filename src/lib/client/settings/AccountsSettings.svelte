<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
AccountsSettings.svelte - Settings > Accounts: the mail accounts (the `accounts`
table), listed in the pane by their main address, created / edited through the
account dialog (the "+" button, or double-click / right-click > Edit on a row):
IMAP + SMTP + the addresses it may send from (its identities: an alias is an
identity, never a second account), auto-sync, and the IMAP / SMTP connection
tests (their result in a dialog above it). Below the list, the "main account":
the send-from the compose window's "From" preselects.

Secrets need the credential vault (vault.svelte.ts, owned by AppSettings):
adding an account sets it up or unlocks it first; a locked vault shows a banner
with "Unlock".

Mounted while the section shows (it loads the list then). Its pane markup sits
in AppSettings' column, so the column's rules style it (AppSettings'
`.a-set-col` `:global` rules). `escape()` closes the topmost of its menu / test
result / dialog (Settings calls it on Esc).
=============================================================================-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { invoke, invokeStrict, logClient } from '../backend';
  import { aliasSummary as aliasText } from '$lib/common/mailLabels';
  import { tip } from '../tooltip';
  import ContextMenu from '../ContextMenu.svelte';
  import SettingsDialog from '../SettingsDialog.svelte';
  import type { Vault } from './vault.svelte';
  import { focusIfEmpty, type Attempt } from './sectionKit';

  const context = getAppContext();

  const { attempt, vault }: { attempt: Attempt; vault: Vault } = $props();

  /**
   * The row suffix: how many identities beyond the default one ("+ 2 aliases").
   */
  function aliasSummary(account: Account): string {
    return aliasText(context, (account.identities ?? []).length);
  }

  const AUTH_METHODS = ['password', 'oauth2'] as const;
  type AuthMethod = (typeof AUTH_METHODS)[number];
  /**
   * No secret fields: secrets stay in the backend (encrypted vault). The dialog
   * only ever SENDS a secret - blank on update means "keep the stored one".
   * `oauthClientId` is not secret, so it round-trips for prefilling the form.
   * An identity = one address this account can send FROM (an alias is an
   * identity, never a second account - see accountsRepository.ts). `id` is null
   * for a row added in the dialog and not saved yet.
   */
  type Identity = {
    id: number | null;
    email: string;
    displayName: string;
    replyTo: string;
    signature: string;
    isDefault: boolean;
  };
  /**
   * The dialog's working copy: same fields plus a local-only list key (stable
   * across edits, unlike the array index, and available before an `id` exists).
   */
  type IdentityRow = Identity & { key: number };
  type Account = {
    id: number;
    name: string;
    authMethod: AuthMethod;
    server: string;
    port: number;
    username: string;
    smtpServer: string;
    smtpPort: number;
    oauthClientId: string;
    autoSync: boolean;
    /**
     * Read-only, auto-learned by the backend (the server files its own Sent
     * copy, so the send path uploads none). Not editable - see
     * accountsRepository.ts.
     */
    serverSavesSent: boolean;
    identities: Identity[];
  };
  /**
   * IMAP over TLS
   */
  const DEFAULT_PORT = 993;
  /**
   * SMTP over implicit TLS (SMTPS)
   */
  const DEFAULT_SMTP_PORT = 465;
  let accounts = $state<Account[]>([]);
  /**
   * The "main account" send-from (an account or one of its aliases), chosen in
   * the dropdown under the accounts list. It is what the compose window's
   * "From" preselects. Stored in `settings` under `mainFrom` as
   * "<accountId>:<identityId>".
   */
  let mainFrom = $state('');
  let modalOpen = $state(false);
  let newAccountName = $state('');
  let newAccountAuth = $state<AuthMethod>('password');
  let newAccountServer = $state('');
  /**
   * null = field cleared
   */
  let newAccountPort = $state<number | null>(DEFAULT_PORT);
  let newAccountUser = $state('');
  /**
   * SMTP (outgoing). Only server + port are SMTP-specific; the auth method,
   * user name and secret are shared with the IMAP fields above.
   */
  let newAccountSmtpServer = $state('');
  let newAccountSmtpPort = $state<number | null>(DEFAULT_SMTP_PORT);
  let newAccountPassword = $state('');
  /**
   * oauth2
   */
  let newAccountClientId = $state('');
  /**
   * oauth2
   */
  let newAccountClientSecret = $state('');
  /**
   * Whether the automatic periodic sync includes this account (default on). Off
   * = only refreshed by an explicit "Update" (button or the per-account menu).
   */
  let newAccountAutoSync = $state(true);
  /**
   * Identities edited in the dialog + the "add" row. Saved with the account
   * (the backend replaces the whole set), so a new account can get its aliases
   * before it exists. Left empty, the backend seeds one from the user name.
   */
  let newIdentities = $state<IdentityRow[]>([]);
  let newIdentEmail = $state('');
  let newIdentName = $state('');
  let identKeySeq = 0;
  /**
   * null = creating
   */
  let editingAccount = $state<Account | null>(null);
  /**
   * Delete needs a second click: the footer swaps to a confirm row first.
   */
  let confirmingDelete = $state(false);
  /**
   * Right-click menu on an account row. Fixed-position at the pointer
   * (clientX/Y and position:fixed share the same zoomed-CSS space).
   */
  let ctxMenu = $state<{ x: number; y: number; account: Account } | null>(null);

  /**
   * IMAP connection test (opened from the account dialog). Result is a
   * per-step report from the backend, or an error for setup problems.
   */
  type TestStep = { label: string; ok: boolean; detail: string };
  type TierInfo = { tier: number; label: string; detail: string; listStatus: boolean };
  type TestReport = { ok: boolean; steps: TestStep[]; tier?: TierInfo | null };
  let testOpen = $state(false);
  let testBusy = $state(false);
  let testReport = $state<TestReport | null>(null);
  let testError = $state('');

  /**
   * Server / port / username are required for both methods.
   */
  const connFieldsValid = $derived(
    !!newAccountServer.trim() &&
      newAccountPort !== null &&
      Number.isInteger(newAccountPort) &&
      newAccountPort >= 1 &&
      newAccountPort <= 65535 &&
      !!newAccountUser.trim(),
  );

  /**
   * The method's secret requirement: a new account needs the secret typed; an
   * edit can leave it blank to keep the stored one. OAuth2 always needs a
   * (non-secret) client ID, plus the client secret on create.
   */
  const secretValid = $derived(
    newAccountAuth === 'password'
      ? !!editingAccount || !!newAccountPassword
      : !!newAccountClientId.trim() && (!!editingAccount || !!newAccountClientSecret),
  );

  const canSave = $derived(!!newAccountName.trim() && connFieldsValid && secretValid);
  /**
   * Test doesn't need the account name, just working connection + credentials.
   */
  const canTest = $derived(connFieldsValid && secretValid);

  /**
   * SMTP test: its own server + port, but the user name and secret come from
   * the IMAP fields above (shared login), so it reuses `secretValid` and the
   * user.
   */
  const smtpFieldsValid = $derived(
    !!newAccountSmtpServer.trim() &&
      newAccountSmtpPort !== null &&
      Number.isInteger(newAccountSmtpPort) &&
      newAccountSmtpPort >= 1 &&
      newAccountSmtpPort <= 65535,
  );
  const canTestSmtp = $derived(smtpFieldsValid && !!newAccountUser.trim() && secretValid);

  function sortAccounts(list: Account[]): Account[] {
    return [...list].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
    );
  }

  async function load() {
    const list = (await invoke('accounts_list')) as Account[] | undefined;
    if (list) accounts = sortAccounts(list);
    const stored = (await invoke('settings_get', { key: 'mainFrom' })) as string | null;
    // Show the stored choice if it still points at an existing identity,
    // otherwise fall back to the first account's default (display only - not
    // persisted until the user actually picks one).
    mainFrom = stored && fromKeyExists(stored) ? stored : defaultFromKey();
  }

  /**
   * "<accountId>:<identityId>" -> is that identity still present?
   */
  function fromKeyExists(key: string): boolean {
    const [aid, iid] = key.split(':');
    return accounts.some(
      (a) => String(a.id) === aid && a.identities.some((i) => String(i.id) === iid),
    );
  }

  /**
   * The first account's default identity (its own default, else its first), as
   * the fallback selection. '' when there are no accounts.
   */
  function defaultFromKey(): string {
    const a = accounts[0];
    if (!a) return '';
    const def = a.identities.find((i) => i.isDefault) ?? a.identities[0];
    return def ? `${a.id}:${def.id}` : '';
  }

  /**
   * "Display Name <email>" when a display name is set, else the bare address -
   * same labelling as the compose window's "From".
   */
  function identityLabel(ident: Identity): string {
    const name = ident.displayName.trim();
    return name ? `${name} <${ident.email}>` : ident.email;
  }

  /**
   * The accounts-list row label: the primary send-from address (the default
   * identity's email). Falls back to the IMAP username, then the account name,
   * if the account somehow has no identities.
   */
  function accountLabel(account: Account): string {
    const idents = account.identities ?? [];
    const def = idents.find((i) => i.isDefault) ?? idents[0];
    return def?.email.trim() || account.username.trim() || account.name;
  }

  /**
   * Persist the chosen main send-from (bind:value already updated `mainFrom`).
   */
  function saveMainFrom() {
    void invoke('settings_set', { key: 'mainFrom', value: mainFrom });
  }

  function openAccountModal() {
    // Adding an account needs an unlocked vault to encrypt the password. Route
    // to setup (first ever) or unlock (restored) first; those continue here.
    vault.require(doOpenAccountModal);
  }

  function doOpenAccountModal() {
    editingAccount = null;
    newAccountName = '';
    newAccountAuth = 'password';
    newAccountServer = '';
    newAccountPort = DEFAULT_PORT;
    newAccountUser = '';
    newAccountSmtpServer = '';
    newAccountSmtpPort = DEFAULT_SMTP_PORT;
    newAccountPassword = '';
    newAccountClientId = '';
    newAccountClientSecret = '';
    newAccountAutoSync = true;
    resetIdentityEditor([]);
    confirmingDelete = false;
    modalOpen = true;
  }

  /**
   * Copy the stored identities into local editable rows (never edit the
   * Account object in place - Save is what commits).
   */
  function resetIdentityEditor(list: Identity[] | IdentityRow[]) {
    newIdentities = list.map((i) => ({ ...i, key: ++identKeySeq }));
    newIdentEmail = '';
    newIdentName = '';
  }

  function addIdentity() {
    const email = newIdentEmail.trim();
    if (!email) return;
    newIdentities = [
      ...newIdentities,
      {
        id: null,
        key: ++identKeySeq,
        email,
        displayName: newIdentName.trim(),
        replyTo: '',
        signature: '',
        isDefault: newIdentities.length === 0, // the first one is the default
      },
    ];
    newIdentEmail = '';
    newIdentName = '';
  }

  function removeIdentity(key: number) {
    const left = newIdentities.filter((i) => i.key !== key);
    // Removing the default promotes the first survivor, so a saved account
    // always has exactly one.
    if (left.length > 0 && !left.some((i) => i.isDefault)) left[0].isDefault = true;
    newIdentities = left;
  }

  function setDefaultIdentity(key: number) {
    newIdentities = newIdentities.map((i) => ({ ...i, isDefault: i.key === key }));
  }

  /**
   * Enter in the add-identity row adds the row (it must NOT save the account).
   */
  function onEnterAddIdentity(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      addIdentity();
    }
  }

  function openEditModal(account: Account) {
    // A locked vault can't re-encrypt a changed secret; unlock first.
    if (vault.status === 'locked') {
      vault.openUnlock();
      return;
    }
    editingAccount = account;
    newAccountName = account.name;
    newAccountAuth = account.authMethod;
    newAccountServer = account.server;
    newAccountPort = account.port;
    newAccountUser = account.username;
    newAccountSmtpServer = account.smtpServer;
    newAccountSmtpPort = account.smtpPort;
    newAccountPassword = ''; // never prefilled - empty = keep the stored one
    newAccountClientId = account.oauthClientId;
    newAccountClientSecret = ''; // blank = keep the stored one
    newAccountAutoSync = account.autoSync ?? true;
    resetIdentityEditor(account.identities ?? []);
    confirmingDelete = false;
    modalOpen = true;
  }

  function openCtxMenu(e: MouseEvent, account: Account) {
    e.preventDefault();
    ctxMenu = { x: e.clientX, y: e.clientY, account };
  }

  /**
   * Build the AccountInput sent to the backend (secrets included; null = keep).
   */
  function accountInput() {
    return {
      name: newAccountName.trim(),
      authMethod: newAccountAuth,
      server: newAccountServer.trim(),
      port: newAccountPort ?? DEFAULT_PORT,
      username: newAccountUser.trim(),
      smtpServer: newAccountSmtpServer.trim(),
      smtpPort: newAccountSmtpPort ?? DEFAULT_SMTP_PORT,
      password: newAccountPassword || null, // null = keep the stored one
      oauthClientId: newAccountClientId.trim(),
      oauthClientSecret: newAccountClientSecret || null, // null = keep the stored one
      autoSync: newAccountAutoSync,
      // The whole set: the backend deletes stored rows that aren't listed here.
      // `key` is local-only, so it is dropped.
      identities: newIdentities.map((i) => ({
        id: i.id,
        email: i.email.trim(),
        displayName: i.displayName.trim(),
        replyTo: i.replyTo,
        signature: i.signature,
        isDefault: i.isDefault,
      })),
    };
  }

  async function saveAccount() {
    if (!canSave) return;
    const input = accountInput();
    if (editingAccount) {
      const id = editingAccount.id;
      const r = await attempt<Account>('account_update', { id, input });
      if (!r.ok) return;
      accounts = sortAccounts(accounts.map((a) => (a.id === id ? r.value : a)));
    } else {
      const r = await attempt<Account>('account_create', { input });
      if (!r.ok) return;
      accounts = sortAccounts([...accounts, r.value]);
    }
    accountsChanged();
    modalOpen = false;
  }

  /**
   * The folder tree lives in +page and keeps its own copy of the accounts;
   * tell it to re-read rather than sharing state across the two components.
   */
  function accountsChanged() {
    window.dispatchEvent(new CustomEvent('accounts:changed'));
  }

  /**
   * Enter in any text field = Save (same gate as the button).
   */
  function onEnterSave(e: KeyboardEvent) {
    if (e.key === 'Enter') void saveAccount();
  }

  async function deleteAccount() {
    if (!editingAccount) return;
    const id = editingAccount.id;
    if (!(await attempt('account_delete', { id })).ok) return;
    accounts = accounts.filter((a) => a.id !== id);
    accountsChanged();
    modalOpen = false;
  }

  async function runConnectionTest() {
    if (!canTest || testBusy) return;
    testReport = null;
    testError = '';
    testBusy = true;
    testOpen = true;
    const input = { ...accountInput(), name: newAccountName.trim() || 'test' };
    const id = editingAccount?.id ?? null;
    try {
      testReport = (await invokeStrict('account_test_connection', { id, input })) as TestReport;
    } catch (e) {
      testError = String(e);
      logClient('error', `connection test error: ${e}`);
    } finally {
      testBusy = false;
    }
  }

  /**
   * Same shared test modal as the IMAP test, but exercising the SMTP settings.
   */
  async function runSmtpTest() {
    if (!canTestSmtp || testBusy) return;
    testReport = null;
    testError = '';
    testBusy = true;
    testOpen = true;
    const input = { ...accountInput(), name: newAccountName.trim() || 'test' };
    const id = editingAccount?.id ?? null;
    try {
      testReport = (await invokeStrict('account_test_smtp', { id, input })) as TestReport;
    } catch (e) {
      testError = String(e);
      logClient('error', `SMTP test error: ${e}`);
    } finally {
      testBusy = false;
    }
  }

  /**
   * Esc: the menu, then a connection test's result, then the dialog. True when
   * something closed.
   */
  export function escape(): boolean {
    if (ctxMenu) ctxMenu = null;
    else if (testOpen) testOpen = false;
    else if (modalOpen) modalOpen = false;
    else return false;
    return true;
  }

  onMount(() => void load());
</script>

<div class="a-set-head">
  <h2>
    {context.t(
      'Mail accounts',
      'Comptes de courriel',
      'E-Mail-Konten',
      'Cuentas de correo',
      'メールアカウント',
    )}
  </h2>
  <button class="pane-add" type="button" onclick={openAccountModal}
    >{context.t(
      '+ Add account',
      '+ Ajouter un compte',
      '+ Konto hinzufügen',
      '+ Añadir cuenta',
      '+ アカウントを追加',
    )}</button
  >
</div>
{#if vault.status === 'locked'}
  <div class="locked-banner">
    <span
      >{context.t(
        'Locked - unlock to manage accounts.',
        'Verrouillé - déverrouillez pour gérer les comptes.',
        'Gesperrt - entsperre, um Konten zu verwalten.',
        'Bloqueado - desbloquea para gestionar las cuentas.',
        'ロック中：アカウントを管理するにはロックを解除してください。',
      )}</span
    >
    <button class="button" onclick={() => vault.openUnlock()}
      >{context.t('Unlock', 'Déverrouiller', 'Entsperren', 'Desbloquear', 'ロック解除')}</button
    >
  </div>
{/if}
<div class="a-field">
  {#if accounts.length === 0}
    <p class="a-empty">
      {context.t(
        'No accounts yet.',
        "Aucun compte pour l'instant.",
        'Noch keine Konten.',
        'Aún no hay cuentas.',
        'アカウントはまだありません。',
      )}
    </p>
  {:else}
    <ul class="account-list">
      {#each accounts as account (account.id)}
        <li
          ondblclick={() => openEditModal(account)}
          oncontextmenu={(e) => openCtxMenu(e, account)}
        >
          <span class="acct-name">{accountLabel(account)}</span>
          {#if aliasSummary(account)}
            <span class="acct-idents">({aliasSummary(account)})</span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>
<p class="a-help">
  {context.t(
    'Double-click an account (or right-click it) to edit it.',
    'Double-cliquez sur un compte (ou faites un clic droit) pour le modifier.',
    'Doppelklicke auf ein Konto (oder klicke mit der rechten Maustaste darauf), um es zu bearbeiten.',
    'Haz doble clic en una cuenta (o clic derecho) para editarla.',
    'アカウントをダブルクリック（または右クリック）すると編集できます。',
  )}
</p>
<!-- Main account: the send-from (an account OR one of its aliases) the compose
     window's "From" preselects - every account's identities, grouped by
     account. -->
{#if accounts.length > 0}
  <h2>
    {context.t(
      'Main account',
      'Compte principal',
      'Hauptkonto',
      'Cuenta principal',
      'メインアカウント',
    )}
  </h2>
  <p class="a-help">
    {context.t(
      'The address (an account or one of its aliases) preselected as the sender when composing a new message.',
      "L'adresse (un compte ou l'un de ses alias) choisie d'avance comme expéditeur d'un nouveau message.",
      'Die Adresse (ein Konto oder einer seiner Aliasse), die beim Verfassen einer neuen Nachricht als Absender vorausgewählt ist.',
      'La dirección (una cuenta o uno de sus alias) preseleccionada como remitente al redactar un nuevo mensaje.',
      '新規メッセージの作成時に差出人として最初に選ばれるアドレス（アカウントまたはそのエイリアスの1つ）です。',
    )}
  </p>
  <div class="a-field">
    <select
      class="a-input"
      bind:value={mainFrom}
      onchange={saveMainFrom}
      aria-label={context.t(
        'Main account',
        'Compte principal',
        'Hauptkonto',
        'Cuenta principal',
        'メインアカウント',
      )}
    >
      {#each accounts as account (account.id)}
        <optgroup label={account.name}>
          {#each account.identities as ident (ident.id)}
            <option value={`${account.id}:${ident.id}`}>{identityLabel(ident)}</option>
          {/each}
        </optgroup>
      {/each}
    </select>
  </div>
{/if}

{#if modalOpen}
  <!-- The account dialog (new or edit): a mid-size modal above the Settings
       one.
       The backdrop does NOT close it on a click (only ✕ / Esc / Save / Delete
       do). -->
  <SettingsDialog
    id="account-title"
    title={editingAccount
      ? context.t(
          'Edit account',
          'Modifier le compte',
          'Konto bearbeiten',
          'Editar cuenta',
          'アカウントを編集',
        )
      : context.t(
          'New account',
          'Nouveau compte',
          'Neues Konto',
          'Nueva cuenta',
          '新しいアカウント',
        )}
    onclose={() => (modalOpen = false)}
  >
    <div class="field">
      <label for="account-name"
        >{context.t(
          'Account name',
          'Nom du compte',
          'Kontoname',
          'Nombre de la cuenta',
          'アカウント名',
        )}</label
      >
      <input
        id="account-name"
        type="text"
        use:focusIfEmpty
        placeholder={context.t(
          'e.g. Work',
          'p. ex. Travail',
          'z. B. Arbeit',
          'p. ej. Trabajo',
          '例：仕事',
        )}
        bind:value={newAccountName}
        onkeydown={onEnterSave}
      />
    </div>
    <div class="field">
      <label for="account-auth"
        >{context.t(
          'Authentication method',
          "Méthode d'authentification",
          'Authentifizierungsmethode',
          'Método de autenticación',
          '認証方式',
        )}</label
      >
      <select id="account-auth" bind:value={newAccountAuth}>
        {#each AUTH_METHODS as method (method)}
          <option value={method}
            >{method === 'oauth2'
              ? 'OAuth2'
              : context.t(
                  'Normal password',
                  'Mot de passe normal',
                  'Normales Passwort',
                  'Contraseña normal',
                  '通常のパスワード',
                )}</option
          >
        {/each}
      </select>
    </div>
    <!-- Server / port / username apply to both methods. -->
    <div class="field-row">
      <div class="field grow">
        <label for="account-server"
          >{context.t(
            'IMAP server name',
            'Nom du serveur IMAP',
            'IMAP-Servername',
            'Nombre del servidor IMAP',
            'IMAPサーバー名',
          )}</label
        >
        <input
          id="account-server"
          type="text"
          bind:value={newAccountServer}
          onkeydown={onEnterSave}
        />
      </div>
      <div class="field port">
        <label for="account-port">{context.t('Port', 'Port', 'Port', 'Puerto', 'ポート')}</label>
        <input
          id="account-port"
          type="number"
          min="1"
          max="65535"
          bind:value={newAccountPort}
          onkeydown={onEnterSave}
        />
      </div>
    </div>
    <div class="field">
      <label for="account-user"
        >{context.t(
          'User name',
          "Nom d'utilisateur",
          'Benutzername',
          'Nombre de usuario',
          'ユーザー名',
        )}</label
      >
      <input id="account-user" type="text" bind:value={newAccountUser} onkeydown={onEnterSave} />
    </div>
    {#if newAccountAuth === 'password'}
      <div class="field">
        <label for="account-password"
          >{context.t('Password', 'Mot de passe', 'Passwort', 'Contraseña', 'パスワード')}</label
        >
        <input
          id="account-password"
          type="password"
          placeholder={editingAccount
            ? context.t(
                '(unchanged)',
                '(inchangé)',
                '(unverändert)',
                '(sin cambios)',
                '（変更なし）',
              )
            : ''}
          bind:value={newAccountPassword}
          onkeydown={onEnterSave}
        />
      </div>
    {:else}
      <p class="form-intro">
        {context.t(
          'From your Google Cloud OAuth 2.0 Client (Desktop app). Testing the connection opens your browser to authorize access.',
          "Depuis votre client OAuth 2.0 Google Cloud (application de bureau). Le test de connexion ouvre votre navigateur pour autoriser l'accès.",
          'Aus deinem Google-Cloud-OAuth-2.0-Client (Desktop-App). Beim Testen der Verbindung öffnet sich dein Browser, um den Zugriff zu autorisieren.',
          'De tu cliente OAuth 2.0 de Google Cloud (app de escritorio). Al probar la conexión se abre tu navegador para autorizar el acceso.',
          'Google CloudのOAuth 2.0クライアント（デスクトップアプリ）の情報です。接続をテストするとブラウザーが開き、アクセスを承認できます。',
        )}
      </p>
      <div class="field">
        <label for="account-client-id"
          >{context.t(
            'OAuth client ID',
            'Identifiant client OAuth',
            'OAuth-Client-ID',
            'ID de cliente OAuth',
            'OAuthクライアントID',
          )}</label
        >
        <input
          id="account-client-id"
          type="text"
          bind:value={newAccountClientId}
          onkeydown={onEnterSave}
        />
      </div>
      <div class="field">
        <label for="account-client-secret"
          >{context.t(
            'OAuth client secret',
            'Secret client OAuth',
            'OAuth-Client-Geheimnis',
            'Secreto de cliente OAuth',
            'OAuthクライアントシークレット',
          )}</label
        >
        <input
          id="account-client-secret"
          type="password"
          placeholder={editingAccount
            ? context.t(
                '(unchanged)',
                '(inchangé)',
                '(unverändert)',
                '(sin cambios)',
                '（変更なし）',
              )
            : ''}
          bind:value={newAccountClientSecret}
          onkeydown={onEnterSave}
        />
      </div>
    {/if}
    <!-- Test IMAP: ends the first (incoming) section, same style as the
         Test SMTP button below. -->
    <button
      class="button btn-secondary inline-test"
      disabled={!canTest}
      onclick={() => void runConnectionTest()}
      >{context.t('Test IMAP', 'Tester IMAP', 'IMAP testen', 'Probar IMAP', 'IMAPをテスト')}</button
    >
    <!-- SMTP (outgoing). Only the server + port are SMTP-specific; the auth
         method, user name and secret are shared with the IMAP fields above
         (one login for both is the usual setup). -->
    <div class="field smtp-block">
      <span class="smtp-title"
        >{context.t(
          'SMTP (outgoing)',
          'SMTP (envoi)',
          'SMTP (ausgehend)',
          'SMTP (salida)',
          'SMTP（送信）',
        )}</span
      >
      <p class="form-intro">
        {context.t(
          'Server for sending mail. The user name, authentication method and secret above are reused - only the server and port differ.',
          "Le serveur d'envoi du courrier. Le nom d'utilisateur, la méthode d'authentification et le secret ci-dessus sont réutilisés - seuls le serveur et le port diffèrent.",
          'Server zum Senden von E-Mails. Benutzername, Authentifizierungsmethode und Passwort bzw. Geheimnis von oben werden wiederverwendet - nur Server und Port sind anders.',
          'Servidor para enviar correo. Se reutilizan el nombre de usuario, el método de autenticación y el secreto de arriba - solo cambian el servidor y el puerto.',
          'メール送信用のサーバーです。上のユーザー名、認証方式、シークレットがそのまま使われます：異なるのはサーバーとポートだけです。',
        )}
      </p>
      <div class="field-row">
        <div class="field grow">
          <label for="account-smtp-server"
            >{context.t(
              'SMTP server name',
              'Nom du serveur SMTP',
              'SMTP-Servername',
              'Nombre del servidor SMTP',
              'SMTPサーバー名',
            )}</label
          >
          <input
            id="account-smtp-server"
            type="text"
            bind:value={newAccountSmtpServer}
            onkeydown={onEnterSave}
          />
        </div>
        <div class="field port">
          <label for="account-smtp-port"
            >{context.t('Port', 'Port', 'Port', 'Puerto', 'ポート')}</label
          >
          <input
            id="account-smtp-port"
            type="number"
            min="1"
            max="65535"
            bind:value={newAccountSmtpPort}
            onkeydown={onEnterSave}
          />
        </div>
      </div>
      <button
        class="button btn-secondary inline-test"
        disabled={!canTestSmtp}
        onclick={() => void runSmtpTest()}
        >{context.t(
          'Test SMTP',
          'Tester SMTP',
          'SMTP testen',
          'Probar SMTP',
          'SMTPをテスト',
        )}</button
      >
    </div>
    <!-- Auto-sync: whether the periodic background poll includes this account.
         Off = the account is only refreshed by an explicit "Update". -->
    <div class="field-check a-toggle-row">
      <div class="a-toggle-text">
        <span class="a-toggle-label"
          >{context.t(
            'Include in automatic sync',
            'Inclure dans la synchronisation automatique',
            'In die automatische Synchronisierung einbeziehen',
            'Incluir en la sincronización automática',
            '自動同期に含める',
          )}</span
        >
        <p class="form-intro">
          {context.t(
            "When off, this account is refreshed only by an explicit Update (the folder menu's per-account option, or the Update button).",
            "Désactivé, ce compte n'est rafraîchi que par une mise à jour explicite (l'option par compte du menu des dossiers, ou le bouton Mettre à jour).",
            'Wenn aus, wird dieses Konto nur auf ausdrücklichen Befehl aktualisiert (über die Option pro Konto im Ordnermenü oder die Schaltfläche „Aktualisieren“).',
            'Si está desactivado, esta cuenta solo se actualiza cuando lo pides (con la opción de esta cuenta en el menú de carpetas o con el botón Actualizar).',
            'オフにすると、このアカウントは明示的に更新したとき（フォルダーメニューのアカウントごとのオプション、または「更新」ボタン）だけ更新されます。',
          )}
        </p>
      </div>
      <label class="switch">
        <input type="checkbox" bind:checked={newAccountAutoSync} />
        <span class="switch-track"></span>
      </label>
    </div>
    <!-- Identities: the addresses this account may send from. Aliases of a
         mailbox belong here, NOT as extra accounts - one account = one
         connection that syncs, so aliases can't duplicate messages. -->
    <div class="field ident-block">
      <span class="ident-title"
        >{context.t(
          'Send-from addresses',
          "Adresses d'envoi",
          'Absenderadressen',
          'Direcciones de envío',
          '送信元アドレス',
        )}</span
      >
      <p class="form-intro">
        {context.t(
          'Aliases of this mailbox go here, not as separate accounts: only accounts fetch mail, so aliases never duplicate messages. The selected one is the default when composing.',
          "Les alias de cette boîte vont ici, pas comme comptes séparés : seuls les comptes relèvent le courrier, donc les alias ne dupliquent jamais de messages. Celle cochée est l'adresse par défaut à la rédaction.",
          'Aliasse dieses Postfachs gehören hierher, nicht als eigene Konten: Nur Konten rufen E-Mails ab, daher verdoppeln Aliasse nie Nachrichten. Die ausgewählte Adresse ist beim Verfassen der Standard.',
          'Los alias de este buzón van aquí, no como cuentas separadas: solo las cuentas descargan correo, así que los alias nunca duplican mensajes. El seleccionado es el predeterminado al redactar.',
          'このメールボックスのエイリアスは、別のアカウントとしてではなくここに追加します：メールを取得するのはアカウントだけなので、エイリアスでメッセージが重複することはありません。選択したアドレスがメッセージ作成時の既定になります。',
        )}
      </p>
      {#if newIdentities.length === 0}
        <p class="ident-empty">
          {context.t(
            'None yet - the user name above will be used.',
            "Aucune pour l'instant - le nom d'utilisateur ci-dessus sera utilisé.",
            'Noch keine - der Benutzername oben wird verwendet.',
            'Ninguna todavía - se usará el nombre de usuario de arriba.',
            'まだありません：上のユーザー名が使われます。',
          )}
        </p>
      {:else}
        <ul class="ident-list">
          {#each newIdentities as ident (ident.key)}
            <li>
              <input
                type="radio"
                name="ident-default"
                checked={ident.isDefault}
                use:tip={context.t(
                  'Use as the default sending address',
                  "Utiliser comme adresse d'envoi par défaut",
                  'Als Standard-Absenderadresse verwenden',
                  'Usar como dirección de envío predeterminada',
                  '既定の送信元アドレスにする',
                )}
                aria-label={context.t(
                  'Use as the default sending address',
                  "Utiliser comme adresse d'envoi par défaut",
                  'Als Standard-Absenderadresse verwenden',
                  'Usar como dirección de envío predeterminada',
                  '既定の送信元アドレスにする',
                )}
                onchange={() => setDefaultIdentity(ident.key)}
              />
              <span class="ident-email">{ident.email}</span>
              <span class="ident-name">{ident.displayName}</span>
              <button
                class="ident-remove"
                use:tip={context.t(
                  'Remove this address',
                  'Retirer cette adresse',
                  'Diese Adresse entfernen',
                  'Quitar esta dirección',
                  'このアドレスを削除',
                )}
                aria-label={context.t(
                  'Remove this address',
                  'Retirer cette adresse',
                  'Diese Adresse entfernen',
                  'Quitar esta dirección',
                  'このアドレスを削除',
                )}
                onclick={() => removeIdentity(ident.key)}>✕</button
              >
            </li>
          {/each}
        </ul>
      {/if}
      <div class="ident-add">
        <input
          type="text"
          placeholder={context.t(
            'alias@example.com',
            'alias@example.com',
            'alias@example.com',
            'alias@example.com',
            'alias@example.com',
          )}
          bind:value={newIdentEmail}
          onkeydown={onEnterAddIdentity}
        />
        <input
          type="text"
          placeholder={context.t(
            'Display name (optional)',
            'Nom affiché (facultatif)',
            'Anzeigename (optional)',
            'Nombre para mostrar (opcional)',
            '表示名（任意）',
          )}
          bind:value={newIdentName}
          onkeydown={onEnterAddIdentity}
        />
        <button class="button btn-secondary" disabled={!newIdentEmail.trim()} onclick={addIdentity}
          >{context.t('Add', 'Ajouter', 'Hinzufügen', 'Añadir', '追加')}</button
        >
      </div>
    </div>
    {#snippet footer()}
      {#if editingAccount && confirmingDelete}
        <!-- Confirm step: the footer swaps to the question + Delete/Cancel. -->
        <span class="confirm-text"
          >{context.t(
            'Delete this account?',
            'Supprimer ce compte?',
            'Dieses Konto löschen?',
            '¿Eliminar esta cuenta?',
            'このアカウントを削除しますか？',
          )}</span
        >
        <button class="button btn-danger" onclick={() => void deleteAccount()}
          >{context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}</button
        >
        <button class="button btn-secondary" onclick={() => (confirmingDelete = false)}
          >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button
        >
      {:else}
        {#if editingAccount}
          <button class="button btn-danger delete" onclick={() => (confirmingDelete = true)}
            >{context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}</button
          >
        {/if}
        <button class="button" disabled={!canSave} onclick={() => void saveAccount()}
          >{context.t('Save', 'Enregistrer', 'Speichern', 'Guardar', '保存')}</button
        >
      {/if}
    {/snippet}
  </SettingsDialog>
{/if}

{#if ctxMenu}
  <!-- Right-click menu on an account row. The invisible backdrop catches the
       next click (or another right-click) anywhere and dismisses it. -->
  <ContextMenu x={ctxMenu.x} y={ctxMenu.y} layer="settings" onclose={() => (ctxMenu = null)}>
    <button
      role="menuitem"
      onclick={() => {
        const m = ctxMenu;
        ctxMenu = null;
        if (m) openEditModal(m.account);
      }}>{context.t('Edit', 'Modifier', 'Bearbeiten', 'Editar', '編集')}</button
    >
  </ContextMenu>
{/if}

{#if testOpen}
  <!-- The connection-test result (IMAP or SMTP), above the account dialog it is
       launched from. The backdrop does NOT close it on a click (only ✕ / Esc /
       Close do). -->
  <SettingsDialog
    id="test-title"
    title={context.t(
      'Connection test',
      'Test de connexion',
      'Verbindungstest',
      'Prueba de conexión',
      '接続テスト',
    )}
    layer="all"
    onclose={() => (testOpen = false)}
  >
    {#if testBusy}
      <div class="test-running">
        <span class="spinner" aria-hidden="true"></span>
        <span
          >{context.t(
            'Testing connection…',
            'Test de la connexion…',
            'Verbindung wird getestet…',
            'Probando la conexión…',
            '接続をテスト中…',
          )}</span
        >
      </div>
    {:else if testError}
      <p class="test-summary fail">
        {context.t(
          'Connection failed',
          'Échec de la connexion',
          'Verbindung fehlgeschlagen',
          'Error de conexión',
          '接続に失敗しました',
        )}
      </p>
      <p class="form-error">{testError}</p>
    {:else if testReport}
      <p class="test-summary" class:ok={testReport.ok} class:fail={!testReport.ok}>
        {testReport.ok
          ? context.t(
              'Connection successful',
              'Connexion réussie',
              'Verbindung erfolgreich',
              'Conexión correcta',
              '接続に成功しました',
            )
          : context.t(
              'Connection failed',
              'Échec de la connexion',
              'Verbindung fehlgeschlagen',
              'Error de conexión',
              '接続に失敗しました',
            )}
      </p>
      {#if testReport.tier}
        <div class="test-tier" data-tier={testReport.tier.tier}>
          <span class="test-tier-heading"
            >{context.t(
              'Detected sync tier',
              'Niveau de synchronisation détecté',
              'Erkannte Synchronisierungsstufe',
              'Nivel de sincronización detectado',
              '検出された同期レベル',
            )}</span
          >
          <span class="test-tier-name">{testReport.tier.label}</span>
          <span class="test-tier-detail">{testReport.tier.detail}</span>
          <span class="test-tier-detail"
            >{testReport.tier.listStatus
              ? context.t(
                  'LIST-STATUS: yes · cheap per-folder poll available',
                  'LIST-STATUS : oui · vérification économique par dossier disponible',
                  'LIST-STATUS: ja · günstige Abfrage pro Ordner verfügbar',
                  'LIST-STATUS: sí · consulta ligera por carpeta disponible',
                  'LIST-STATUS：はい（フォルダーごとの軽量なポーリングが可能）',
                )
              : context.t(
                  'LIST-STATUS: no · folders polled individually',
                  'LIST-STATUS : non · dossiers vérifiés un à un',
                  'LIST-STATUS: nein · Ordner werden einzeln abgefragt',
                  'LIST-STATUS: no · carpetas consultadas una a una',
                  'LIST-STATUS：いいえ（フォルダーを個別にポーリング）',
                )}</span
          >
        </div>
      {/if}
      <ul class="test-steps">
        {#each testReport.steps as s, i (i)}
          <li class:ok={s.ok} class:fail={!s.ok}>
            <span class="test-mark" aria-hidden="true">{s.ok ? '✓' : '✗'}</span>
            <span class="test-step-body">
              <span class="test-step-label">{s.label}</span>
              {#if s.detail}
                <span class="test-step-detail">{s.detail}</span>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
    {#snippet footer()}
      <button class="button" onclick={() => (testOpen = false)}
        >{context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}</button
      >
    {/snippet}
  </SettingsDialog>
{/if}

<style lang="scss">
  // The account dialog's own form pieces (the dialog itself, its fields and
  // footer:
  // SettingsDialog.svelte). One class more than SettingsDialog's `.field`,
  // which some share an element with.
  :global(.modal-dialog .modal-form) {
    // SMTP (outgoing) section: its own server + port, then a Test SMTP button.
    // Set off from the IMAP fields above with a top rule, like the identities
    // block below it.
    .smtp-block {
      gap: 6px;
      margin-top: 4px;
      padding-top: 10px;
      border-top: 1px solid var(--color-border);
    }

    .smtp-title {
      font-size: 0.85rem;
      font-weight: 600;
      color: var(--color-text);
    }

    // The per-section "Test IMAP" / "Test SMTP" buttons: left-aligned, at the
    // end of their section.
    .inline-test {
      align-self: flex-start;
      margin-top: 2px;
    }

    // Auto-sync toggle row: the label + its hint on the left, the switch on the
    // right. Set off with a top rule like the SMTP / identities sections around
    // it.
    .field-check {
      margin-top: 4px;
      padding-top: 10px;
      border-top: 1px solid var(--color-border);
    }

    // Identities editor (account dialog): a compact list of send-from
    // addresses with a radio for the default, plus a two-input add row.
    .ident-block {
      gap: 6px;
      margin-top: 4px;
      padding-top: 10px;
      border-top: 1px solid var(--color-border);
    }

    .ident-title {
      font-size: 0.8rem;
      color: var(--color-text-muted);
    }

    .ident-empty {
      margin: 0;
      font-size: 0.8rem;
      color: var(--color-text-muted);
    }

    .ident-list {
      margin: 0;
      padding: 0;
      list-style: none;

      li {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 0.25rem 0;
        font-size: 0.82rem;
      }

      input[type='radio'] {
        width: auto;
        flex: none;
        margin: 0;
      }
    }

    .ident-email {
      flex: none;
    }

    .ident-name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--color-text-muted);
    }

    .ident-remove {
      flex: none;
      padding: 0 4px;
      background: transparent;
      border: 0;
      color: var(--color-text-muted);
      font-size: 0.8rem;
      line-height: 1;

      &:hover {
        color: var(--color-error);
      }
    }

    .ident-add {
      display: flex;
      gap: 6px;

      .button {
        flex: none;
        padding: 0.25rem 0.7rem;
        font-size: 0.8rem;
      }
    }
  }

  // Connection-test result modal body.
  .test-running {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 0.85rem;
    color: var(--color-text-muted);
  }

  .spinner {
    width: 16px;
    height: 16px;
    border: 2px solid var(--color-border-strong);
    border-top-color: var(--color-accent);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .test-summary {
    margin: 0 0 4px;
    font-size: 0.9rem;
    font-weight: 600;

    &.ok {
      color: var(--color-success);
    }
    &.fail {
      color: var(--color-error);
    }
  }

  // Detected sync tier: a highlighted block above the raw step list. A left
  // accent bar keyed to the tier (1 best .. 3 baseline).
  .test-tier {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-bottom: 12px;
    padding: 8px 12px;
    background: var(--color-surface-alt);
    border-radius: 6px;
    border-left: 3px solid var(--color-accent);

    &[data-tier='1'] {
      border-left-color: var(--color-success);
    }
    &[data-tier='2'] {
      border-left-color: var(--color-accent);
    }
    &[data-tier='3'] {
      border-left-color: var(--color-warning);
    }

    .test-tier-heading {
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--color-text-muted);
    }

    .test-tier-name {
      font-size: 0.9rem;
      font-weight: 600;
      color: var(--color-heading);
    }

    .test-tier-detail {
      font-size: 0.78rem;
      line-height: 1.4;
      color: var(--color-text-muted);
    }
  }

  .test-steps {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;

    li {
      display: flex;
      gap: 8px;
    }

    .test-mark {
      flex: none;
      font-weight: 700;
      line-height: 1.3;
    }
    li.ok .test-mark {
      color: var(--color-success);
    }
    li.fail .test-mark {
      color: var(--color-error);
    }

    .test-step-body {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .test-step-label {
      font-size: 0.85rem;
      color: var(--color-text);
    }

    // Server messages / capability lists: wrap and stay readable, monospace.
    .test-step-detail {
      font-family: var(--font-mono);
      font-size: 0.76rem;
      color: var(--color-text-muted);
      overflow-wrap: anywhere;
    }
  }
</style>
