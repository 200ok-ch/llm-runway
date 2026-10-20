const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ALERT_WINDOWS = { fiveHour: '5h', weekly: 'week', monthly: 'month', opus: 'opus_week', sonnet: 'sonnet_week' };

function loadConfig(env = process.env) {
  const file = env.LLM_RUNWAY_CONFIG || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'llm-runway', 'config.json');
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('expected a JSON object');
    return config;
  } catch (error) {
    if (error.code === 'ENOENT' && !env.LLM_RUNWAY_CONFIG) return {};
    throw new Error(`Configuration ${file}: ${error.message}`);
  }
}

function alertConfig(env = process.env, args = process.argv, config = {}) {
  const settings = config.notifications ?? {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('notifications must be an object.');
  if (settings.enabled !== undefined && typeof settings.enabled !== 'boolean') throw new Error('notifications.enabled must be true or false.');
  if (settings.thresholds !== undefined && (!settings.thresholds || typeof settings.thresholds !== 'object' || Array.isArray(settings.thresholds))) {
    throw new Error('notifications.thresholds must be an object.');
  }
  const enabled = args.includes('--notify') || (env.LLM_RUNWAY_NOTIFY !== undefined
    ? ['1', 'true', 'yes', 'on'].includes(String(env.LLM_RUNWAY_NOTIFY).toLowerCase())
    : settings.enabled === true);
  if (!enabled) return { enabled: false, thresholds: {} };
  function number(name, fallback, max = Infinity) {
    const raw = env[name] ?? fallback;
    const value = Number(raw);
    if (!['number', 'string'].includes(typeof raw) || !String(raw).trim() || !Number.isFinite(value) || value < 0 || value > max) {
      throw new Error(`${name} must be a number between 0 and ${max === Infinity ? 'a finite positive value' : max}.`);
    }
    return value;
  }
  return {
    enabled,
    thresholds: {
      '5h': number('LLM_RUNWAY_ALERT_5H', settings.thresholds?.['5h'] ?? 20, 100),
      week: number('LLM_RUNWAY_ALERT_WEEK', settings.thresholds?.week ?? 15, 100),
      month: number('LLM_RUNWAY_ALERT_MONTH', settings.thresholds?.month ?? 10, 100),
    },
    repeatSeconds: number('LLM_RUNWAY_ALERT_REPEAT_SECONDS', settings.repeatSeconds ?? 3600),
  };
}

function isLow(meter, window, config) {
  const threshold = config?.thresholds[window.endsWith('_week') ? 'week' : window];
  return Boolean(meter && Number.isFinite(meter.remaining) && meter.remaining < threshold);
}

function sendNotification(provider, window, meter, threshold) {
  execFileSync('notify-send', [
    '--app-name=llm-runway', '--urgency=normal', '--',
    `llm-runway: ${provider} ${window} quota low`,
    `${Math.round(meter.remaining)}% remaining (below ${threshold}%).`,
  ], { timeout: 3000, stdio: 'pipe' });
}

// Hold the SQLite write lock through delivery so simultaneous Polybar polls do
// not both notify. Failed delivery leaves the previous state intact for retry.
function notifyResults(results, config, openDb, send = sendNotification, now = Math.floor(Date.now() / 1000)) {
  if (!config.enabled || !results.some(({ value }) => Object.values(value || {}).some(Boolean))) return;
  let db;
  try {
    db = openDb();
    db.exec(`CREATE TABLE IF NOT EXISTS alerts (
      provider TEXT NOT NULL,
      window TEXT NOT NULL,
      threshold REAL NOT NULL,
      sent_at INTEGER NOT NULL,
      resets_at INTEGER,
      PRIMARY KEY (provider, window)
    )`);
    const lookup = db.prepare('SELECT * FROM alerts WHERE provider = ? AND window = ?');
    const clear = db.prepare('DELETE FROM alerts WHERE provider = ? AND window = ?');
    const save = db.prepare('INSERT OR REPLACE INTO alerts (provider, window, threshold, sent_at, resets_at) VALUES (?, ?, ?, ?, ?)');
    for (const { name, value } of results) {
      for (const [key, meter] of Object.entries(value || {})) {
        const window = ALERT_WINDOWS[key];
        if (!window || !meter || !Number.isFinite(meter.remaining)) continue;
        db.exec('BEGIN IMMEDIATE');
        try {
          const previous = lookup.get(name, window);
          const threshold = config.thresholds[window.endsWith('_week') ? 'week' : window];
          if (!isLow(meter, window, config)) {
            clear.run(name, window);
          } else {
            const newCycle = previous?.resets_at != null && meter.resetsAt != null
              && meter.resetsAt > previous.resets_at + 7200;
            const repeat = config.repeatSeconds > 0 && now - previous?.sent_at >= config.repeatSeconds;
            if (!previous || previous.threshold !== threshold || newCycle || repeat) {
              send(name, window, meter, threshold);
              save.run(name, window, threshold, now, meter.resetsAt ?? null);
            }
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          if (process.stderr.isTTY) console.error(`llm-runway: notifications: ${name} ${window}: ${error.message}`);
        }
      }
    }
  } catch (error) {
    if (process.stderr.isTTY) console.error(`llm-runway: notifications: ${error.message}`);
  } finally {
    db?.close();
  }
}

module.exports = { loadConfig, alertConfig, isLow, notifyResults };
