const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { loadConfig, alertConfig, isLow, notifyResults } = require('./alerts');

test('JSON config uses XDG paths, handles missing files, and supports explicit selection', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-runway-config-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(loadConfig({ XDG_CONFIG_HOME: dir }), {});
  const file = path.join(dir, 'custom.json');
  assert.throws(() => loadConfig({ LLM_RUNWAY_CONFIG: file }), /Configuration.*custom.json/);
  const settings = { notifications: { enabled: true, thresholds: { '5h': 30, week: 25, month: 5 }, repeatSeconds: 1800 } };
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.deepEqual(loadConfig({ LLM_RUNWAY_CONFIG: file }), settings);
  fs.mkdirSync(path.join(dir, 'llm-runway'));
  fs.writeFileSync(path.join(dir, 'llm-runway', 'config.json'), JSON.stringify(settings));
  assert.deepEqual(loadConfig({ XDG_CONFIG_HOME: dir }), settings);
  fs.writeFileSync(file, '{broken');
  assert.throws(() => loadConfig({ LLM_RUNWAY_CONFIG: file }), /Configuration.*custom.json/);
});

test('environment overrides JSON settings and --notify overrides disabled settings', () => {
  const config = { notifications: { enabled: true, thresholds: { '5h': 30, week: 25, month: 5 }, repeatSeconds: 1800 } };
  assert.deepEqual(alertConfig({}, [], config), { enabled: true, thresholds: { '5h': 30, week: 25, month: 5 }, repeatSeconds: 1800 });
  assert.equal(alertConfig({ LLM_RUNWAY_NOTIFY: '0' }, [], config).enabled, false);
  const overridden = alertConfig({ LLM_RUNWAY_NOTIFY: '0', LLM_RUNWAY_ALERT_WEEK: '12', LLM_RUNWAY_ALERT_REPEAT_SECONDS: '0' }, ['--notify'], config);
  assert.equal(overridden.enabled, true);
  assert.equal(overridden.thresholds.week, 12);
  assert.equal(overridden.repeatSeconds, 0);
  assert.throws(() => alertConfig({}, [], { notifications: { enabled: 'true' } }), /notifications.enabled/);
  assert.throws(() => alertConfig({}, [], { notifications: { enabled: true, thresholds: [] } }), /notifications.thresholds/);
});

function fixture(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-runway-alert-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.sqlite');
  const config = alertConfig({ LLM_RUNWAY_NOTIFY: '1', ...env }, []);
  const sent = [];
  const open = () => {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  };
  const send = (...args) => sent.push(args);
  const poll = (remaining, now, resetsAt = 10000) => notifyResults([
    { name: 'claude', value: { fiveHour: { remaining, resetsAt } } },
  ], config, open, send, now);
  return { config, sent, open, send, poll, file };
}

test('alerts are opt-in, have independent thresholds, and use strict unrounded comparisons', () => {
  assert.equal(alertConfig({}, []).enabled, false);
  const config = alertConfig({ LLM_RUNWAY_ALERT_5H: '30', LLM_RUNWAY_ALERT_WEEK: '25', LLM_RUNWAY_ALERT_MONTH: '5' }, ['--notify']);
  assert.equal(isLow({ remaining: 29.9 }, '5h', config), true);
  assert.equal(isLow({ remaining: 30 }, '5h', config), false);
  assert.equal(isLow({ remaining: 24 }, 'opus_week', config), true);
  assert.equal(isLow({ remaining: 6 }, 'month', config), false);
  assert.equal(isLow(null, 'week', config), false);
  assert.equal(isLow({ remaining: 0 }, 'week', alertConfig({}, [])), false);
});

test('invalid enabled configuration fails early; zero thresholds and repeats are valid', () => {
  for (const [name, value] of [['LLM_RUNWAY_ALERT_5H', '101'], ['LLM_RUNWAY_ALERT_WEEK', '-1'], ['LLM_RUNWAY_ALERT_MONTH', ''], ['LLM_RUNWAY_ALERT_REPEAT_SECONDS', 'Infinity']]) {
    assert.throws(() => alertConfig({ [name]: value }, ['--notify']), new RegExp(name));
  }
  assert.equal(alertConfig({ LLM_RUNWAY_ALERT_REPEAT_SECONDS: '0' }, ['--notify']).repeatSeconds, 0);
  assert.equal(isLow({ remaining: 0 }, '5h', alertConfig({ LLM_RUNWAY_ALERT_5H: '0' }, ['--notify'])), false);
});

test('first low reading notifies, subsequent processes suppress it until the repeat interval', (t) => {
  const { poll, sent } = fixture(t, { LLM_RUNWAY_ALERT_REPEAT_SECONDS: '60' });
  poll(20, 1000);
  poll(19, 1001);
  poll(10, 1060);
  assert.equal(sent.length, 1);
  poll(9, 1061);
  assert.equal(sent.length, 2);
});

