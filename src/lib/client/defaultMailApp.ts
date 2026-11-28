// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// defaultMailApp.ts - "Make it my default email app": whether email links
// (`mailto:`) open in this app, and the button that makes them do so. Settings
// > Open with shows it (AppSettings.svelte); the main window suggests it once,
// after the first account is added (DefaultMailSuggestion.svelte).
//
// Only the Tweakable core knows the launcher the system knows this app by, so
// the app asks it (window.tweakable.defaultHandler - electron/preload.cjs ->
// main.cjs -> the core). On Linux and macOS "set" makes the app the default;
// on Windows no app may, so the core opens Windows' own Default apps page for
// this app and the user picks it there (`opened`).
//==============================================================================

/**
 * What the core answers (see electron/main.cjs askDefaultHandler).
 */
export type DefaultMailState = {
  state: 'default' | 'not-default' | 'unavailable';
  /**
   * Why `unavailable`: 'not-installed' (a test run - no launcher the system
   * knows), 'not-declared' (not registered yet: it is at the next start),
   * 'unsupported' (an older Tweakable, or no way on this system), 'failed'.
   */
  reason?: string;
  /**
   * Windows: its Default apps page was opened for the user to pick this app.
   */
  opened?: boolean;
};

/**
 * The settings key remembering that the one-time suggestion was answered.
 */
export const SUGGEST_DEFAULT_MAIL_KEY = 'defaultMailSuggested';

/**
 * Ask the core: 'status' only tells, 'set' makes this app the default email
 * app (or, on Windows, opens the page where the user does it).
 */
export async function defaultMailApp(action: 'status' | 'set'): Promise<DefaultMailState> {
  const ask = typeof window !== 'undefined' ? window.tweakable?.defaultHandler : undefined;
  if (typeof ask !== 'function') return { state: 'unavailable', reason: 'unsupported' };
  try {
    const r = (await ask('mailto', action)) as DefaultMailState | null;
    return r && typeof r.state === 'string' ? r : { state: 'unavailable', reason: 'failed' };
  } catch {
    return { state: 'unavailable', reason: 'failed' };
  }
}

type Text = { en: string; fr: string };

/**
 * The sentence that says where things stand.
 */
export function defaultMailStatusText(s: DefaultMailState): Text {
  if (s.state === 'default') {
    return {
      en: 'Email links open a new message in this app.',
      fr: 'Les liens de courriel ouvrent un nouveau message dans cette application.',
    };
  }
  if (s.opened) {
    return {
      en: 'Windows opened its Default apps page: choose this app there for email links (MAILTO), then come back.',
      fr: 'Windows a ouvert sa page Applications par défaut : choisissez-y cette application pour les liens de courriel (MAILTO), puis revenez.',
    };
  }
  if (s.state === 'not-default') {
    return {
      en: 'Email links open in another app.',
      fr: 'Les liens de courriel s’ouvrent dans une autre application.',
    };
  }
  if (s.reason === 'not-installed') {
    return {
      en: 'Available in the installed app (not in a test run).',
      fr: 'Disponible dans l’application installée (pas dans une exécution de test).',
    };
  }
  if (s.reason === 'not-declared') {
    return {
      en: 'Available after the app restarts.',
      fr: 'Disponible après le redémarrage de l’application.',
    };
  }
  return {
    en: 'This system does not let the app check it. You can still choose your email app in your system settings.',
    fr: 'Ce système ne permet pas à l’application de le vérifier. Vous pouvez toujours choisir votre application de courriel dans les paramètres du système.',
  };
}
