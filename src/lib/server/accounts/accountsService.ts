// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// accountsService.ts - mail accounts: validation, the sealed secrets, the
// credentials a connection needs, and the "Test IMAP" / "Test SMTP" buttons of
// the account dialog.
//
// Secrets are only ever SENT by the UI (plaintext in AccountInput, sealed here
// with the vault key), never returned. An oauth2 account's secret is ONE sealed
// JSON blob {clientSecret, refreshToken}.
//==============================================================================

import type { ContextServer } from '../context';
import { runInTransaction } from '../dbUtils';
import { logError, logInfo, logWarn } from '../log';
import { seal, unseal } from '../vault/vault';
import { connectionTest, type Auth, type TestReport } from '../mail/imapClient';
import { smtpConnectionTest } from '../mail/smtpClient';
import { authorize, refresh, OAuthInvalidGrant } from '../mail/oauth';
import {
  deleteAccount,
  getAccount,
  getAccountSecrets,
  insertAccount,
  listAccounts,
  setEncOauth,
  updateAccount,
  type Account,
  type AccountInput,
} from './accountsRepository';

interface OAuthSecret {
  clientSecret: string;
  refreshToken: string;
}

/**
 * Trim + validate an AccountInput (create needs the secret; update may leave it
 * blank = keep).
 */
function cleanAccountInput(context: ContextServer, raw: any, creating: boolean): AccountInput {
  const s = (v: unknown) => String(v ?? '').trim();
  const input: AccountInput = {
    name: s(raw?.name),
    authMethod: s(raw?.authMethod) || 'password',
    server: s(raw?.server),
    port: Number(raw?.port),
    username: s(raw?.username),
    smtpServer: s(raw?.smtpServer),
    smtpPort: Number(raw?.smtpPort ?? 465) || 465,
    password: raw?.password ? String(raw.password) : null,
    oauthClientId: s(raw?.oauthClientId),
    oauthClientSecret: raw?.oauthClientSecret ? String(raw.oauthClientSecret) : null,
    autoSync: raw?.autoSync !== false,
    identities: Array.isArray(raw?.identities) ? raw.identities : [],
  };
  const t = context.t.bind(context);
  if (!input.name)
    throw new Error(
      t(
        'The account name is empty.',
        'Le nom du compte est vide.',
        'Der Kontoname ist leer.',
        'El nombre de la cuenta está vacío.',
        'アカウント名が入力されていません。',
      ),
    );
  if (!input.server)
    throw new Error(
      t(
        'The server name is empty.',
        'Le nom du serveur est vide.',
        'Der Servername ist leer.',
        'El nombre del servidor está vacío.',
        'サーバー名が入力されていません。',
      ),
    );
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new Error(
      t(
        `Invalid port: ${raw?.port}`,
        `Port invalide : ${raw?.port}`,
        `Ungültiger Port: ${raw?.port}`,
        `Puerto no válido: ${raw?.port}`,
        `無効なポート：${raw?.port}`,
      ),
    );
  }
  if (!input.username)
    throw new Error(
      t(
        'The user name is empty.',
        "Le nom d'utilisateur est vide.",
        'Der Benutzername ist leer.',
        'El nombre de usuario está vacío.',
        'ユーザー名が入力されていません。',
      ),
    );
  if (input.authMethod === 'password') {
    if (creating && !input.password) {
      throw new Error(
        t(
          'The password is empty.',
          'Le mot de passe est vide.',
          'Das Passwort ist leer.',
          'La contraseña está vacía.',
          'パスワードが入力されていません。',
        ),
      );
    }
  } else if (input.authMethod === 'oauth2') {
    if (!input.oauthClientId) {
      throw new Error(
        t(
          'The OAuth client ID is empty.',
          "L'identifiant client OAuth est vide.",
          'Die OAuth-Client-ID ist leer.',
          'El ID de cliente OAuth está vacío.',
          'OAuthクライアントIDが入力されていません。',
        ),
      );
    }
    if (creating && !input.oauthClientSecret) {
      throw new Error(
        t(
          'The OAuth client secret is empty.',
          'Le secret client OAuth est vide.',
          'Das OAuth-Client-Geheimnis ist leer.',
          'El secreto de cliente OAuth está vacío.',
          'OAuthクライアントシークレットが入力されていません。',
        ),
      );
    }
  } else {
    throw new Error(
      t(
        `Unknown sign-in method: ${input.authMethod}`,
        `Méthode de connexion inconnue : ${input.authMethod}`,
        `Unbekannte Anmeldemethode: ${input.authMethod}`,
        `Método de inicio de sesión desconocido: ${input.authMethod}`,
        `不明なサインイン方式：${input.authMethod}`,
      ),
    );
  }
  return input;
}

