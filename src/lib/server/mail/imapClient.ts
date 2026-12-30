// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// imapClient.ts - the IMAP connection (imapflow; implicit TLS, except STARTTLS
// on port 143): connect and authenticate, reporting each step so the account
// dialog can show exactly where it succeeded or failed. `connectWithRetry` is
// what the sync and every mail action use; `connectionTest` adds CAPABILITY +
// the sync-tier detection on top for the "Test IMAP" button.
//
// One connection per operation: opened, used, logged out. A failed connection
// is never reused.
//==============================================================================

import dns from 'node:dns/promises';
import { ImapFlow } from 'imapflow';
import { logInfo, logWarn, errText } from '../log';
import type { Translator } from '../../common/translator';

/**
 * How to authenticate an IMAP (or SMTP) session.
 */
export type Auth = { kind: 'password'; password: string } | { kind: 'xoauth2'; token: string };

export interface TestStep {
  label: string;
  ok: boolean;
  detail: string;
}

export interface TierInfo {
  tier: number;
  label: string;
  detail: string;
  listStatus: boolean;
}

export interface TestReport {
  ok: boolean;
  steps: TestStep[];
  tier: TierInfo | null;
}

const CONNECT_TIMEOUT_MS = 10_000;
const GREETING_TIMEOUT_MS = 20_000;
/**
 * Inactivity budget once connected (a big body fetch keeps the socket busy, so
 * it never trips).
 */
const SOCKET_TIMEOUT_MS = 60_000;

const CONNECT_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1000, 3000];

const step = (label: string, ok: boolean, detail: string): TestStep => ({ label, ok, detail });

/**
 * How a port is secured: 143 = STARTTLS (the upgrade), any other port =
 * implicit TLS.
 */
const tlsKind = (port: number) => (port === 143 ? 'STARTTLS' : 'SSL/TLS');

/**
 * imapflow's security options for `port`: implicit TLS on any port but 143;
 * on 143 the STARTTLS upgrade, REQUIRED (`doSTARTTLS`). Left optional,
 * imapflow logs in over plain text when the server does not offer STARTTLS -
 * the password in clear, while the report says STARTTLS.
 */
export function imapSecurity(port: number): { secure: boolean; doSTARTTLS?: true } {
  return port === 143 ? { secure: false, doSTARTTLS: true } : { secure: true };
}

/**
 * The detail of a refused STARTTLS upgrade (imapflow's `tlsFailed`): the
 * password was never sent, and what to do about it.
 */
export function starttlsRefused(tr: Translator, host: string, reason: string): string {
  return tr.t(
    `${host} did not secure the connection (${reason}) - your password was not sent. Use port 993 (SSL/TLS) if the server offers it.`,
    `${host} n'a pas sécurisé la connexion (${reason}) - votre mot de passe n'a pas été envoyé. Utilisez le port 993 (SSL/TLS) si le serveur le propose.`,
    `${host} hat die Verbindung nicht abgesichert (${reason}) - dein Passwort wurde nicht gesendet. Verwende Port 993 (SSL/TLS), wenn der Server ihn anbietet.`,
    `${host} no protegió la conexión (${reason}) - tu contraseña no se envió. Usa el puerto 993 (SSL/TLS) si el servidor lo ofrece.`,
    `${host}は接続を暗号化しませんでした（${reason}）：パスワードは送信されていません。サーバーが対応している場合は、ポート993（SSL/TLS）を使ってください。`,
  );
}

/**
 * The step names and details the IMAP and SMTP reports share.
 */