test('zero repeats notify once until recovery or a new reset cycle, allowing reset-time drift', (t) => {
  const { poll, sent } = fixture(t, { LLM_RUNWAY_ALERT_REPEAT_SECONDS: '0' });
  poll(10, 1000);
  poll(9, 20000, 11000);
  assert.equal(sent.length, 1);
  poll(20, 20001, 11000);
  poll(19, 20002, 11000);
  assert.equal(sent.length, 2);
  poll(5, 20003, 30000);
  assert.equal(sent.length, 3);
});

test('provider and window alerts are independent; missing meters do not re-arm', (t) => {
  const { config, open, send, sent, poll } = fixture(t);
  poll(10, 1000);
  notifyResults([{ name: 'claude', value: { fiveHour: null, weekly: { remaining: 14 } } },
    { name: 'opencode', value: { monthly: { remaining: 9 }, fiveHour: { remaining: 19 } } }], config, open, send, 1001);
  poll(9, 1002);
  assert.deepEqual(sent.map(([provider, window]) => [provider, window]), [
    ['claude', '5h'], ['claude', 'week'], ['opencode', 'month'], ['opencode', '5h'],
  ]);
});

test('failed delivery is retried and does not stop another meter notifying', (t) => {
  const { config, open, send, sent, poll } = fixture(t);
  const errors = [];
  const original = console.error;
  const { isTTY } = process.stderr;
  console.error = (message) => errors.push(message);
  process.stderr.isTTY = true;
  try {
    notifyResults([{ name: 'claude', value: { fiveHour: { remaining: 10 }, weekly: { remaining: 10 } } }], config, open,
      (...args) => { if (args[1] === '5h') throw new Error('notifier unavailable'); send(...args); }, 1000);
  } finally {
    console.error = original;
    process.stderr.isTTY = isTTY;
  }
  assert.match(errors[0], /notifier unavailable/);
  poll(9, 1001);
  assert.deepEqual(sent.map((args) => args[1]), ['week', '5h']);
});

test('changing a threshold re-evaluates an existing low alert', (t) => {
  const { config, open, send, sent, poll } = fixture(t);
  poll(10, 1000);
  config.thresholds['5h'] = 25;
  notifyResults([{ name: 'claude', value: { fiveHour: { remaining: 10 } } }], config, open, send, 1001);
  assert.equal(sent.length, 2);
});

test('live CLI marks each low quota and notifies independently of history recording', (t) => {
  const { file } = fixture(t);
  const script = `
    process.argv = [process.execPath, ${JSON.stringify(path.join(__dirname, 'llm-runway.js'))}, '--provider', 'zai', '--notify'];
    global.fetch = async (url) => ({ ok: true, json: async () => url.includes('anthropic')
      ? { five_hour: { utilization: 75 } } : ({ limits: [
      { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 81 },
      { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 85 }
    ] }) });
    require('node:child_process').execFileSync = (command, args) => {
      if (command !== 'notify-send') throw new Error(command);
      console.error(JSON.stringify(args));
    };
    require('node:module').runMain();
  `;
  const run = () => spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: {
    ...process.env, ZAI_API_KEY: 'test-only', LLM_RUNWAY_HISTORY: '0', LLM_RUNWAY_HISTORY_DB: file,
    LLM_RUNWAY_ALERT_5H: '20', LLM_RUNWAY_ALERT_WEEK: '15', LLM_RUNWAY_ALERT_REPEAT_SECONDS: '0',
  } });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), '5h: ⚡19% | week: 15%');
  assert.match(first.stderr, /zai 5h quota low/);
  assert.equal(run().stderr.includes('quota low'), false);
  const combined = spawnSync(process.execPath, ['-e', script.replace("'zai', '--notify'", "'zai,claude', '--notify'")], {
    encoding: 'utf8', env: {
      ...process.env, ZAI_API_KEY: 'test-only', CLAUDE_CODE_OAUTH_TOKEN: 'test-only',
      LLM_RUNWAY_HISTORY: '0', LLM_RUNWAY_HISTORY_DB: file,
      LLM_RUNWAY_ALERT_5H: '20', LLM_RUNWAY_ALERT_WEEK: '15', LLM_RUNWAY_ALERT_REPEAT_SECONDS: '0',
    },
  });
  assert.equal(combined.status, 0, combined.stderr);
  assert.equal(combined.stdout.trim(), 'Z ⚡19%/15% | CC 25%/n/a');
});

test('concurrent polling processes deliver only one notification', async (t) => {
  const { file } = fixture(t);
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const { alertConfig, notifyResults } = require(${JSON.stringify(path.join(__dirname, 'alerts.js'))});
    notifyResults([{ name: 'claude', value: { fiveHour: { remaining: 10 } } }],
      alertConfig({}, ['--notify']), () => {
        const db = new DatabaseSync(${JSON.stringify(file)});
        db.exec('PRAGMA busy_timeout = 5000');
        return db;
      }, () => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
        console.log('notified');
      }, 1000);
  `;
  const outputs = await Promise.all(Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script]);
    let output = '';
    let error = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { error += data; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code || error.includes('llm-runway: notifications:')) reject(new Error(error));
      else resolve(output);
    });
  })));
  assert.equal(outputs.join(''), 'notified\n');
});
