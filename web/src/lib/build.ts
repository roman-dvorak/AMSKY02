/** Údaje o buildu, které vkládá Vite (`define` ve vite.config.ts). */
export interface BuildInfo {
  version: string;
  /** Plný hash commitu; prázdný, když build neběžel v gitu. */
  commit: string;
  /** Lokální build s necommitnutými změnami. */
  dirty: boolean;
  /** Čas sestavení, ISO 8601 v UTC. */
  date: string;
}

declare const __BUILD_INFO__: BuildInfo;

export const BUILD: BuildInfo =
  typeof __BUILD_INFO__ !== 'undefined'
    ? __BUILD_INFO__
    : { version: '0.0.0', commit: '', dirty: false, date: new Date(0).toISOString() };

export const REPO_URL = 'https://github.com/roman-dvorak/AMSKY02';

export function shortCommit(info: BuildInfo = BUILD): string {
  return info.commit ? info.commit.slice(0, 7) + (info.dirty ? '+' : '') : 'unknown';
}

/** `2026-12-14 10:23 UTC` */
export function buildDateText(info: BuildInfo = BUILD): string {
  return `${info.date.slice(0, 10)} ${info.date.slice(11, 16)} UTC`;
}