export const stepText = (tr: Translator) => ({
  connect: tr.t(
    'Connect + TLS handshake',
    'Connexion + négociation TLS',
    'Verbinden + TLS-Handshake',
    'Conectar + negociación TLS',
    '接続 + TLSハンドシェイク',
  ),
  connected: (host: string, port: number, tls: string) =>
    tr.t(
      `Connected to ${host}:${port} over ${tls}`,
      `Connecté à ${host}:${port} en ${tls}`,
      `Verbunden mit ${host}:${port} über ${tls}`,
      `Conectado a ${host}:${port} mediante ${tls}`,
      `${tls}で${host}:${port}に接続しました`,
    ),
  authenticate: (mech: string) =>
    tr.t(
      `Authenticate (${mech})`,
      `Authentification (${mech})`,
      `Authentifizieren (${mech})`,
      `Autenticar (${mech})`,
      `認証（${mech}）`,
    ),
  authenticated: (user: string) =>
    tr.t(
      `Authenticated as ${user}`,
      `Authentifié en tant que ${user}`,
      `Authentifiziert als ${user}`,
      `Autenticado como ${user}`,
      `${user}として認証されました`,
    ),
});

/**
 * The message of the last failing step, for turning a failed connect into an
 * error string.
 */
function failureReason(steps: TestStep[], tr: Translator): string {
  const s = [...steps].reverse().find((x) => !x.ok);
  return s
    ? tr.t(
        `${s.label}: ${s.detail}`,
        `${s.label} : ${s.detail}`,
        `${s.label}: ${s.detail}`,
        `${s.label}: ${s.detail}`,
        `${s.label}：${s.detail}`,
      )
    : tr.t(
        'unknown error',
        'erreur inconnue',
        'unbekannter Fehler',
        'error desconocido',
        '不明なエラー',
      );
}

/**
 * Network error codes that mean "the TCP connection itself failed".
 */
const TCP_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
]);
/**
 * Codes worth a retry on a fresh connection (a stall or a drop - never a
 * server's NO/BAD).
 */
const TRANSIENT_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEOUT',
  'NoConnection',
  'ClosedAfterConnectTLS',
  'ClosedAfterConnectText',
  'GreetingTimeout',
  'CONNECT_TIMEOUT',
  'UPGRADE_TIMEOUT',
]);

class ConnectFailure extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
  ) {
    super(message);
  }
}

/**
 * One connection attempt: resolve -> TCP + TLS -> greeting -> authenticate,
 * pushing one step per stage. Throws a ConnectFailure (transient or final) on
 * the first failure.
 */
async function attempt(
  host: string,
  port: number,
  user: string,
  auth: Auth,
  steps: TestStep[],
  tr: Translator,
): Promise<ImapFlow> {
  const txt = stepText(tr);
  try {
    await dns.lookup(host);
  } catch (e: any) {
    const reason = errText(e);
    steps.push(
      step(
        tr.t(
          'Resolve host',
          'Résoudre le nom du serveur',
          'Host auflösen',
          'Resolver el host',
          'ホスト名の解決',
        ),
        false,
        tr.t(
          `cannot resolve ${host}: ${reason}`,
          `impossible de résoudre ${host} : ${reason}`,
          `${host} kann nicht aufgelöst werden: ${reason}`,
          `no se puede resolver ${host}: ${reason}`,
          `${host}の名前を解決できません：${reason}`,
        ),
      ),
    );
    throw new ConnectFailure(failureReason(steps, tr), false);
  }
  const client = new ImapFlow({
    host,
    port,
    // Implicit TLS (993, and any port but 143); 143 gets the STARTTLS upgrade
    // instead, required (imapSecurity).
    ...imapSecurity(port),
    auth:
      auth.kind === 'password' ? { user, pass: auth.password } : { user, accessToken: auth.token },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
  });
  // imapflow reports a dropped socket as an 'error' event: an unhandled one
  // would crash the server.
  client.on('error', (e: unknown) => logWarn('imap', `${host}: connection error: ${errText(e)}`));
  const authLabel = txt.authenticate(auth.kind === 'password' ? 'LOGIN' : 'XOAUTH2');
  try {
    await client.connect();
  } catch (e: any) {
    const detail = String(e?.responseText || e?.response || errText(e));
    if (e?.authenticationFailed) {
      steps.push(step(txt.connect, true, txt.connected(host, port, tlsKind(port))));
      steps.push(step(authLabel, false, detail));
      throw new ConnectFailure(failureReason(steps, tr), false);
    }
    // STARTTLS refused or not offered on 143: final (a retry would meet the
    // same server), and nothing was sent in clear.
    if (e?.tlsFailed) {
      steps.push(step(txt.connect, false, starttlsRefused(tr, host, detail)));
      throw new ConnectFailure(failureReason(steps, tr), false);
    }
    const code = String(e?.code ?? '');
    if (TCP_CODES.has(code)) {
      steps.push(
        step(
          tr.t(
            'Connect (TCP)',
            'Connexion (TCP)',
            'Verbinden (TCP)',
            'Conectar (TCP)',
            '接続（TCP）',
          ),
          false,
          tr.t(
            `${host}:${port}: ${detail}`,
            `${host}:${port} : ${detail}`,
            `${host}:${port}: ${detail}`,
            `${host}:${port}: ${detail}`,
            `${host}:${port}：${detail}`,
          ),
        ),
      );
    } else steps.push(step(txt.connect, false, detail));
    throw new ConnectFailure(failureReason(steps, tr), TRANSIENT_CODES.has(code) || !code);
  }
  steps.push(step(txt.connect, true, txt.connected(host, port, tlsKind(port))));
  steps.push(step(authLabel, true, txt.authenticated(user)));
  return client;
}