function sealOauth(context: ContextServer, clientSecret: string, refreshToken: string): string {
  return seal(context, JSON.stringify({ clientSecret, refreshToken }));
}

function openOauth(context: ContextServer, enc: string): OAuthSecret {
  if (!enc) return { clientSecret: '', refreshToken: '' };
  const j = JSON.parse(unseal(context, enc));
  return { clientSecret: String(j.clientSecret ?? ''), refreshToken: String(j.refreshToken ?? '') };
}

export function accountsList(context: ContextServer): Promise<Account[]> {
  return listAccounts(context);
}

export async function accountCreate(context: ContextServer, raw: any): Promise<Account> {
  const input = cleanAccountInput(context, raw, true);
  // Seal before touching the DB: a locked vault fails here and nothing is
  // written.
  const encPassword = input.authMethod === 'password' ? seal(context, input.password ?? '') : '';
  const encOauth =
    input.authMethod === 'oauth2' ? sealOauth(context, input.oauthClientSecret ?? '', '') : '';
  const account = await runInTransaction(context, (ctx) =>
    insertAccount(ctx, input, encPassword, encOauth),
  );
  logInfo(
    'accounts',
    `created #${account.id} "${account.name}" (${input.authMethod}, ${input.server}:${input.port})`,
  );
  return account;
}

export async function accountUpdate(
  context: ContextServer,
  id: number,
  raw: any,
): Promise<Account> {
  const input = cleanAccountInput(context, raw, false);
  // Only a changed secret needs the vault; editing the other fields works while
  // it is locked.
  let encPassword: string | null = null;
  let encOauth: string | null = null;
  if (input.authMethod === 'password') {
    if (input.password) encPassword = seal(context, input.password);
  } else if (input.oauthClientSecret) {
    // A new client secret: re-seal, keeping the stored refresh token.
    const stored = (await getAccountSecrets(context, id))?.encOauth ?? '';
    encOauth = sealOauth(context, input.oauthClientSecret, openOauth(context, stored).refreshToken);
  }
  const account = await runInTransaction(context, (ctx) =>
    updateAccount(ctx, id, input, encPassword, encOauth),
  );
  logInfo(
    'accounts',
    `updated #${id} "${account.name}"${encPassword || encOauth ? ' (secret changed)' : ''}`,
  );
  return account;
}

export async function accountDelete(context: ContextServer, id: number): Promise<void> {
  await runInTransaction(context, (ctx) => deleteAccount(ctx, id));
  logInfo('accounts', `deleted #${id}`);
}

/**
 * An account's credentials, decrypted from the vault before any network call.
 */
export type Creds =
  | { kind: 'password'; password: string }
  | { kind: 'oauth'; clientId: string; clientSecret: string; refreshToken: string };

export async function accountCreds(context: ContextServer, account: Account): Promise<Creds> {
  const secrets = await getAccountSecrets(context, account.id);
  if (!secrets)
    throw new Error(
      context.t(
        'That account no longer exists.',
        "Ce compte n'existe plus.",
        'Dieses Konto existiert nicht mehr.',
        'Esa cuenta ya no existe.',
        'そのアカウントはもう存在しません。',
      ),
    );
  if (account.authMethod === 'oauth2') {
    const s = openOauth(context, secrets.encOauth);
    if (!s.refreshToken) {
      throw new Error(
        context.t(
          'This account has never been authorized - run "Test IMAP" once.',
          "Ce compte n'a jamais été autorisé - lancez « Tester IMAP » une fois.",
          'Dieses Konto wurde nie autorisiert - führe einmal „IMAP testen“ aus.',
          'Esta cuenta nunca se ha autorizado - ejecuta “Probar IMAP” una vez.',
          'このアカウントはまだ一度も承認されていません：「IMAPをテスト」を一度実行してください。',
        ),
      );
    }
    return {
      kind: 'oauth',
      clientId: account.oauthClientId,
      clientSecret: s.clientSecret,
      refreshToken: s.refreshToken,
    };
  }
  if (!secrets.encPassword) {
    throw new Error(
      context.t(
        'This account has no stored password.',
        "Ce compte n'a aucun mot de passe enregistré.",
        'Für dieses Konto ist kein Passwort gespeichert.',
        'Esta cuenta no tiene ninguna contraseña guardada.',
        'このアカウントにはパスワードが保存されていません。',
      ),
    );
  }
  return { kind: 'password', password: unseal(context, secrets.encPassword) };
}

