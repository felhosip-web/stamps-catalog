// @ts-check

/**
 * Pure PWA install capability, platform guide content, and trigger orchestration helpers.
 * Feature detection is always primary for standalone state and native install prompt availability;
 * platform detection is only used to choose readable manual instructions when no native prompt exists.
 */

/**
 * @param {any} [win]
 * @returns {boolean}
 */
export function isStandaloneDisplayMode(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win) return false;
  const standaloneQueryMatch =
    typeof win.matchMedia === 'function' && Boolean(win.matchMedia('(display-mode: standalone)')?.matches);
  const iosNavigatorStandalone = Boolean(win.navigator && win.navigator.standalone === true);
  return standaloneQueryMatch || iosNavigatorStandalone;
}

/**
 * @param {any} [nav]
 * @returns {'ios' | 'android' | 'other'}
 */
export function detectInstallPlatform(nav = typeof navigator !== 'undefined' ? navigator : undefined) {
  if (!nav) return 'other';
  const ua = String(nav.userAgent || '').toLowerCase();
  const platform = String(nav.platform || '');
  const maxTouchPoints = Number(nav.maxTouchPoints || 0);

  if (/iphone|ipad|ipod/.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/android/.test(ua)) {
    return 'android';
  }
  return 'other';
}

/**
 * @param {any} deferredPrompt
 * @returns {boolean}
 */
export function canUseNativeInstallPrompt(deferredPrompt) {
  return Boolean(deferredPrompt && typeof deferredPrompt.prompt === 'function');
}

/**
 * @param {{
 *   isInstalled: boolean,
 *   deferredInstallPrompt: any,
 *   platform: 'ios' | 'android' | 'other'
 * }} params
 */
export function computePwaInstallUiState({ isInstalled, deferredInstallPrompt, platform }) {
  if (isInstalled) {
    return {
      mode: /** @type {const} */ ('installed'),
      showTopInstallBtn: false,
      showSettingsInstallBtn: false,
      showSettingsIosGuideBtn: false,
      showInstalledNote: true,
      topInstallLabel: 'Telepítés',
      settingsInstallLabel: 'Telepítés a kezdőképernyőre'
    };
  }

  if (canUseNativeInstallPrompt(deferredInstallPrompt)) {
    return {
      mode: /** @type {const} */ ('prompt'),
      showTopInstallBtn: true,
      showSettingsInstallBtn: true,
      showSettingsIosGuideBtn: false,
      showInstalledNote: false,
      topInstallLabel: 'Telepítés',
      settingsInstallLabel: 'Telepítés a kezdőképernyőre'
    };
  }

  if (platform === 'ios') {
    return {
      mode: /** @type {const} */ ('guide-ios'),
      showTopInstallBtn: true,
      showSettingsInstallBtn: false,
      showSettingsIosGuideBtn: true,
      showInstalledNote: false,
      topInstallLabel: 'Telepítés',
      settingsInstallLabel: 'Telepítési útmutató'
    };
  }

  if (platform === 'android') {
    return {
      mode: /** @type {const} */ ('guide-android'),
      showTopInstallBtn: true,
      showSettingsInstallBtn: true,
      showSettingsIosGuideBtn: false,
      showInstalledNote: false,
      topInstallLabel: 'Telepítés',
      settingsInstallLabel: 'Telepítés a kezdőképernyőre'
    };
  }

  return {
    mode: /** @type {const} */ ('guide-other'),
    showTopInstallBtn: false,
    showSettingsInstallBtn: true,
    showSettingsIosGuideBtn: false,
    showInstalledNote: false,
    topInstallLabel: 'Telepítés',
    settingsInstallLabel: 'Telepítési útmutató'
  };
}

/**
 * @typedef {string | { strong: string }} GuidePart
 */

/**
 * @param {'ios' | 'android' | 'other'} platform
 * @returns {{ title: string, intro: string, steps: GuidePart[][], note: string }}
 */
