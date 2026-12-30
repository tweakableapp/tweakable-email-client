<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
The compose editor's emoji picker. Every entry is a plain Unicode emoji (text,
not an image), so it travels inside the UTF-8 HTML body like any other
character. The set is deliberately conservative for recipients: long-established
emoji only (Unicode 11 and earlier), no skin-tone modifiers and no ZWJ
sequences, which older clients/fonts render as two or more glyphs.

Purely a picker: it inserts nothing itself, handing the chosen emoji back
through `onpick` (the editor inserts it at the saved caret). Closes by ✕ / Esc /
picking one - not by clicking the backdrop, like the other modals.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import type { Label } from '$lib/common/i18n';

  const context = getAppContext();

  const {
    onpick,
    onclose,
  }: {
    onpick: (emoji: string) => void;
    onclose: () => void;
  } = $props();

  /**
   * The category names, one text per language.
   */
  const CAT_LABELS: Record<string, Label> = {
    smileys: { en: 'Smileys', fr: 'Émoticônes', de: 'Smileys', es: 'Caritas', ja: 'スマイリー' },
    people: {
      en: 'People & gestures',
      fr: 'Personnes et gestes',
      de: 'Personen & Gesten',
      es: 'Personas y gestos',
      ja: '人とジェスチャー',
    },
    hearts: {
      en: 'Hearts & symbols',
      fr: 'Cœurs et symboles',
      de: 'Herzen & Symbole',
      es: 'Corazones y símbolos',
      ja: 'ハートと記号',
    },
    nature: {
      en: 'Animals & nature',
      fr: 'Animaux et nature',
      de: 'Tiere & Natur',
      es: 'Animales y naturaleza',
      ja: '動物と自然',
    },
    food: {
      en: 'Food & drink',
      fr: 'Nourriture et boissons',
      de: 'Essen & Trinken',
      es: 'Comida y bebida',
      ja: '食べ物と飲み物',
    },
    activities: {
      en: 'Activities & travel',
      fr: 'Activités et voyages',
      de: 'Aktivitäten & Reisen',
      es: 'Actividades y viajes',
      ja: 'アクティビティと旅行',
    },
    objects: { en: 'Objects', fr: 'Objets', de: 'Objekte', es: 'Objetos', ja: 'オブジェクト' },
  };
  const catLabel = (key: string) => {
    const label = CAT_LABELS[key];
    return label ? context.t(label.en, label.fr, label.de, label.es, label.ja) : key;
  };

  /**
   * Category key (see CAT_LABELS) -> its emoji, space separated.
   */
  const CATEGORIES: { key: string; emoji: string[] }[] = [
    {
      key: 'smileys',
      emoji: (
        '😀 😃 😄 😁 😆 😅 😂 🤣 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 ☺️ 😚 😙 😋 😛 😜 🤪 😝 ' +
        '🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🤧 ' +
        '🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 ' +
        '😖 😣 😞 😓 😩 😫 😤 😡 😠 🤬 😈 👿 💀 💩 🤡 👻 👽 🤖 😺 😸 😹 😻 😼 😽 🙀 😿 😾'
      ).split(' '),
    },
    {
      key: 'people',
      emoji: (
        '👋 🤚 ✋ 🖖 👌 🤞 ✌️ 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🤝 ' +
        '🙏 ✍️ 💪 👀 👁️ 👂 👃 🧠 👅 👄 💋 👶 🧒 👦 👧 🧑 👨 👩 🧓 👴 👵 🙋 🙇 🤦 🤷 ' +
        '👮 🕵️ 💂 👷 🤴 👸 🎅 🤶 🧙 🧚 🧛 🧜 🧝 🧞 🧟 🚶 🏃 💃 🕺 👪 👫 👬 👭'
      ).split(' '),
    },
    {
      key: 'hearts',
      emoji: (
        '❤️ 🧡 💛 💚 💙 💜 🖤 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 💯 💢 💥 💫 💦 💨 💬 💭 💤 ' +
        '✨ ⭐ 🌟 ⚡ 🔥 ✔️ ✅ ❌ ❎ ➕ ➖ ✖️ ➗ ❓ ❔ ❗ ❕ ‼️ ⁉️ ⚠️ 🚫 ⛔ 🔴 🔵 ⚫ ⚪ ' +
        '🔶 🔷 🔸 🔹 🔺 🔻 ▶️ ◀️ 🔼 🔽 ⬆️ ⬇️ ⬅️ ➡️ ↩️ ↪️ 🔄 🆗 🆕 🆒 🆓 🆙 ℹ️ ©️ ®️ ™️'
      ).split(' '),
    },
    {
      key: 'nature',
      emoji: (
        '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦇 ' +
        '🐺 🐗 🐴 🦄 🐝 🐛 🦋 🐌 🐞 🐜 🕷️ 🐢 🐍 🦎 🐙 🦑 🦀 🐠 🐟 🐡 🐬 🐳 🐋 🦈 🐊 🐘 ' +
        '🦒 🐪 🐄 🐎 🐑 🐐 🦌 🐕 🐈 🐓 🦃 🕊️ 🐇 🐿️ 🌵 🎄 🌲 🌳 🌴 🌱 🌿 ☘️ 🍀 🍁 🍂 🍃 ' +
        '🌷 🌹 🥀 🌺 🌸 🌼 🌻 🌞 🌝 🌛 🌙 🌎 ☀️ ⛅ ☁️ 🌧️ ⛈️ 🌩️ ❄️ ☃️ ⛄ 🌈 ☔ 🌊'
      ).split(' '),
    },
    {
      key: 'food',
      emoji: (
        '🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🍈 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🍆 🥑 🥦 🥒 🌶️ 🌽 🥕 🥔 🥐 ' +
        '🍞 🥖 🥨 🧀 🥚 🍳 🥞 🥓 🥩 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 ' +
        '🍤 🍙 🍚 🍘 🍥 🥠 🍢 🍡 🍧 🍨 🍦 🥧 🧁 🍰 🎂 🍮 🍭 🍬 🍫 🍿 🍩 🍪 🥛 ☕ 🍵 🍶 ' +
        '🍺 🍻 🥂 🍷 🥃 🍸 🍹 🍾'
      ).split(' '),
    },
    {
      key: 'activities',
      emoji: (
        '⚽ 🏀 🏈 ⚾ 🥎 🎾 🏐 🏉 🎱 🏓 🏸 🏒 🏑 🥍 🏏 ⛳ 🏹 🎣 🥊 🥋 ⛸️ 🎿 🏂 🏆 🥇 🥈 ' +
        '🥉 🏅 🎖️ 🎗️ 🎫 🎟️ 🎪 🎭 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🎻 🎲 🎯 🎳 🎮 🧩 ' +
        '🎉 🎊 🎈 🎁 🎀 🎃 🎆 🎇 🧨 🚗 🚕 🚌 🚎 🏎️ 🚓 🚑 🚒 🚚 🚲 🛵 🏍️ 🚂 🚆 🚇 ✈️ 🛫 ' +
        '🛬 🚀 🛸 🚁 ⛵ 🚤 🚢 ⚓ ⛽ 🚦 🗺️ 🗽 🗼 🏰 🏯 🏟️ 🎡 🎢 ⛲ 🏖️ 🏝️ 🏔️ ⛰️ 🏕️ 🏠 🏢 🏥 🏦 🏨 🏫 ⛪'
      ).split(' '),
    },
    {
      key: 'objects',
      emoji: (
        '⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 🖱️ 💾 💿 📷 📹 🎥 📞 ☎️ 📺 📻 ⏰ ⏳ ⌛ 🔋 🔌 💡 🔦 🕯️ 💸 💵 ' +
        '💰 💳 💎 ⚖️ 🔧 🔨 🛠️ ⚙️ 🔩 🧲 🔫 💣 🔪 🛡️ 🔮 💊 💉 🧪 🔬 🔭 🧹 🧺 🧻 🚽 🛁 🔑 ' +
        '🗝️ 🚪 🛋️ 🛏️ 🧸 🖼️ 🛍️ 🛒 ✉️ 📧 📨 📩 📤 📥 📦 📫 📮 📝 📄 📃 📑 📊 📈 📉 📅 ' +
        '📆 📇 📋 📁 📂 🗂️ 📰 📓 📔 📒 📕 📗 📘 📙 📚 📖 🔖 🔗 📎 🖇️ 📐 📏 📌 📍 ✂️ 🖊️ ' +
        '🖋️ ✒️ 🖌️ 🖍️ ✏️ 🔍 🔎 🔒 🔓 🔐 🔔 🔕 📣 📢 🏁 🚩 🏳️ 🏴'
      ).split(' '),
    },
  ];

  let current = $state(CATEGORIES[0].key);
  const shown = $derived(CATEGORIES.find((c) => c.key === current) ?? CATEGORIES[0]);

  // Esc closes; there is deliberately no outside-click handler.
  $effect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onclose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
