// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// smtpClient.ts - SMTP submission (nodemailer's SMTPConnection: the low-level
// client, driven step by step so the "Test SMTP" button can show where it
// failed). Implicit TLS on 465 (SMTPS); any other port (587) upgrades with
// STARTTLS, which is then required.
//
// SMTP shares the account's auth method, user name and secret with IMAP - only
// host + port differ.
//==============================================================================

import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { joinedList } from '../../common/format';
import type { Translator } from '../../common/translator';
import { stepText, type Auth, type TestReport, type TestStep } from './imapClient';

const step = (label: string, ok: boolean, detail: string): TestStep => ({ label, ok, detail });

function newConnection(host: string, port: number) {
  const secure = port === 465;
  const conn = new SMTPConnection({
    host,
    port,
    secure,
    requireTLS: !secure,
    // EHLO with an address literal (always accepted, unlike a bare non-FQDN
    // host name).
    name: '127.0.0.1',
    connectionTimeout: 10_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
  });
  // A dropped socket is reported as an 'error' event; never let it crash the
  // server.
  conn.on('error', () => {});
  return conn;
}

function connect(conn: SMTPConnection): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => reject(e);
    conn.once('error', onError);
    conn.connect(() => {
      conn.removeListener('error', onError);
      resolve();
    });
  });
}

function authData(user: string, auth: Auth): any {
  if (auth.kind === 'password') return { user, pass: auth.password, method: 'PLAIN' };
  return {
    user,
    method: 'XOAUTH2',
    // A minimal token provider: the access token was minted by oauth.ts
    // already.
    oauth2: {
      getToken: (_isRetry: boolean, cb: (err: Error | null, token: string) => void) =>
        cb(null, auth.token),
      buildXOAuth2Token: (token: string) =>
        Buffer.from(`user=${user}\x01auth=Bearer ${token}\x01\x01`, 'utf8').toString('base64'),
    },
  };
}

function login(conn: SMTPConnection, user: string, auth: Auth): Promise<void> {
  return new Promise((resolve, reject) => {
    conn.login(authData(user, auth), (err) => (err ? reject(err) : resolve()));
  });
}

function quit(conn: SMTPConnection) {
  try {
    conn.quit();
  } catch {
    try {
      conn.close();
    } catch {
      // already closed
    }
  }
}

const detailOf = (e: any) => String(e?.response || e?.message || e);

/**
 * Connect -> greeting -> EHLO -> AUTH -> QUIT, as a step-by-step report (no
 * message is sent).
 * Never throws: a failure becomes a report with ok: false.
 */
export async function smtpConnectionTest(
  host: string,
  port: number,
  user: string,
  auth: Auth,
  tr: Translator,
): Promise<TestReport> {
  const txt = stepText(tr);
  const steps: TestStep[] = [];
  const conn = newConnection(host, port);
  try {
    await connect(conn);
  } catch (e) {
    steps.push(step(txt.connect, false, detailOf(e)));
    quit(conn);
    return { ok: false, steps, tier: null };
  }
  steps.push(
    step(txt.connect, true, txt.connected(host, port, port === 465 ? 'SSL/TLS' : 'STARTTLS')),
  );
  const label = txt.authenticate(auth.kind === 'password' ? 'PLAIN' : 'XOAUTH2');
  try {
    await login(conn, user, auth);
  } catch (e) {
    steps.push(step(label, false, detailOf(e)));
    quit(conn);
    return { ok: false, steps, tier: null };
  }
  steps.push(step(label, true, txt.authenticated(user)));
  quit(conn);
  return { ok: true, steps, tier: null };
}

/**
 * Submit one message: connect -> AUTH -> MAIL FROM -> RCPT TO (each recipient)
 * -> DATA -> QUIT.
 * This is the point of no return of a send: once it resolves, the mail is out.
 * `tr` words the errors in the user's language (the server's own reply stays
 * as it wrote it).
 */
export async function smtpSend(
  host: string,
  port: number,
  user: string,
  auth: Auth,
  envelopeFrom: string,
  recipients: string[],
  message: Buffer,
  tr: Translator,
): Promise<void> {
  const conn = newConnection(host, port);
  try {
    await connect(conn);
    await login(conn, user, auth);
    await new Promise<void>((resolve, reject) => {
      conn.send({ from: envelopeFrom, to: recipients }, message, (err, info) => {
        if (err) return reject(err);
        if (info?.rejected?.length) {
          const list = joinedList(info.rejected.map(String));
          return reject(
            new Error(
              tr.t(
                `the server refused: ${list.comma}`,
                `le serveur a refusé ces adresses : ${list.comma}`,
                `vom Server abgelehnt: ${list.comma}`,
                `el servidor rechazó estas direcciones: ${list.comma}`,
                `サーバーが拒否しました：${list.ja}`,
              ),
            ),
          );
        }
        resolve();
      });
    });
  } catch (e) {
    const detail = detailOf(e);
    throw new Error(
      tr.t(
        `SMTP: ${detail}`,
        `SMTP : ${detail}`,
        `SMTP: ${detail}`,
        `SMTP: ${detail}`,
        `SMTP：${detail}`,
      ),
      { cause: e },
    );
  } finally {
    quit(conn);
  }
}
