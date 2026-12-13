import type { ThemeParams } from "./types";

export type TelegramBackButton = {
  show: () => void;
  hide: () => void;
  onClick: (callback: () => void) => void;
  offClick: (callback: () => void) => void;
};

export type TelegramWebApp = {
  initData: string;
  initDataUnsafe?: { start_param?: string };
  themeParams: ThemeParams;
  ready: () => void;
  expand: () => void;
  onEvent?: (event: string, handler: () => void) => void;
  offEvent?: (event: string, handler: () => void) => void;
  BackButton?: TelegramBackButton;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  openLink?: (url: string) => void;
};

declare global {
  interface Window {
    Telegram?: { WebApp: TelegramWebApp };
  }
}

export function readWebApp(): TelegramWebApp | undefined {
  return window.Telegram?.WebApp;
}

export function readInitData(): string {
  return readWebApp()?.initData ?? "";
}

export function readStartParam(): string | undefined {
  return readWebApp()?.initDataUnsafe?.start_param;
}
