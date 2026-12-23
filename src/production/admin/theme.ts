import { useSyncExternalStore } from 'react';

/** Light or dark palette for the team workspace (admin, staff and seller screens). */
export type AdminTheme = 'light' | 'dark';

const storageKey = 'tinykars.admin-theme';
const listeners = new Set<() => void>();

function stored(): AdminTheme | null {
  try {
    const value = localStorage.getItem(storageKey);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function systemTheme(): AdminTheme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

let current: AdminTheme = typeof window === 'undefined' ? 'light' : (stored() ?? systemTheme());

export function setAdminTheme(theme: AdminTheme) {
  current = theme;
  try {
    localStorage.setItem(storageKey, theme);
  } catch {
    // Private windows can block storage; the choice still applies for this visit.
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAdminTheme(): AdminTheme {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => 'light',
  );
}

/** Chart colours for each theme (SVG attributes cannot read CSS variables). */
export const chartColours: Record<
  AdminTheme,
  {
    grid: string;
    axis: string;
    line: string;
    bar: string;
    tooltipBg: string;
    tooltipBorder: string;
    tooltipText: string;
  }
> = {
  light: {
    grid: '#e3e8ef',
    axis: '#4c5d74',
    line: '#c92e39',
    bar: '#d98a00',
    tooltipBg: '#ffffff',
    tooltipBorder: '#ccd5e2',
    tooltipText: '#18243b',
  },
  dark: {
    grid: '#263142',
    axis: '#9aa8bb',
    line: '#ff5c66',
    bar: '#f2b544',
    tooltipBg: '#161d28',
    tooltipBorder: '#2c3747',
    tooltipText: '#e8edf4',
  },
};