export function getInstallGuideContent(platform) {
  if (platform === 'ios') {
    return {
      title: 'Telepítés iPhone / iPad készülékre',
      intro: 'A Bélyegtár önálló alkalmazásként is hozzáadható a kezdőképernyőhöz:',
      steps: [
        ['Nyisd meg az oldalt ', { strong: 'Safari' }, ' böngészőben.'],
        ['Koppints a lenti ', { strong: 'Megosztás' }, ' ikonra (négyzet felfelé mutató nyíllal).'],
        ['Görgess le, és válaszd a ', { strong: 'Főképernyőhöz adás' }, ' menüpontot.']
      ],
      note: ''
    };
  }

  if (platform === 'android') {
    return {
      title: 'Telepítés Android készülékre',
      intro:
        'Ha a böngésző nem jelenített meg automatikus telepítési ablakot, a Chrome menüjéből tudod telepíteni:',
      steps: [
        ['Nyisd meg a Chrome jobb felső sarkában a ', { strong: 'három pont (⋮)' }, ' menüt.'],
        [
          'Válaszd az ',
          { strong: 'Alkalmazás telepítése' },
          ' menüpontot (ha elérhető), vagy ennek hiányában a ',
          { strong: 'Hozzáadás a kezdőképernyőhöz' },
          ' lehetőséget.'
        ],
        ['Erősítsd meg a telepítést vagy a kezdőképernyőhöz adást a megjelenő ablakban.']
      ],
      note:
        'Megjegyzés: a menüpont pontos neve a böngésző verziójától és a telepíthetőségi állapottól függően eltérhet.'
    };
  }

  return {
    title: 'Alkalmazás telepítése',
    intro: 'Ebben a böngészőben jelenleg nem érhető el automatikus telepítési párbeszédablak.',
    steps: [
      [
        'Keresd a böngésző címsorában vagy főmenüjében az ',
        { strong: 'Alkalmazás telepítése' },
        ' vagy a ',
        { strong: 'Hozzáadás a kezdőképernyőhöz' },
        ' lehetőséget.'
      ],
      [
        'Ha a böngésződ nem támogatja az alkalmazásként való telepítést, a Bélyegtár közvetlenül a böngészőből is teljes értékűen használható.'
      ]
    ],
    note:
      'A telepítési menüpont pontos neve és elérhetősége a böngésző típusától, verziójától és aktuális állapotától függ.'
  };
}

/**
 * Executes an install button click safely:
 * - Never calls `.prompt()` without a valid stored `beforeinstallprompt` event.
 * - Consumes single-use prompt events cleanly on accept, dismiss, or failure.
 * - Opens platform-appropriate guide modal when no native prompt event is available.
 *
 * @param {{
 *   state: {
 *     isInstalled: boolean,
 *     deferredInstallPrompt: any,
 *     installPlatform: 'ios' | 'android' | 'other'
 *   },
 *   openGuide: (platform: 'ios' | 'android' | 'other') => void,
 *   updateUI: () => void,
 *   showToast?: (message: string) => void
 * }} params
 */
export async function executeInstallTrigger({ state, openGuide, updateUI, showToast }) {
  if (state.isInstalled) {
    updateUI();
    return { action: 'already-installed' };
  }

  if (canUseNativeInstallPrompt(state.deferredInstallPrompt)) {
    const promptEvent = state.deferredInstallPrompt;
    state.deferredInstallPrompt = null;

    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice && choice.outcome === 'accepted') {
        state.isInstalled = true;
        updateUI();
        if (typeof showToast === 'function') {
          showToast('Az alkalmazás telepítése elindult.');
        }
        return { action: 'prompt-accepted' };
      }

      updateUI();
      return { action: 'prompt-dismissed' };
    } catch {
      updateUI();
      openGuide(state.installPlatform);
      return { action: 'prompt-error-fallback' };
    }
  }

  openGuide(state.installPlatform);
  return { action: 'opened-guide', platform: state.installPlatform };
}
