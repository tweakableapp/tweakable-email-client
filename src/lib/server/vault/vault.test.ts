// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the credential vault (vault.ts), against a THROWAWAY SQLite
// database (TWEAKABLE_APP_DIR points at a temp folder).
//
// The known-answer vectors below were produced OUTSIDE this code: the key by
// OpenSSL's Argon2id (Node's crypto.argon2Sync) and the blobs by libsodium's
// crypto_aead_xchacha20poly1305_ietf_encrypt. So they pin the byte
// compatibility an existing vault depends on: the same master password must
// unlock it.
//==============================================================================

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import { closeDb } from '../db';
import { upsertSetting } from '../settings/settingsRepository';
import {
  VAULT_SALT,
  VAULT_VERIFIER,
  VAULT_VERSION,
  decrypt,
  deriveKey,
  encrypt,
  exportKey,
  lockVaultForTests,
  sameSecret,
  seal,
  setupVault,
  unlockVault,
  unlockWithKey,
  unseal,
  vaultStatus,
} from './vault';

const KAT_PASSWORD = 'correct horse';
const KAT_SALT = new Uint8Array(16).fill(7);
const KAT_KEY_HEX = '7132e6a6028b7abb94eb36beb767146777cd7c75426211a827c8a7a5c50d7307';
/**
 * base64(nonce 00..17 || XChaCha20-Poly1305("tweakable-email-client vault v1"))
 */
const KAT_VERIFIER =
  'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXqiyV2D5YhjtqESTmyzkgEFCSbRbz8L9nd6Gah7X91yrYsJ3xnf040PprViceQ7g=';

let tmpDir: string;
const context = ContextServer.createBasic('en');

function freshDb() {
  closeDb();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = mkdtempSync(join(tmpdir(), 'email-vault-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
}

beforeEach(() => {
  freshDb();
  lockVaultForTests();
});

afterAll(() => {
  closeDb(); // Windows cannot delete the folder while data.db is still open
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('vault primitives', () => {
  it('derives the reference Argon2id key', async () => {
    const key = await deriveKey(KAT_PASSWORD, KAT_SALT);
    expect(Buffer.from(key).toString('hex')).toBe(KAT_KEY_HEX);
  });

  it('opens a libsodium-sealed blob', () => {
    const key = new Uint8Array(Buffer.from(KAT_KEY_HEX, 'hex'));
    expect(decrypt(key, KAT_VERIFIER)).toBe('tweakable-email-client vault v1');
  });

  it('round-trips and refuses a wrong key', () => {
    const key = new Uint8Array(32).fill(1);
    const blob = encrypt(key, 'sécret');
    expect(decrypt(key, blob)).toBe('sécret');
    expect(() => decrypt(new Uint8Array(32).fill(2), blob)).toThrow();
    // A fresh nonce every time: the same plaintext never seals to the same
    // blob.
    expect(encrypt(key, 'sécret')).not.toBe(blob);
  });

  it('compares secrets', () => {
    expect(sameSecret('abc', 'abc')).toBe(true);
    expect(sameSecret('abc', 'abd')).toBe(false);
    expect(sameSecret('abc', 'abcd')).toBe(false);
  });
});

describe('vault lifecycle', () => {
  it('sets up, locks and unlocks', async () => {
    expect(await vaultStatus(context)).toBe('none');
    await setupVault(context, 'pw1');
    expect(await vaultStatus(context)).toBe('unlocked');
    const blob = seal(context, 'imap-password');

    lockVaultForTests();
    expect(await vaultStatus(context)).toBe('locked');
    expect(() => unseal(context, blob)).toThrow('The vault is locked.');
    await expect(unlockVault(context, 'wrong')).rejects.toThrow('Incorrect master password.');
    await unlockVault(context, 'pw1');
    expect(unseal(context, blob)).toBe('imap-password');
  });

  it('refuses an empty password and a second setup', async () => {
    await expect(setupVault(context, '')).rejects.toThrow('The master password is empty.');
    await setupVault(context, 'pw1');
    await expect(setupVault(context, 'pw2')).rejects.toThrow('The vault is already set up.');
  });

  it('unlocks silently with the cached key, and rejects a stale one', async () => {
    await setupVault(context, 'pw1');
    const cached = exportKey();
    expect(cached).not.toBeNull();
    lockVaultForTests();
    expect(exportKey()).toBeNull();
    expect(await unlockWithKey(context, Buffer.alloc(32, 9).toString('base64'))).toBe(false);
    expect(await vaultStatus(context)).toBe('locked');
    expect(await unlockWithKey(context, cached!)).toBe(true);
    expect(await vaultStatus(context)).toBe('unlocked');
  });

  it('unlocks a libsodium-made vault with its master password', async () => {
    await upsertSetting(context, VAULT_SALT, Buffer.from(KAT_SALT).toString('base64'));
    await upsertSetting(context, VAULT_VERIFIER, KAT_VERIFIER);
    await upsertSetting(context, VAULT_VERSION, '1');
    expect(await vaultStatus(context)).toBe('locked');
    await expect(unlockVault(context, 'not it')).rejects.toThrow('Incorrect master password.');
    await unlockVault(context, KAT_PASSWORD);
    expect(exportKey()).toBe(Buffer.from(KAT_KEY_HEX, 'hex').toString('base64'));
  });
});