/**
 * OAuth access tokens, reused for 45 minutes (they live an hour), keyed by
 * account id - so opening messages does not re-hit Google's token endpoint
 * every time. Memory only.
 */
const TOKEN_TTL_MS = 45 * 60 * 1000;
const tokenCache = new Map<number, { token: string; expiresAt: number }>();

/**
 * Credentials -> an IMAP / SMTP auth. A rejected refresh token is NOT
 * re-authorized here: a background sync must never pop a browser open; the
 * account is reported as needing the test again.
 */
export async function authFor(
  context: ContextServer,
  accountId: number,
  creds: Creds,
): Promise<Auth> {
  if (creds.kind === 'password') return { kind: 'password', password: creds.password };
  const cached = tokenCache.get(accountId);
  if (cached && cached.expiresAt > Date.now()) return { kind: 'xoauth2', token: cached.token };
  try {
    const t = await refresh(creds.clientId, creds.clientSecret, creds.refreshToken, context);
    tokenCache.set(accountId, { token: t.accessToken, expiresAt: Date.now() + TOKEN_TTL_MS });
    return { kind: 'xoauth2', token: t.accessToken };
  } catch (e) {
    if (e instanceof OAuthInvalidGrant) {
      throw new Error(
        context.t(
          'The stored authorization was rejected - run "Test IMAP" on this account to authorize it again.',
          "L'autorisation enregistrée a été refusée - lancez « Tester IMAP » sur ce compte pour l'autoriser de nouveau.",
          'Die gespeicherte Autorisierung wurde abgelehnt - führe für dieses Konto „IMAP testen“ aus, um es erneut zu autorisieren.',
          'Se rechazó la autorización guardada - ejecuta “Probar IMAP” en esta cuenta para volver a autorizarla.',
          '保存された承認が拒否されました：このアカウントで「IMAPをテスト」を実行して、もう一度承認してください。',
        ),
        { cause: e },
      );
    }
    throw e;
  }
}

/**
 * The account's server settings, validated once.
 */
export function serverOf(context: ContextServer, account: Account): [string, number, string] {
  const host = account.server.trim();
  if (!host)
    throw new Error(
      context.t(
        'This account has no server name.',
        "Ce compte n'a pas de nom de serveur.",
        'Dieses Konto hat keinen Servernamen.',
        'Esta cuenta no tiene nombre de servidor.',
        'このアカウントにはサーバー名がありません。',
      ),
    );
  const user = account.username.trim();
  if (!user)
    throw new Error(
      context.t(
        'This account has no user name.',
        "Ce compte n'a pas de nom d'utilisateur.",
        'Dieses Konto hat keinen Benutzernamen.',
        'Esta cuenta no tiene nombre de usuario.',
        'このアカウントにはユーザー名がありません。',
      ),
    );
  return [host, account.port, user];
}

export async function accountOrThrow(context: ContextServer, id: number): Promise<Account> {
  const a = await getAccount(context, id);
  if (!a)
    throw new Error(
      context.t(
        'That account no longer exists.',
        "Ce compte n'existe plus.",
        'Dieses Konto existiert nicht mehr.',
        'Esa cuenta ya no existe.',
        'そのアカウントはもう存在しません。',
      ),
    );
  return a;
}

// --- connection tests --------------------------------------------------------

/**
 * The password to test with: the typed one, else the stored one (editing an
 * existing account).
 */
async function testPassword(
  context: ContextServer,
  id: number | null,
  input: AccountInput,
): Promise<string> {
  if (input.password) return input.password;
  if (id === null)
    throw new Error(
      context.t(
        'No password to test with.',
        'Aucun mot de passe à tester.',
        'Kein Passwort zum Testen vorhanden.',
        'No hay contraseña para probar.',
        'テストに使うパスワードがありません。',
      ),
    );
  const enc = (await getAccountSecrets(context, id))?.encPassword ?? '';
  if (!enc)
    throw new Error(
      context.t(
        'This account has no stored password.',
        "Ce compte n'a aucun mot de passe enregistré.",
        'Für dieses Konto ist kein Passwort gespeichert.',
        'Esta cuenta no tiene ninguna contraseña guardada.',
        'このアカウントにはパスワードが保存されていません。',
      ),
    );
  return unseal(context, enc);
}

