// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// oauth.ts - OAuth2 for IMAP / SMTP (XOAUTH2), Gmail-first: the desktop
// authorization-code + PKCE flow with a LOOPBACK redirect. The user's browser
// opens the provider's consent page; a temporary http://127.0.0.1:<random port>
// server catches the redirect; the code is exchanged for an access token (for
// AUTHENTICATE XOAUTH2) plus a refresh token (stored encrypted, to mint later
// access tokens without a browser). The user registers their own Google Cloud
// OAuth client (Desktop type).
// Only Google's endpoints are wired; parameterize the three constants to add a
// provider.
//==============================================================================

import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { openExternalUrl } from '../sys';
import type { Translator } from '../../common/translator';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://mail.google.com/';

const AUTH_TIMEOUT_MS = 180_000;

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
}

/**
 * A stored refresh token the provider rejected (revoked, expired, password
 * changed).
 */
export class OAuthInvalidGrant extends Error {}

const b64url = (b: Buffer) => b.toString('base64url');

/**
 * The page the browser shows once the provider redirects back, in the user's
 * language.
 */
const donePage = (
  tr: Translator,
) => `<!doctype html><meta charset=utf-8><title>${tr.t('Authorized', 'Autorisé', 'Autorisiert', 'Autorizado', '承認されました')}</title>
<body style="font-family:sans-serif;text-align:center;padding-top:4rem">
<h2>${tr.t('Authorization complete', 'Autorisation terminée', 'Autorisierung abgeschlossen', 'Autorización completada', '承認が完了しました')}</h2><p>${tr.t(
  'You can close this tab and return to Tweakable Email Client.',
  'Vous pouvez fermer cet onglet et revenir à Tweakable Email Client.',
  'Du kannst diesen Tab schließen und zu Tweakable Email Client zurückkehren.',
  'Puedes cerrar esta pestaña y volver a Tweakable Email Client.',
  'このタブを閉じて、Tweakable Email Clientに戻ってください。',
)}</p>`;

async function postToken(form: Record<string, string>, tr: Translator): Promise<any> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e: any) {
    const reason = String(e?.message ?? e);
    throw new Error(
      tr.t(
        `token request failed: ${reason}`,
        `échec de la demande de jeton : ${reason}`,
        `Token-Anfrage fehlgeschlagen: ${reason}`,
        `falló la solicitud de token: ${reason}`,
        `トークンの要求に失敗しました：${reason}`,
      ),
      { cause: e },
    );
  }
  const body = await res.text();
  if (!res.ok) {
    let kind = '';
    try {
      kind = JSON.parse(body)?.error ?? '';
    } catch {
      // not JSON
    }
    // invalid_grant = the stored refresh token is dead. Only "Test IMAP"
    // re-authorizes in the browser; a sync or a send reports that the account
    // needs that test again.
    if (kind === 'invalid_grant') throw new OAuthInvalidGrant(body);
    const status = res.status;
    throw new Error(
      tr.t(
        `token endpoint returned ${status}: ${body}`,
        `le point de terminaison des jetons a renvoyé ${status} : ${body}`,
        `der Token-Endpunkt hat ${status} zurückgegeben: ${body}`,
        `el punto de conexión de tokens devolvió ${status}: ${body}`,
        `トークンエンドポイントが${status}を返しました：${body}`,
      ),
    );
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(
      tr.t(
        'token response parse error',
        "erreur d'analyse de la réponse de jeton",
        'Fehler beim Auswerten der Token-Antwort',
        'error al analizar la respuesta de token',
        'トークン応答の解析エラー',
      ),
    );
  }
}

function tokensFrom(json: any, tr: Translator): OAuthTokens {
  if (typeof json?.access_token !== 'string')
    throw new Error(
      tr.t(
        'no access_token in token response',
        "pas d'access_token dans la réponse de jeton",
        'kein access_token in der Token-Antwort',
        'no hay access_token en la respuesta de token',
        'トークン応答にaccess_tokenがありません',
      ),
    );
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : null,
  };
}

/**
 * Wait for the browser to hit the loopback redirect with a code (or an error).
 */
function waitForCode(server: http.Server, expectedState: string, tr: Translator): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(
        new Error(
          tr.t(
            'timed out waiting for authorization in the browser',
            "délai dépassé en attendant l'autorisation dans le navigateur",
            'Zeitüberschreitung beim Warten auf die Autorisierung im Browser',
            'se agotó el tiempo de espera de la autorización en el navegador',
            'ブラウザーでの承認待ちがタイムアウトしました',
          ),
        ),
      );
    }, AUTH_TIMEOUT_MS);
    server.on('request', (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
      res.end(donePage(tr));
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      // Anything else (a favicon request) is answered and ignored.
      if (!code && !error) return;
      clearTimeout(timer);
      server.close();
      if (error) {
        return reject(
          new Error(
            tr.t(
              `authorization denied: ${error}`,
              `autorisation refusée : ${error}`,
              `Autorisierung verweigert: ${error}`,
              `autorización denegada: ${error}`,
              `承認が拒否されました：${error}`,
            ),
          ),
        );
      }
      if (url.searchParams.get('state') !== expectedState) {
        return reject(
          new Error(
            tr.t(
              'state mismatch (possible CSRF)',
              'état non concordant (CSRF possible)',
              '„state“ stimmt nicht überein (möglicher CSRF-Angriff)',
              'el estado no coincide (posible CSRF)',
              'stateが一致しません（CSRFの可能性）',
            ),
          ),
        );
      }
      resolve(code!);
    });
  });
}

/**
 * Interactive authorization: open the browser, catch the redirect, exchange the
 * code.
 */
export async function authorize(
  clientId: string,
  clientSecret: string,
  loginHint: string,
  tr: Translator,
): Promise<OAuthTokens> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}`;
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));
  const url =
    `${AUTH_URL}?` +
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      access_type: 'offline',
      prompt: 'consent',
      login_hint: loginHint,
    }).toString();
  const codePromise = waitForCode(server, state, tr);
  try {
    openExternalUrl(url);
  } catch (e) {
    server.close();
    throw e;
  }
  const code = await codePromise;
  return tokensFrom(
    await postToken(
      {
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      },
      tr,
    ),
    tr,
  );
}

/**
 * Non-interactive: trade a stored refresh token for a fresh access token.
 * `tr` words the errors in the user's language.
 */
export async function refresh(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
  tr: Translator,
): Promise<OAuthTokens> {
  const t = tokensFrom(
    await postToken(
      {
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      },
      tr,
    ),
    tr,
  );
  // A refresh response usually omits refresh_token: keep the existing one.
  return { accessToken: t.accessToken, refreshToken: t.refreshToken ?? refreshToken };
}