/**
 * An authenticated session, retried on a TRANSIENT failure (a stall, a drop, a
 * failed TCP/TLS) on a fresh connection, up to 3 times with 1 s / 3 s pauses. A
 * server's rejection of the login is final and never retried (repeating a
 * refused login only risks a lockout).
 */
export async function connectWithRetry(
  host: string,
  port: number,
  user: string,
  auth: Auth,
  tr: Translator,
): Promise<ImapFlow> {
  for (let attemptNo = 1; ; attemptNo++) {
    const steps: TestStep[] = [];
    try {
      const client = await attempt(host, port, user, auth, steps, tr);
      if (attemptNo > 1)
        logInfo('imap', `${host}: connected on attempt ${attemptNo}/${CONNECT_ATTEMPTS}`);
      return client;
    } catch (e) {
      const transient = e instanceof ConnectFailure ? e.transient : false;
      const reason = e instanceof ConnectFailure ? e.message : errText(e);
      if (!transient || attemptNo >= CONNECT_ATTEMPTS) throw new Error(reason, { cause: e });
      logWarn(
        'imap',
        `${host} (${user}): ${reason} - retrying (${attemptNo + 1}/${CONNECT_ATTEMPTS})`,
      );
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attemptNo - 1]));
    }
  }
}

/**
 * Log out politely; never throws (a dead connection is just closed).
 */
export async function closeSession(client: ImapFlow | null | undefined): Promise<void> {
  if (!client) return;
  try {
    await client.logout();
  } catch {
    try {
      client.close();
    } catch {
      // already closed
    }
  }
}

function capabilityList(client: ImapFlow): string[] {
  const out: string[] = [];
  for (const [name, value] of client.capabilities) {
    out.push(typeof value === 'number' ? `${name}=${value}` : name);
  }
  return out.sort();
}

function hasCap(caps: string[], name: string): boolean {
  return caps.some((c) => c.toUpperCase() === name.toUpperCase());
}

/**
 * The incremental-sync tier this server's capabilities allow, shown in the
 * "Test IMAP" report.
 * The sync itself only uses the cheap CONDSTORE + LIST-STATUS poll, when
 * offered (supportsCondstorePoll).
 */
