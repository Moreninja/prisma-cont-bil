const KEY = "cf-theme";
export type Theme = "light" | "dark";

export function readTheme(): Theme {
  if (typeof window === "undefined") return "light";
  return window.localStorage.getItem(KEY) === "dark" ? "dark" : "light";
}
export function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("dark", theme === "dark");
  window.localStorage.setItem(KEY, theme);
}
export function applyStoredTheme() {
  document.documentElement.classList.toggle("dark", readTheme() === "dark");
}
