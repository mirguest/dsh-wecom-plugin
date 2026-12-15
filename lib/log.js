/**
 * Plugin logger: the desktop app is a packaged GUI where the main process's stdout is usually
 * invisible, so every startup step is written to a log file to confirm later whether the plugin
 * actually loaded.
 *
 * Path priority: config.logPath > DSH_WECOM_LOG_PATH env var >
 *               $DSH_HOME/wecom-plugin.log > ~/.dsh/wecom-plugin.log
 * Tests can inject a temporary path to avoid touching the user's real log.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function defaultLogPath() {
  if (process.env.DSH_WECOM_LOG_PATH) return process.env.DSH_WECOM_LOG_PATH;
  const base = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(base, 'wecom-plugin.log');
}

/** Return a (message) => void logger function; also echoes to stdout for foreground debugging */
export function createLogger(logPath = defaultLogPath()) {
  const say = (...args) => console.log('[wecom-bridge]', ...args);
  return (message) => {
    const line = `${new Date().toISOString()} ${message}\n`;
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, line, 'utf8');
    } catch {
      /* Logging failure is non-fatal; ignore it */
    }
    say(message);
  };
}