</script>

<!-- Backdrop covers the screen but does NOT close on click. -->
<div class="overlay">
  <div
    class="modal"
    role="dialog"
    aria-modal="true"
    aria-label={context.t(
      'Insert emoji',
      'Insérer un émoji',
      'Emoji einfügen',
      'Insertar emoji',
      '絵文字を挿入',
    )}
  >
    <header class="modal-head">
      <h3 class="modal-title">
        {context.t(
          'Insert emoji',
          'Insérer un émoji',
          'Emoji einfügen',
          'Insertar emoji',
          '絵文字を挿入',
        )}
      </h3>
      <button
        class="modal-close"
        type="button"
        onclick={onclose}
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
      >
    </header>

    <div class="tabs" role="tablist">
      {#each CATEGORIES as c (c.key)}
        <button
          type="button"
          class="tab"
          class:active={c.key === current}
          role="tab"
          aria-selected={c.key === current}
          aria-label={catLabel(c.key)}
          onclick={() => (current = c.key)}>{c.emoji[0]}</button
        >
      {/each}
    </div>

    <p class="cat-name">{catLabel(shown.key)}</p>
    <div class="grid">
      {#each shown.emoji as e, i (i)}
        <button type="button" class="emoji" onclick={() => onpick(e)}>{e}</button>
      {/each}
    </div>
  </div>
</div>

<style lang="scss">
  // Full-screen dimmed backdrop; the modal is centered. No click-to-close.
  .overlay {
    position: fixed;
    // Below the 32px titlebar: its window controls + the Assistant button stay
    // reachable.
    inset: 32px 0 0 0;
    z-index: 200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(0, 0, 0, 0.4);
  }

  .modal {
    width: 100%;
    max-width: 560px;
    max-height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--color-bg);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 8px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.3);
    overflow: hidden;
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 8px 8px 12px;
    border-bottom: 1px solid var(--color-border);
  }

  .modal-title {
    margin: 0;
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--color-heading);
  }

  .modal-close {
    flex: none;
    width: 26px;
    height: 26px;
    padding: 0;
    font-size: 0.9rem;
    line-height: 1;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;

    &:hover {
      background: var(--color-hover);
      color: var(--color-text);
    }
  }

  // One tab per category, each wearing its first emoji as its icon.
  .tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 2px;
    padding: 6px 8px;
    background: var(--color-surface);
    border-bottom: 1px solid var(--color-border);
  }

  .tab {
    width: 34px;
    height: 30px;
    padding: 0;
    font-size: 1.15rem;
    line-height: 1;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 5px;
    cursor: pointer;

    &:hover {
      background: var(--color-hover);
    }

    &.active {
      background: var(--color-surface-alt);
      border-color: var(--color-border-strong);
    }
  }

  .cat-name {
    margin: 0;
    padding: 8px 12px 0;
    font-size: 0.78rem;
    color: var(--color-text-muted);
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(40px, 1fr));
    gap: 2px;
    padding: 8px 10px 12px;
    overflow-y: auto;
    min-height: 0;
  }

  .emoji {
    height: 40px;
    padding: 0;
    font-size: 1.5rem;
    line-height: 1;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    cursor: pointer;

    &:hover {
      background: var(--color-hover);
      border-color: var(--color-border-strong);
    }
  }
</style>
