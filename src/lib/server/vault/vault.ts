// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vault.ts - the encrypted credential vault.
//
// A user-chosen MASTER PASSWORD is stretched with Argon2id into a 32-byte
// master key. Each account secret (a password, or an OAuth client secret +
// refresh token) is sealed with XChaCha20-Poly1305 under that key and only the
// ciphertext lives in the database (accounts.enc_password / enc_oauth).
// The scheme (standard primitives, the same as libsodium's):
//   - key  = Argon2id v0x13, m = 19456 KiB, t = 2, p = 1, 32 bytes
//   - blob = base64( 24-byte nonce || ciphertext || 16-byte tag )
//   - the public parameters live in `settings`: vaultSalt (base64 16 bytes),
//     vaultVerifier (a known string sealed under the key - opening it proves
//     the password), vaultVersion.
//
// The derived key is held in this process's memory only. So that launches
// unlock silently, the app's main process caches it with Electron safeStorage
// (the OS keyring / keychain / DPAPI) and hands it back at each start through
// the main-process-only endpoint (api/internal/vault-key). When that cache is
// missing (a fresh machine, a moved data.db) the app asks for the master
// password.
//
// Accepted trade-off: a copy of data.db is an offline brute-force target gated
// by the master password's strength (Argon2id makes each guess expensive). The
// master password is NOT recoverable - forgetting it means re-entering every
// account password.
//==============================================================================

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import type { ContextServer } from '../context';
import { getSetting, upsertSetting } from '../settings/settingsRepository';
import { runInTransaction } from '../dbUtils';

export const VAULT_SALT = 'vaultSalt';
export const VAULT_VERIFIER = 'vaultVerifier';
export const VAULT_VERSION = 'vaultVersion';

/**
 * Sealed under the key to check a typed master password is correct. The check
 * is that the verifier OPENS (the Poly1305 tag only authenticates under the
 * right key), not this exact text, so a vault whose verifier seals another
 * string unlocks too.
 */
const VERIFIER_PLAINTEXT = 'tweakable-email-client vault v1';
const SALT_LEN = 16;
const NONCE_LEN = 24;

/**
 * The unlocked master key, or null while the vault is locked.
 */
let masterKey: Uint8Array | null = null;

/**
 * Argon2id: master password + salt -> 32-byte key (m = 19 MiB, t = 2, p = 1:
 * OWASP's recommended minimum).
 */
export async function deriveKey(password: string, salt: Uint8Array): Promise<Uint8Array> {
  return argon2idAsync(new TextEncoder().encode(password), salt, {
    t: 2,
    m: 19456,
    p: 1,
    dkLen: 32,
  });
}

/**
 * Seal `plaintext` under `key`; returns base64(nonce || ciphertext+tag).
 */
export function encrypt(key: Uint8Array, plaintext: string): string {
  const nonce = new Uint8Array(randomBytes(NONCE_LEN));
  const ct = xchacha20poly1305(key, nonce).encrypt(new TextEncoder().encode(plaintext));
  return Buffer.concat([Buffer.from(nonce), Buffer.from(ct)]).toString('base64');
}

/**
 * Open a blob produced by encrypt(). A wrong key fails authentication (throws).
 */
