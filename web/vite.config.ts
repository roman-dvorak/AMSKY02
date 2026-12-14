import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

function git(args: string): string {
  try {
    return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

// Údaje o buildu zobrazené v aplikaci: verze, commit a čas sestavení (UTC).
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const commit = process.env.GITHUB_SHA || git('rev-parse HEAD');
const buildInfo = {
  version: pkg.version as string,
  commit,
  // Necommitnuté změny ve web/ (jen lokální build; CI staví čistý checkout).
  dirty: !process.env.GITHUB_SHA && git('status --porcelain -- .') !== '',
  date: new Date().toISOString(),
};

// Relativní base: stejný build funguje v kořeni vlastní domény
// (viewer.amsky.astrometers.eu) i v podadresáři.
export default defineConfig({
  base: './',
  plugins: [react()],
  define: { __BUILD_INFO__: JSON.stringify(buildInfo) },
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
  server: {
    // Jen pro vývoj: archiv space.astro.cz povoluje CORS pouze produkční doméně,
    // lokálně ho lze otevřít jako zdroj http://localhost:5173/meteo/<stanice>/<zařízení>/
    proxy: { '/meteo': { target: 'https://space.astro.cz', changeOrigin: true, secure: true } },
  },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
});
