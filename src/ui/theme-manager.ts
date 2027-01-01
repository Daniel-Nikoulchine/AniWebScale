
import { isThemeMode, type ThemeMode } from '../utils/settings-change';
import { log } from '../utils/logger';

export type { ThemeMode };

class ThemeManager {
  private static instance: ThemeManager;
  private currentTheme: ThemeMode = 'auto';

  private constructor() {
    void this.loadTheme();
    this.setupSystemThemeListener();
  }

  public static getInstance(): ThemeManager {
    if (!ThemeManager.instance) {
      ThemeManager.instance = new ThemeManager();
    }
    return ThemeManager.instance;
  }

  public setTheme(theme: ThemeMode, options: { persist?: boolean } = {}): void {
    const changed = this.currentTheme !== theme;
    this.currentTheme = theme;
    this.applyTheme();
    if (changed && options.persist !== false) void this.saveTheme();
  }

  public applyStoredTheme(theme: ThemeMode): void {
    this.setTheme(theme, { persist: false });
  }

  private applyTheme(): void {
    const root = document.documentElement;
    const effective: 'light' | 'dark' = this.currentTheme === 'auto'
      ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : this.currentTheme;

    root.classList.remove('light', 'dark');
    root.classList.add(effective);
    root.setAttribute('data-theme', effective);
  }

  private async loadTheme(): Promise<void> {
    try {
      const result = await chrome.storage.local.get(['theme']);
      if (isThemeMode(result.theme)) {
        this.currentTheme = result.theme;
      }
      this.applyTheme();
    } catch (error) {
      log.warn('Failed to load theme from storage:', error);
      this.applyTheme();
    }
  }

  private async saveTheme(): Promise<void> {
    try {
      await chrome.storage.local.set({ theme: this.currentTheme });
    } catch (error) {
      log.warn('Failed to save theme to storage:', error);
    }
  }

  private setupSystemThemeListener(): void {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    mediaQuery.addEventListener('change', () => {
      if (this.currentTheme === 'auto') {
        this.applyTheme();
      }
    });
  }

  public getEffectiveTheme(): 'light' | 'dark' {
    if (this.currentTheme === 'auto') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return this.currentTheme;
  }
}

export const themeManager = ThemeManager.getInstance();