function detectTier(caps: string[], tr: Translator): TierInfo {
  const listStatus = hasCap(caps, 'LIST-STATUS');
  if (hasCap(caps, 'QRESYNC')) {
    return {
      tier: 1,
      label: tr.t(
        'Tier 1 - QRESYNC',
        'Niveau 1 - QRESYNC',
        'Stufe 1 - QRESYNC',
        'Nivel 1 - QRESYNC',
        'レベル1：QRESYNC',
      ),
      detail: tr.t(
        'Flag changes and expunges (VANISHED) arrive in one round trip.',
        "Les changements d'indicateurs et les suppressions (VANISHED) arrivent en un seul aller-retour.",
        'Flag-Änderungen und Löschungen (VANISHED) kommen in einer einzigen Abfrage an.',
        'Los cambios de marcas y las eliminaciones (VANISHED) llegan en un solo viaje de ida y vuelta.',
        'フラグの変更と削除（VANISHED）が1回の往復で届きます。',
      ),
      listStatus,
    };
  }
  if (hasCap(caps, 'CONDSTORE')) {
    return {
      tier: 2,
      label: tr.t(
        'Tier 2 - CONDSTORE',
        'Niveau 2 - CONDSTORE',
        'Stufe 2 - CONDSTORE',
        'Nivel 2 - CONDSTORE',
        'レベル2：CONDSTORE',
      ),
      detail: tr.t(
        'Incremental flag sync via CHANGEDSINCE; expunges need a separate UID SEARCH.',
        'Synchronisation incrémentale des indicateurs par CHANGEDSINCE; les suppressions demandent un UID SEARCH à part.',
        'Inkrementelle Flag-Synchronisierung über CHANGEDSINCE; Löschungen brauchen eine separate UID SEARCH.',
        'Sincronización incremental de marcas mediante CHANGEDSINCE; las eliminaciones necesitan un UID SEARCH aparte.',
        'CHANGEDSINCEによるフラグの差分同期です。削除には別途UID SEARCHが必要です。',
      ),
      listStatus,
    };
  }
  return {
    tier: 3,
    label: tr.t(
      'Tier 3 - baseline',
      'Niveau 3 - de base',
      'Stufe 3 - Basis',
      'Nivel 3 - básico',
      'レベル3：基本',
    ),
    detail: tr.t(
      'No CONDSTORE/QRESYNC: a full FLAGS fetch and diff.',
      'Ni CONDSTORE ni QRESYNC : tous les indicateurs (FLAGS) sont relus et comparés.',
      'Kein CONDSTORE/QRESYNC: vollständiger FLAGS-Abruf und Abgleich.',
      'Sin CONDSTORE/QRESYNC: se leen y comparan todas las FLAGS.',
      'CONDSTORE/QRESYNCなし：FLAGSをすべて取得して比較します。',
    ),
    listStatus,
  };
}

/**
 * Whether a session can run the cheap CONDSTORE + LIST-STATUS poll.
 */
export function supportsCondstorePoll(client: ImapFlow): boolean {
  return client.capabilities.has('CONDSTORE') && client.capabilities.has('LIST-STATUS');
}

/**
 * Connect -> authenticate -> CAPABILITY -> logout, as a step-by-step report.
 * Never throws: a failure becomes a report with ok: false. One attempt, no
 * retry (this is the diagnostic).
 */
export async function connectionTest(
  host: string,
  port: number,
  user: string,
  auth: Auth,
  tr: Translator,
): Promise<TestReport> {
  const steps: TestStep[] = [];
  let client: ImapFlow;
  try {
    client = await attempt(host, port, user, auth, steps, tr);
  } catch {
    return { ok: false, steps, tier: null };
  }
  const caps = capabilityList(client);
  const tier = detectTier(caps, tr);
  steps.push(
    step(
      tr.t(
        'Read CAPABILITY',
        'Lire CAPABILITY',
        'CAPABILITY lesen',
        'Leer CAPABILITY',
        'CAPABILITYを読み取り',
      ),
      true,
      caps.join(' '),
    ),
  );
  await closeSession(client);
  return { ok: true, steps, tier };
}