/**
 * The oauth2 client secret (typed, else stored) + the stored refresh token.
 */
async function testOauth(
  context: ContextServer,
  id: number | null,
  input: AccountInput,
): Promise<OAuthSecret> {
  const stored =
    id === null
      ? { clientSecret: '', refreshToken: '' }
      : openOauth(context, (await getAccountSecrets(context, id))?.encOauth ?? '');
  const clientSecret = input.oauthClientSecret || stored.clientSecret;
  if (!clientSecret)
    throw new Error(
      context.t(
        'The OAuth client secret is empty.',
        'Le secret client OAuth est vide.',
        'Das OAuth-Client-Geheimnis ist leer.',
        'El secreto de cliente OAuth está vacío.',
        'OAuthクライアントシークレットが入力されていません。',
      ),
    );
  return { clientSecret, refreshToken: stored.refreshToken };
}

function logReport(kind: string, report: TestReport) {
  if (report.ok) logInfo(kind, `${kind.toUpperCase()} test: success`);
  else {
    const s = report.steps.find((x) => !x.ok);
    logError(
      kind,
      `${kind.toUpperCase()} test failed - ${s ? `${s.label}: ${s.detail}` : 'unknown'}`,
    );
  }
}

/**
 * The OAuth step of a connection test's report (the browser authorization or a
 * token refresh).
 */
const authorizeLabel = (context: ContextServer) =>
  context.t(
    'Authorize (OAuth2)',
    'Autorisation (OAuth2)',
    'Autorisieren (OAuth2)',
    'Autorizar (OAuth2)',
    '承認（OAuth2）',
  );
const refreshedDetail = (context: ContextServer) =>
  context.t(
    'refreshed access token from stored authorization',
    "jeton d'accès renouvelé à partir de l'autorisation enregistrée",
    'Zugriffstoken aus gespeicherter Autorisierung erneuert',
    'token de acceso renovado a partir de la autorización guardada',
    '保存された承認からアクセストークンを更新しました',
  );

/**
 * Test the dialog's IMAP settings. For oauth2: a silent refresh with the stored
 * authorization, or the interactive browser authorization; a fresh refresh
 * token is stored (saved accounts only).
 */
export async function accountTestConnection(
  context: ContextServer,
  id: number | null,
  raw: any,
): Promise<TestReport> {
  const input = cleanAccountInput(context, { ...raw, name: raw?.name || 'test' }, false);
  const { server: host, port, username: user } = input;
  if (input.authMethod === 'password') {
    const password = await testPassword(context, id, input);
    logInfo('imap', `connection test (password) -> ${host}:${port} as ${user}`);
    const report = await connectionTest(host, port, user, { kind: 'password', password }, context);
    logReport('imap', report);
    return report;
  }
  const secret = await testOauth(context, id, input);
  logInfo('imap', `connection test (oauth2) -> ${host}:${port} as ${user}`);
  let deadRefresh = false;
  let interactive = false;
  let tokens: { accessToken: string; refreshToken: string | null };
  try {
    if (secret.refreshToken) {
      try {
        tokens = await refresh(
          input.oauthClientId,
          secret.clientSecret,
          secret.refreshToken,
          context,
        );
      } catch (e) {
        if (!(e instanceof OAuthInvalidGrant)) throw e;
        logWarn('oauth', 'stored authorization rejected, re-authorizing');
        deadRefresh = true;
        interactive = true;
        tokens = await authorize(input.oauthClientId, secret.clientSecret, user, context);
      }
    } else {
      interactive = true;
      tokens = await authorize(input.oauthClientId, secret.clientSecret, user, context);
    }
  } catch (e: any) {
    // The re-authorization failed too: wipe the rejected token so the next test
    // opens the browser.
    if (deadRefresh && id !== null) {
      await setEncOauth(context, id, sealOauth(context, secret.clientSecret, ''));
      logInfo('imap', `cleared the expired refresh token of account #${id}`);
    }
    const report: TestReport = {
      ok: false,
      steps: [{ label: authorizeLabel(context), ok: false, detail: String(e?.message ?? e) }],
      tier: null,
    };
    logReport('imap', report);
    return report;
  }
  const report = await connectionTest(
    host,
    port,
    user,
    { kind: 'xoauth2', token: tokens.accessToken },
    context,
  );
  report.steps.unshift({
    label: authorizeLabel(context),
    ok: true,
    detail: !interactive
      ? refreshedDetail(context)
      : deadRefresh
        ? context.t(
            'stored authorization expired - browser authorization complete',
            "l'autorisation enregistrée avait expiré - autorisation dans le navigateur terminée",
            'gespeicherte Autorisierung abgelaufen - Autorisierung im Browser abgeschlossen',
            'la autorización guardada había caducado - autorización en el navegador completada',
            '保存された承認の期限が切れました：ブラウザーでの承認が完了しました',
          )
        : context.t(
            'browser authorization complete',
            'autorisation dans le navigateur terminée',
            'Autorisierung im Browser abgeschlossen',
            'autorización en el navegador completada',
            'ブラウザーでの承認が完了しました',
          ),
  });
  if (id !== null && tokens.refreshToken) {
    await setEncOauth(context, id, sealOauth(context, secret.clientSecret, tokens.refreshToken));
    logInfo('imap', `stored refresh token for account #${id}`);
  }
  logReport('imap', report);
  return report;
}

