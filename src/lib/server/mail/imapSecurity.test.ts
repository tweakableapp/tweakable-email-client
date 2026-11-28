// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the IMAP connection's security (imapClient.ts imapSecurity):
// implicit TLS on any port but 143, the STARTTLS upgrade REQUIRED on 143 - a
// server that does not offer it is refused BEFORE the login, so the password
// never travels in clear (a local plain-text IMAP server records what it got).
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import { ImapFlow } from 'imapflow';

import { imapSecurity, starttlsRefused } from './imapClient';

const en = { t: (enText: string) => enText };
const fr = { t: (_enText: string, frText: string) => frText };

describe('imapSecurity', () => {
  it('requires STARTTLS on 143, implicit TLS everywhere else', () => {
    expect(imapSecurity(143)).toEqual({ secure: false, doSTARTTLS: true });
    expect(imapSecurity(993)).toEqual({ secure: true });
    expect(imapSecurity(1993)).toEqual({ secure: true });
  });

  it('says the password was not sent, in both languages', () => {
    expect(starttlsRefused(en, 'mail.example.com', 'no STARTTLS')).toContain(
      'your password was not sent',
    );
    expect(starttlsRefused(fr, 'mail.example.com', 'no STARTTLS')).toContain(
      "votre mot de passe n'a pas été envoyé",
    );
  });
});

describe('a server on 143 without STARTTLS', () => {
  let server: Server;
  let port = 0;
  /**
   * Every command line the server received.
   */
  const received: string[] = [];

  beforeAll(async () => {
    server = createServer((socket: Socket) => {
      socket.write('* OK plain-text test server ready\r\n');
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let i: number;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          received.push(line);
          const [tag, cmd] = line.split(' ');
          if (cmd?.toUpperCase() === 'CAPABILITY') {
            socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
          } else if (cmd?.toUpperCase() === 'LOGOUT') {
            socket.end(`* BYE\r\n${tag} OK bye\r\n`);
          } else {
            socket.write(`${tag} OK done\r\n`);
          }
        }
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('is refused before the login: the password never reaches it', async () => {
    // Port 143's options, on the test server's port (143 needs privileges).
    const client = new ImapFlow({
      host: '127.0.0.1',
      port,
      ...imapSecurity(143),
      auth: { user: 'alice', pass: 'secret-password' },
      logger: false,
    });
    client.on('error', () => {});
    const err = await client.connect().then(
      () => null,
      (e: { tlsFailed?: boolean }) => e,
    );
    expect(err?.tlsFailed).toBe(true);
    expect(received.join('\n')).not.toMatch(/LOGIN|AUTHENTICATE|secret-password/i);
    client.close();
  });
});
