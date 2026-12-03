/** Light/dark theme for the dashboard. Dark is the default; persisted in localStorage. */

const KEY = "llmswitch_theme";
export type Theme = "dark" | "light";

export function getTheme(): Theme {
  try {
    return localStorage.getItem(KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function applyTheme(t: Theme): void {
  try {
    localStorage.setItem(KEY, t);
  } catch { /* ignore */ }
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", t === "dark");
  }
}

/** Call once on app boot so the saved theme applies before paint. */
export function initTheme(): Theme {
  const t = getTheme();
  applyTheme(t);
  initPalette();
  return t;
}

/**
 * Colour palette: Obsidian Pro is the dashboard's only design system
 * (Linear / Vercel style — dark #0A0A0B surfaces, emerald #10B981 accent).
 * The old "bronze" / "default" (zinc) palettes were removed with the
 * Obsidian rebuild; these helpers are kept as shims so existing callers
 * keep working, and any legacy stored value migrates to obsidian.
 */
const PAL_KEY = "llmswitch_palette";
export type Palette = "obsidian";

export function getPalette(): Palette {
  return "obsidian";
}

export function applyPalette(_p: Palette): void {
  try {
    localStorage.setItem(PAL_KEY, "obsidian");
  } catch { /* ignore */ }
  if (typeof document !== "undefined") {
    // Drop the legacy bronze class if an older build left it behind.
    document.documentElement.classList.remove("pal-bronze");
  }
  try {
    window.dispatchEvent(new CustomEvent("llmswitch-palette", { detail: "obsidian" }));
  } catch { /* ignore */ }
}

export function initPalette(): Palette {
  const p = getPalette();
  applyPalette(p);
  return p;
}
