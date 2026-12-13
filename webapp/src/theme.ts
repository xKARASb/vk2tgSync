import type { ThemeParams } from "./types";

const THEME_VARS: Array<[keyof ThemeParams, string]> = [
  ["bg_color", "--tg-theme-bg-color"],
  ["text_color", "--tg-theme-text-color"],
  ["hint_color", "--tg-theme-hint-color"],
  ["link_color", "--tg-theme-link-color"],
  ["button_color", "--tg-theme-button-color"],
  ["button_text_color", "--tg-theme-button-text-color"],
  ["secondary_bg_color", "--tg-theme-secondary-bg-color"],
  ["header_bg_color", "--tg-theme-header-bg-color"],
  ["accent_text_color", "--tg-theme-accent-text-color"],
  ["section_bg_color", "--tg-theme-section-bg-color"],
  ["section_header_text_color", "--tg-theme-section-header-text-color"],
  ["subtitle_text_color", "--tg-theme-subtitle-text-color"],
  ["destructive_text_color", "--tg-theme-destructive-text-color"],
  ["section_separator_color", "--tg-theme-section-separator-color"],
  ["bottom_bar_bg_color", "--tg-theme-bottom-bar-bg-color"],
];

function isDark(color: string | undefined): boolean {
  if (!color) return false;
  const match = /^#([\da-f]{6})$/i.exec(color.trim());
  if (!match?.[1]) return false;
  const value = Number.parseInt(match[1], 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.45;
}

export function applyTheme(params: ThemeParams | undefined): void {
  if (!params) return;
  const root = document.documentElement;
  for (const [key, cssVar] of THEME_VARS) {
    const value = params[key];
    if (value) root.style.setProperty(cssVar, value);
  }
  if (params.bg_color) {
    root.style.colorScheme = isDark(params.bg_color) ? "dark" : "light";
  }
}