/**
 * Test the dialog's SMTP settings (shared login; oauth2 = a SILENT refresh
 * only, never a browser).
 */
export async function accountTestSmtp(
  context: ContextServer,
  id: number | null,
  raw: any,
): Promise<TestReport> {
  const input = cleanAccountInput(context, { ...raw, name: raw?.name || 'test' }, false);
  const host = input.smtpServer;
  if (!host)
    throw new Error(
      context.t(
        'The SMTP server name is empty.',
        'Le nom du serveur SMTP est vide.',
        'Der SMTP-Servername ist leer.',
        'El nombre del servidor SMTP está vacío.',
        'SMTPサーバー名が入力されていません。',
      ),
    );
  const port = input.smtpPort;
  const user = input.username;
  if (input.authMethod === 'password') {
    const password = await testPassword(context, id, input);
    logInfo('smtp', `SMTP test (password) -> ${host}:${port} as ${user}`);
    const report = await smtpConnectionTest(
      host,
      port,
      user,
      { kind: 'password', password },
      context,
    );
    logReport('smtp', report);
    return report;
  }
  const secret = await testOauth(context, id, input);
  if (!secret.refreshToken) {
    throw new Error(
      context.t(
        'This account has not been authorized yet - run "Test IMAP" once to authorize it, then test SMTP.',
        "Ce compte n'est pas encore autorisé - lancez « Tester IMAP » une fois pour l'autoriser, puis testez SMTP.",
        'Dieses Konto wurde noch nicht autorisiert - führe einmal „IMAP testen“ aus, um es zu autorisieren, und teste dann SMTP.',
        'Esta cuenta aún no se ha autorizado - ejecuta “Probar IMAP” una vez para autorizarla y luego prueba SMTP.',
        'このアカウントはまだ承認されていません：「IMAPをテスト」を一度実行して承認してから、SMTPをテストしてください。',
      ),
    );
  }
  logInfo('smtp', `SMTP test (oauth2) -> ${host}:${port} as ${user}`);
  let token: string;
  try {
    token = (await refresh(input.oauthClientId, secret.clientSecret, secret.refreshToken, context))
      .accessToken;
  } catch (e: any) {
    return {
      ok: false,
      steps: [
        {
          label: authorizeLabel(context),
          ok: false,
          detail:
            e instanceof OAuthInvalidGrant
              ? context.t(
                  'stored authorization was rejected - run "Test IMAP" to authorize again',
                  "l'autorisation enregistrée a été refusée - lancez « Tester IMAP » pour autoriser de nouveau",
                  'gespeicherte Autorisierung wurde abgelehnt - führe „IMAP testen“ aus, um erneut zu autorisieren',
                  'se rechazó la autorización guardada - ejecuta “Probar IMAP” para volver a autorizar',
                  '保存された承認が拒否されました：「IMAPをテスト」を実行して、もう一度承認してください',
                )
              : String(e?.message ?? e),
        },
      ],
      tier: null,
    };
  }
  const report = await smtpConnectionTest(host, port, user, { kind: 'xoauth2', token }, context);
  report.steps.unshift({
    label: authorizeLabel(context),
    ok: true,
    detail: refreshedDetail(context),
  });
  logReport('smtp', report);
  return report;
}
