// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useTheme } from "./useTheme";
import { THEME_COLORS, THEME_KEY } from "./theme";

// A matchMedia whose dark query can be flipped, firing "change" like the OS does.
function stubSystem(initialDark) {
  const listeners = new Set();
  const query = {
    matches: initialDark,
    addEventListener: (type, fn) => type === "change" && listeners.add(fn),
    removeEventListener: (type, fn) => type === "change" && listeners.delete(fn),
  };
  vi.stubGlobal("matchMedia", () => query);
  return {
    listeners,
    setDark(dark) {
      query.matches = dark;
      act(() => listeners.forEach((fn) => fn({ matches: dark })));
    },
  };
}

const isDark = () => document.documentElement.classList.contains("dark");
const metaColors = () => [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.getAttribute("content"));
// Another tab changing the saved choice: storage first, then the event.
const otherTabSets = (value) =>
  act(() => {
    if (value === null) window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, value);
    window.dispatchEvent(new StorageEvent("storage", { key: THEME_KEY, storageArea: window.localStorage }));
  });

beforeEach(() => {
  window.localStorage.clear();
  document.head.innerHTML =
    '<meta name="theme-color" content="#000000" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000">';
  document.documentElement.classList.remove("dark");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.head.innerHTML = "";
  document.documentElement.classList.remove("dark");
});

describe("useTheme", () => {
  it("starts on System and follows a dark OS, setting the class and every theme-color meta", () => {
    stubSystem(true);
    const { result } = renderHook(() => useTheme());
    expect(result.current).toMatchObject({ preference: "system", theme: "dark" });
    expect(isDark()).toBe(true);
    expect(metaColors()).toEqual([THEME_COLORS.dark, THEME_COLORS.dark]);
  });

  it("starts from the saved choice, whatever the OS says", () => {
    stubSystem(true);
    window.localStorage.setItem(THEME_KEY, "light");
    const { result } = renderHook(() => useTheme());
    expect(result.current).toMatchObject({ preference: "light", theme: "light" });
    expect(isDark()).toBe(false);
    expect(metaColors()).toEqual([THEME_COLORS.light, THEME_COLORS.light]);
  });

  it("saves Light and Dark, and removes the key for System", () => {
    stubSystem(false);
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setPreference("dark"));
    expect(window.localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(result.current).toMatchObject({ preference: "dark", theme: "dark" });
    expect(isDark()).toBe(true);

    act(() => result.current.setPreference("system"));
    expect(window.localStorage.getItem(THEME_KEY)).toBeNull();
    expect(result.current).toMatchObject({ preference: "system", theme: "light" });
    expect(isDark()).toBe(false);
  });

  it("follows OS changes under System, and stops watching under Light or Dark", () => {
    const system = stubSystem(false);
    const { result } = renderHook(() => useTheme());
    expect(system.listeners.size).toBe(1);
    system.setDark(true);
    expect(result.current.theme).toBe("dark");

    act(() => result.current.setPreference("light"));
    expect(system.listeners.size).toBe(0);
    system.setDark(false);
    system.setDark(true);
    expect(result.current.theme).toBe("light");

    act(() => result.current.setPreference("system"));
    expect(system.listeners.size).toBe(1);
    expect(result.current.theme).toBe("dark");
  });

  it("reads the OS afresh when going back to System after it changed under Light", () => {
    const system = stubSystem(false);
    window.localStorage.setItem(THEME_KEY, "light");
    const { result } = renderHook(() => useTheme());
    system.setDark(true);
    expect(result.current.theme).toBe("light");
    act(() => result.current.setPreference("system"));
    expect(result.current.theme).toBe("dark");
  });

  it("follows another tab's change, including clearing it", () => {
    stubSystem(false);
    const { result } = renderHook(() => useTheme());
    otherTabSets("dark");
    expect(result.current).toMatchObject({ preference: "dark", theme: "dark" });
    otherTabSets(null);
    expect(result.current).toMatchObject({ preference: "system", theme: "light" });
  });

  it("keeps the choice in memory when storage is blocked", () => {
    stubSystem(false);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setPreference("dark"));
    expect(result.current).toMatchObject({ preference: "dark", theme: "dark" });
    expect(isDark()).toBe(true);
  });

  it("treats the system as light without matchMedia", () => {
    vi.stubGlobal("matchMedia", undefined);
    const { result } = renderHook(() => useTheme());
    expect(result.current).toMatchObject({ preference: "system", theme: "light" });
  });

  it("stops listening when it unmounts", () => {
    const system = stubSystem(false);
    const { unmount } = renderHook(() => useTheme());
    expect(system.listeners.size).toBe(1);
    const remove = vi.spyOn(window, "removeEventListener");
    unmount();
    expect(system.listeners.size).toBe(0);
    expect(remove.mock.calls.some(([type]) => type === "storage")).toBe(true);
  });
});