export function decrypt(key: Uint8Array, blobB64: string): string {
  const blob = Buffer.from(blobB64, 'base64');
  if (blob.length < NONCE_LEN + 16) throw new Error('ciphertext too short');
  const nonce = new Uint8Array(blob.subarray(0, NONCE_LEN));
  const ct = new Uint8Array(blob.subarray(NONCE_LEN));
  let pt: Uint8Array;
  try {
    pt = xchacha20poly1305(key, nonce).decrypt(ct);
  } catch {
    throw new Error('decryption failed');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(pt);
}

function verify(key: Uint8Array, verifierB64: string): boolean {
  try {
    decrypt(key, verifierB64);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a master password was ever set.
 */
async function isInitialized(context: ContextServer): Promise<boolean> {
  return (await getSetting(context, VAULT_SALT)) !== null;
}

/**
 * 'none' (no master password yet) | 'locked' | 'unlocked'.
 */
export async function vaultStatus(context: ContextServer): Promise<'none' | 'locked' | 'unlocked'> {
  if (!(await isInitialized(context))) return 'none';
  return masterKey ? 'unlocked' : 'locked';
}

/**
 * First-time setup: pick a salt, derive the key, store the public parameters,
 * keep the key.
 */
export async function setupVault(context: ContextServer, masterPassword: string): Promise<void> {
  if (!masterPassword)
    throw new Error(
      context.t(
        'The master password is empty.',
        'Le mot de passe principal est vide.',
        'Das Master-Passwort ist leer.',
        'La contraseña maestra está vacía.',
        'マスターパスワードが入力されていません。',
      ),
    );
  if (await isInitialized(context)) {
    throw new Error(
      context.t(
        'The vault is already set up.',
        'Le coffre est déjà configuré.',
        'Der Tresor ist bereits eingerichtet.',
        'La caja fuerte ya está configurada.',
        '保管庫はすでに設定されています。',
      ),
    );
  }
  const salt = new Uint8Array(randomBytes(SALT_LEN));
  const key = await deriveKey(masterPassword, salt);
  const verifier = encrypt(key, VERIFIER_PLAINTEXT);
  await runInTransaction(context, async (ctx) => {
    if (await isInitialized(ctx)) {
      throw new Error(
        ctx.t(
          'The vault is already set up.',
          'Le coffre est déjà configuré.',
          'Der Tresor ist bereits eingerichtet.',
          'La caja fuerte ya está configurada.',
          '保管庫はすでに設定されています。',
        ),
      );
    }
    await upsertSetting(ctx, VAULT_SALT, Buffer.from(salt).toString('base64'));
    await upsertSetting(ctx, VAULT_VERIFIER, verifier);
    await upsertSetting(ctx, VAULT_VERSION, '1');
  });
  masterKey = key;
}

/**
 * Unlock with a typed master password. Throws on a wrong password.
 */
export async function unlockVault(context: ContextServer, masterPassword: string): Promise<void> {
  const saltB64 = await getSetting(context, VAULT_SALT);
  const verifier = await getSetting(context, VAULT_VERIFIER);
  if (!saltB64 || !verifier) {
    throw new Error(
      context.t(
        'There is no vault to unlock.',
        "Il n'y a pas de coffre à déverrouiller.",
        'Es gibt keinen Tresor zum Entsperren.',
        'No hay ninguna caja fuerte que desbloquear.',
        'ロックを解除する保管庫がありません。',
      ),
    );
  }
  const key = await deriveKey(masterPassword, new Uint8Array(Buffer.from(saltB64, 'base64')));
  if (!verify(key, verifier)) {
    throw new Error(
      context.t(
        'Incorrect master password.',
        'Mot de passe principal incorrect.',
        'Falsches Master-Passwort.',
        'Contraseña maestra incorrecta.',
        'マスターパスワードが正しくありません。',
      ),
    );
  }
  masterKey = key;
}

/**
 * Unlock with a key the main process kept from an earlier unlock (its
 * safeStorage cache). Returns false when the key does not match this vault
 * (stale, or another vault's) - the cache is dropped then.
 */
export async function unlockWithKey(context: ContextServer, keyB64: string): Promise<boolean> {
  const verifier = await getSetting(context, VAULT_VERIFIER);
  if (!verifier) return false;
  const key = new Uint8Array(Buffer.from(keyB64, 'base64'));
  if (key.length !== 32 || !verify(key, verifier)) return false;
  masterKey = key;
  return true;
}

/**
 * The unlocked key as base64, for the main process to cache - or null while
 * locked.
 */
export function exportKey(): string | null {
  return masterKey ? Buffer.from(masterKey).toString('base64') : null;
}

/**
 * The unlocked key, or throws "the vault is locked".
 */
function requireKey(context: ContextServer): Uint8Array {
  if (!masterKey) {
    throw new Error(
      context.t(
        'The vault is locked.',
        'Le coffre est verrouillé.',
        'Der Tresor ist gesperrt.',
        'La caja fuerte está bloqueada.',
        '保管庫はロックされています。',
      ),
    );
  }
  return masterKey;
}

/**
 * Seal with the unlocked key.
 */
export function seal(context: ContextServer, plaintext: string): string {
  return encrypt(requireKey(context), plaintext);
}

/**
 * Open with the unlocked key.
 */
export function unseal(context: ContextServer, blob: string): string {
  return decrypt(requireKey(context), blob);
}

/**
 * Constant-time string compare (the main-process token check).
 */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Tests only: forget the in-memory key.
 */
export function lockVaultForTests(): void {
  masterKey = null;
}
