import { useEffect } from "react";

export interface TelegramSafeAreaInset {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface TelegramThemeParams {
  bg_color?: string;
  secondary_bg_color?: string;
  text_color?: string;
  hint_color?: string;
  button_color?: string;
  button_text_color?: string;
}

export interface TelegramWebApp {
  initData: string;
  colorScheme?: "light" | "dark";
  themeParams?: TelegramThemeParams;
  isExpanded?: boolean;
  viewportHeight?: number;
  safeAreaInset?: TelegramSafeAreaInset;
  contentSafeAreaInset?: TelegramSafeAreaInset;
  ready: () => void;
  expand: () => void;
  BackButton?: {
    show: () => void;
    hide: () => void;
    onClick: (cb: () => void) => void;
    offClick: (cb: () => void) => void;
  };
  HapticFeedback?: {
    notificationOccurred: (type: "error" | "success" | "warning") => void;
    impactOccurred: (style: "light" | "medium" | "heavy") => void;
  };
  onEvent?: (eventType: string, cb: () => void) => void;
  offEvent?: (eventType: string, cb: () => void) => void;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebApp;
    };
  }
}

export function getTelegramWebApp(): TelegramWebApp | null {
  if (typeof window === "undefined") return null;
  return window.Telegram?.WebApp ?? null;
}

export function applyTelegramTheme(webApp: TelegramWebApp | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const isDark = webApp?.colorScheme === "dark";
  root.dataset.theme = isDark ? "dark" : "light";

  const topInset =
    (webApp?.safeAreaInset?.top ?? 0) +
    (webApp?.contentSafeAreaInset?.top ?? 0);
  const bottomInset =
    (webApp?.safeAreaInset?.bottom ?? 0) +
    (webApp?.contentSafeAreaInset?.bottom ?? 0);

  root.style.setProperty("--tg-safe-top", `${topInset}px`);
  root.style.setProperty("--tg-safe-bottom", `${bottomInset}px`);
}

export function useTelegramBackButton(
  visible: boolean,
  onBack: () => void
): void {
  useEffect(() => {
    const webApp = getTelegramWebApp();
    const backButton = webApp?.BackButton;
    if (!backButton) return;

    if (!visible) {
      backButton.hide();
      return;
    }

    backButton.show();
    backButton.onClick(onBack);

    return () => {
      backButton.offClick(onBack);
      backButton.hide();
    };
  }, [visible, onBack]);
}

export function triggerHaptic(
  type: "success" | "error" | "warning" | "light"
): void {
  const haptic = getTelegramWebApp()?.HapticFeedback;
  if (!haptic) return;
  try {
    if (type === "light") {
      haptic.impactOccurred("light");
    } else {
      haptic.notificationOccurred(type);
    }
  } catch {
    // Ignore unsupported WebView haptic errors
  }
}
