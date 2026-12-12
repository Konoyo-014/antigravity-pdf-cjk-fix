import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_SLUG = 'antigravity-pdf-cjk-fix';

export const DATA_DIR =
  process.env.AGY_PLUS_DATA_DIR ||
  path.join(os.homedir(), 'Library', 'Application Support', APP_SLUG);

export const LOG_DIR =
  process.env.AGY_PLUS_LOG_DIR ||
  path.join(os.homedir(), 'Library', 'Logs', APP_SLUG);

export const CONFIG_DIR =
  process.env.AGY_PLUS_CONFIG_DIR ||
  path.join(os.homedir(), '.config', APP_SLUG);

export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const LOG_FILE = path.join(LOG_DIR, 'launcher.log');
export const WATCHER_LOG = path.join(LOG_DIR, 'watcher.log');
export const STATE_FILE = path.join(DATA_DIR, 'state.json');
export const LAUNCH_LOCK_FILE = path.join(DATA_DIR, 'launch.lock');
export const VERSION_CACHE = path.join(DATA_DIR, 'last-version.json');
export const DEFAULT_I18N_REPO = path.join(DATA_DIR, 'Antigravity-Chinese-Localization');

export function readUserConfig(configPath = CONFIG_FILE) {
  try {
    if (!fs.existsSync(configPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
