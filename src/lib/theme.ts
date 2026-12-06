import { useCallback, useEffect, useState } from 'react';

export type ThemePreference = 'system' | 'light' | 'dark';
export type EffectiveTheme = 'light' | 'dark';

const STORAGE_KEY = 'color-scheme';
const DARK_THEME_COLOR = '#26383c';
const LIGHT_THEME_COLOR = '#e4ebe1';

function getSystemTheme(): EffectiveTheme {
  if (typeof window === 'undefined' || !window.matchMedia) return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function loadThemePreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage read errors in restricted contexts
  }
  return 'system';
}

export function setBrowserChromeColor(color: string): void {
  if (typeof document === 'undefined') return;
  document.documentElement.style.setProperty('--map-chrome-bg', color);
  let tcMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!tcMeta) {
    tcMeta = document.createElement('meta');
    tcMeta.name = 'theme-color';
    document.head.appendChild(tcMeta);
  }
  tcMeta.content = color;
}

function applyThemeToDocument(pref: ThemePreference, systemTheme: EffectiveTheme): void {
  if (typeof document === 'undefined') return;

  const metaContent = pref === 'system' ? 'light dark' : pref;
  let csMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!csMeta) {
    csMeta = document.createElement('meta');
    csMeta.name = 'color-scheme';
    document.head.appendChild(csMeta);
  }
  csMeta.content = metaContent;

  const effective: EffectiveTheme = pref === 'system' ? systemTheme : pref;
  setBrowserChromeColor(effective === 'dark' ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
}

export function useTheme() {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => loadThemePreference());
  const [systemTheme, setSystemTheme] = useState<EffectiveTheme>(() => getSystemTheme());

  const effectiveTheme: EffectiveTheme = preference === 'system' ? systemTheme : preference;
  const isDark = effectiveTheme === 'dark';

  // Keep <meta name="color-scheme"> and <meta name="theme-color"> synchronized
  useEffect(() => {
    applyThemeToDocument(preference, systemTheme);
  }, [preference, systemTheme]);

  // React to OS theme changes in real time (never overwriting an explicit saved preference)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? 'dark' : 'light');
    };
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Sync theme preference across open browser tabs
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY && e.key !== null) return;
      setPreferenceState(loadThemePreference());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    try {
      if (next === 'system') {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage quota / private-mode errors
    }
  }, []);

  return {
    preference,
    systemTheme,
    effectiveTheme,
    isDark,
    setPreference,
  };
}
