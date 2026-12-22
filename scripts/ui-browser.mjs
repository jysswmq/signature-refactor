/**
 * Shared browser discovery and temporary workspace handling for the headless
 * UI scripts.
 *
 * - `UI_BROWSER_PATH` wins when set; pointing it at a missing file fails.
 * - Otherwise common Edge / Chrome / Chromium locations are probed.
 * - With no browser: on CI (`CI=true`) the script fails; locally it skips
 *   with exit 0 instead of pretending the checks passed.
 * - Every run gets fresh temporary directories (browser profile + generated
 *   HTML pages) under the OS temp directory, removed on exit so no browser
 *   state or test pages end up in the repository.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BROWSER_CANDIDATES = [
  // Windows — Edge, then Chrome
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  // Linux
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  // macOS
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

function isCi() {
  return /^(1|true)$/i.test(process.env.CI || '') || /^(1|true)$/i.test(process.env.GITHUB_ACTIONS || '');
}

/**
 * Headless flags shared by every UI script. On Linux the downloaded Chrome for
 * Testing has neither a setuid sandbox helper nor an AppArmor profile, so
 * Ubuntu 23.10+ rejects its user-namespace sandbox at startup; `--no-sandbox`
 * keeps CI headless runs alive (the pages are local, throwaway test files).
 */
export function headlessBrowserArgs(profile, extraFlags = [], platform = process.platform) {
  return [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--hide-scrollbars',
    ...(platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ...extraFlags,
    `--user-data-dir=${profile}`,
    '--virtual-time-budget=8000',
    '--dump-dom',
  ];
}

/**
 * Resolve the Chromium binary for a UI script, or exit: 0 with a notice when
 * running locally without a browser, 1 on CI or when `UI_BROWSER_PATH` is bad.
 */
export function requireUiBrowser(label) {
  const prefix = `[${label}]`;
  const explicit = (process.env.UI_BROWSER_PATH || '').trim();
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    console.error(`${prefix} UI_BROWSER_PATH points to a missing browser: ${explicit}`);
    process.exit(1);
  }

  const found = BROWSER_CANDIDATES.find((candidate) => existsSync(candidate));
  if (found) return found;

  if (isCi()) {
    console.error(
      `${prefix} no Chromium browser found on CI — install Chrome or set UI_BROWSER_PATH to a browser binary.`,
    );
    process.exit(1);
  }

  console.log(
    `${prefix} no Edge/Chrome/Chromium found — skipping (install one or set UI_BROWSER_PATH to run the checks).`,
  );
  process.exit(0);
}

function createUiTempDir(name, kind) {
  const safe = String(name || 'ui').replace(/[^a-z0-9_-]+/gi, '-');
  const dir = mkdtempSync(join(tmpdir(), `sigref-${safe}-${kind}-`));
  let cleaned = false;
  process.once('exit', () => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A lingering browser process can still hold files on Windows; a temp
      // directory left behind is better than failing an otherwise passing run.
    }
  });
  return dir;
}

/** Create a throwaway browser profile directory and remove it when Node exits. */
export function createUiProfile(name) {
  return createUiTempDir(name, 'profile');
}

/** Create a throwaway directory for generated HTML pages, removed on exit. */
export function createUiWorkdir(name) {
  return createUiTempDir(name, 'pages');
}
