/* Verifies the logic that was ported from the Python build. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Preflight: a missing module here produces an unreadable MODULE_NOT_FOUND
// stack. Copying a partial src/ over the repo is easy to do by accident —
// dragging a folder in Finder REPLACES it rather than merging, so a partial
// copy silently deletes the files it does not contain. Name them instead.
const REQUIRED = [
  'src/main/index.js', 'src/main/parse.js', 'src/main/forecast.js',
  'src/main/fetcher.js', 'src/main/format.js', 'src/main/store.js',
  'src/main/update.js', 'src/main/trayicon.js',
  'assets/tray/normal.png', 'assets/tray/trayTemplate.png',
  // The preflight guards src/ but used to skip test/, so replacing the test
  // folder took fixtures/ with it and the suite died on a MODULE_NOT_FOUND
  // stack halfway through — interleaved with passing output, which reads like
  // a broken test rather than a missing file. A folder replace can hit any
  // directory in the project, so every directory needs a sentinel here.
  'test/fixtures/usage.json',
];
const root = path.join(__dirname, '..');
const missing = REQUIRED.filter((f) => !fs.existsSync(path.join(root, f)));
if (missing.length) {
  console.error('\nMissing files — the working copy is incomplete:\n');
  for (const f of missing) console.error('  - ' + f);
  console.error('\nRe-copy the full project. If you dragged a folder in Finder,'
    + '\nit replaced the destination instead of merging into it.\n');
  process.exit(1);
}


const {
  extractMeters, looksLikeFreePlan, hasUsageData, CANONICAL_ORDER,
} = require('../src/main/parse');
const { History, forecast, untilReset } = require('../src/main/forecast');

let passed = 0;
const test = (name, fn) => { fn(); console.log('  ✓ ' + name); passed++; };

console.log('parse');

test('extracts session, weekly, opus and fable from a nested payload', () => {
  const meters = extractMeters({
    five_hour: { utilization: 42, resets_at: '2026-08-30T18:00:00+00:00' },
    seven_day: { utilization: 18, resets_at: '2026-09-02T09:00:00+00:00' },
    seven_day_opus: { utilization: 3, resets_at: '2026-09-02T09:00:00+00:00' },
    limits: [
      { type: 'weekly_scoped', model: 'fable', utilization: 7 },
      { type: 'weekly_scoped', model: 'opus', utilization: 3 },
    ],
  });
  const keys = meters.map((m) => m.key);
  assert.deepStrictEqual(keys, ['session', 'weekly', 'weekly_opus', 'fable']);
  // limits[] covers fable/opus; session and weekly are rescued from the top level.
  assert.strictEqual(meters[0].short, 'S');
  assert.strictEqual(meters[3].pct, 7);
});

test('pickPct rule: utilization 1 stays 1%, never 100%', () => {
  assert.strictEqual(extractMeters({ five_hour: { utilization: 1 } })[0].pct, 1);
});

test('derives a percentage from used/limit counts', () => {
  const [m] = extractMeters({ five_hour: { used: 25, limit: 200 } });
  assert.strictEqual(m.pct, 12.5);
});

test('a shallower path beats a nested duplicate', () => {
  const meters = extractMeters({
    five_hour: { utilization: 40 },
    nested: { deep: { five_hour: { utilization: 99 } } },
  });
  assert.strictEqual(meters.find((m) => m.key === 'session').pct, 40);
});

test('unknown shapes survive as raw meters instead of vanishing', () => {
  const meters = extractMeters({ mystery_window: { utilization: 5 } });
  assert.strictEqual(meters.length, 1);
  assert.strictEqual(meters[0].known, false);
});

test('empty and malformed payloads return nothing rather than throwing', () => {
  assert.deepStrictEqual(extractMeters(null), []);
  assert.deepStrictEqual(extractMeters({}), []);
  assert.deepStrictEqual(extractMeters({ five_hour: { utilization: 'x' } }), []);
});

console.log('forecast');

const now = 1750000000;

test('creeping resets_at is not treated as a reset', () => {
  const h = new History();
  h.add(50, now, 120, now);
  assert.strictEqual(h.add(51, now + 7, 120, now + 60), false);
});

test('a large forward jump in resets_at is a reset', () => {
  const h = new History();
  h.add(50, now, 120, now);
  assert.strictEqual(h.add(48, now + 5 * 3600, 120, now + 120), true);
});

test('a collapse in percentage is a reset', () => {
  const h = new History();
  h.add(80, now, 120, now);
  assert.strictEqual(h.add(2, now + 10, 120, now + 60), true);
});

test('rate needs enough samples over enough time', () => {
  const h = new History();
  h.add(10, now, 120, now);
  h.add(12, now, 120, now + 60);
  assert.strictEqual(h.ratePerHour(), null);
});

test('regression recovers a known slope', () => {
  const h = new History();
  for (let i = 0; i < 6; i++) h.add(10 + i * 4, now, 120, now - 3600 + i * 600);
  assert.strictEqual(Math.round(h.ratePerHour()), 24);
});

test('forecast defers to the reset when it lands first', () => {
  const h = new History();
  for (let i = 0; i < 6; i++) h.add(10 + i * 4, now, 120, now - 3600 + i * 600);
  assert.match(forecast(30, h, now + 900, now), /resets first/);
  assert.match(forecast(30, h, now + 4 * 3600, now), /at current pace/);
});

test('reads the real payload: Session, Weekly and Fable — no codenames', () => {
  // Captured from a live account. Two traps here:
  //  1. limits[] entries use `percent`, not `utilization`.
  //  2. the top level carries internal codenames (nimbus_quill, tangelo,
  //     cinder_cove...) that must never reach the menu.
  const raw = require('./fixtures/usage.json');
  const meters = extractMeters(raw);
  assert.deepStrictEqual(meters.map((m) => m.label), ['Session', 'Weekly', 'Fable']);
  assert.strictEqual(meters[0].pct, 6);
  assert.strictEqual(meters.find((m) => m.label === 'Fable').pct, 0);
});

test('internal codenames never surface as meters', () => {
  const raw = require('./fixtures/usage.json');
  const labels = extractMeters(raw).map((m) => m.label.toLowerCase());
  for (const codename of ['nimbus quill', 'tangelo', 'iguana necktie', 'cinder cove',
                          'amber ladder', 'juniper tide', 'spend'])
    assert.ok(!labels.includes(codename), codename + ' leaked into the menu');
});

test('inactive windows are flagged, not hidden', () => {
  const raw = require('./fixtures/usage.json');
  const fable = extractMeters(raw).find((m) => m.label === 'Fable');
  assert.strictEqual(fable.isActive, false);
});

test('limits[] wins over the top-level block for the same window', () => {
  const meters = extractMeters({
    five_hour: { utilization: 99 },
    limits: [{ kind: 'session', percent: 6, is_active: true }],
  });
  assert.strictEqual(meters.length, 1);
  assert.strictEqual(meters[0].pct, 6, 'limits[] value must win, not 99');
});

test('a window limits[] omits is still rescued from the top level', () => {
  const meters = extractMeters({
    five_hour: { utilization: 42 },
    nimbus_quill: { utilization: 3 },
    limits: [{ kind: 'weekly_all', percent: 8 }],
  });
  const byKey = Object.fromEntries(meters.map((m) => [m.key, m.pct]));
  assert.strictEqual(byKey.weekly, 8);
  assert.strictEqual(byKey.session, 42, 'session must not be lost');
  assert.ok(!meters.some((m) => /nimbus/i.test(m.label)), 'codename must stay out');
});

test('falls back to the tree-walk when limits[] is absent', () => {
  const meters = extractMeters({ five_hour: { utilization: 42 } });
  assert.strictEqual(meters[0].key, 'session');
  assert.strictEqual(meters[0].pct, 42);
});

test('spend and extra_usage are not usage windows', () => {
  const meters = extractMeters({
    five_hour: { utilization: 5 },
    spend: { percent: 80 },
    extra_usage: { utilization: 50 },
  });
  assert.deepStrictEqual(meters.map((m) => m.key), ['session']);
});

test('scoped model limits do not collapse into one another', () => {
  // Regression: scope.model.display_name was never read, so every
  // `weekly_scoped` entry matched the generic "weekly" hint and overwrote the
  // previous one — Fable disappeared whenever another scoped model appeared.
  const meters = extractMeters({
    five_hour: { utilization: 5 },
    seven_day: { utilization: 18 },
    limits: [
      { type: 'weekly_scoped', scope: { model: { display_name: 'Fable' } }, utilization: 7 },
      { type: 'weekly_scoped', scope: { model: { display_name: 'Nimbus Quill' } }, utilization: 3 },
    ],
  });
  const byLabel = Object.fromEntries(meters.map((m) => [m.label, m.pct]));
  assert.strictEqual(byLabel['Fable'], 7, 'Fable must survive');
  assert.strictEqual(byLabel['Nimbus Quill'], 3, 'unknown model must survive');
  assert.strictEqual(byLabel['Weekly'], 18, 'overall weekly must not be overwritten');
});

test('an unannounced model is title-cased, not shown as a raw key', () => {
  const [m] = extractMeters({ nimbus_quill: { utilization: 12 } });
  assert.strictEqual(m.label, 'Nimbus Quill');
});

test('Fable is still found when named at the top level', () => {
  const meters = extractMeters({ fable_weekly: { utilization: 9 } });
  assert.strictEqual(meters[0].key, 'fable');
});

test('long windows read in days, not three-digit hours', () => {
  const now = 1750000000;
  assert.strictEqual(untilReset(now + 161 * 3600 + 240, now), 'in 6d 17h');
  assert.strictEqual(untilReset(now + 4 * 3600 + 34 * 60, now), 'in 4h 34m');
  assert.strictEqual(untilReset(now + 45 * 60, now), 'in 45m');
  assert.strictEqual(untilReset(now + 48 * 3600, now), 'in 2d');
});

test('a paid payload is never mistaken for a free plan', () => {
  assert.strictEqual(looksLikeFreePlan(require('./fixtures/usage.json')), false);
});

test('an all-null response is recognised as a free plan', () => {
  assert.ok(looksLikeFreePlan({ five_hour: null, seven_day: null, limits: [] }));
  assert.ok(looksLikeFreePlan({ five_hour: null, seven_day: null }));
});

test('zero usage on a paid plan is not a free plan', () => {
  // 0% is a real reading. Treating it as "free" would blank out a paid user
  // who simply has not sent anything yet this window.
  assert.strictEqual(looksLikeFreePlan({ five_hour: { utilization: 0 }, limits: [] }), false);
  assert.strictEqual(looksLikeFreePlan({ limits: [{ kind: 'session', percent: 0 }] }), false);
});

test('an unrecognised response is a parser failure, not a free plan', () => {
  // These must surface as "report this", never as "upgrade your plan".
  assert.strictEqual(looksLikeFreePlan({ something_new: { pct: 5 } }), false);
  assert.strictEqual(looksLikeFreePlan({}), false);
  assert.strictEqual(looksLikeFreePlan(null), false);
});

console.log('tray icon');

const { renderBadge, digitsFor, trayGuid } = require('../src/main/trayicon');

test('badge buffer is the right size and fully BGRA', () => {
  const { buffer, width, height } = renderBadge(42, 'normal', 32);
  assert.strictEqual(width, 32);
  assert.strictEqual(height, 32);
  assert.strictEqual(buffer.length, 32 * 32 * 4);
});

test('three digits cannot fit, so 100+ becomes a marker', () => {
  // The notification area renders at 16 logical px whatever the DPI. "100"
  // there is unreadable, so it must not be attempted.
  assert.strictEqual(digitsFor(100), '!!');
  assert.strictEqual(digitsFor(137), '!!');
  assert.strictEqual(digitsFor(99), '99');
  assert.strictEqual(digitsFor(99.6), '!!');
  assert.strictEqual(digitsFor(0), '0');
  assert.strictEqual(digitsFor(-5), '0');
});

test('severity changes the badge colour', () => {
  const px = (sev) => {
    const b = renderBadge(50, sev, 32).buffer;
    const i = (16 * 32 + 3) * 4;      // inside the fill, clear of the digits
    return [b[i + 2], b[i + 1], b[i]]; // BGRA -> RGB
  };
  assert.notDeepStrictEqual(px('normal'), px('danger'));
  assert.notDeepStrictEqual(px('warn'), px('danger'));
  assert.deepStrictEqual(px('danger'), [0xe2, 0x4c, 0x3e]);
});

test('digits are opaque white so they read on any taskbar', () => {
  const { buffer } = renderBadge(88, 'normal', 32);
  let white = 0;
  for (let i = 0; i < buffer.length; i += 4) {
    if (buffer[i] > 250 && buffer[i + 1] > 250 && buffer[i + 2] > 250 && buffer[i + 3] === 255) white++;
  }
  assert.ok(white > 60, `expected solid white glyph pixels, found ${white}`);
});

test('corners stay transparent so the badge looks rounded', () => {
  const { buffer } = renderBadge(50, 'normal', 32);
  assert.strictEqual(buffer[3], 0, 'top-left corner should be transparent');
});

test('a badge without a reading shows a dash, not 0', () => {
  assert.strictEqual(digitsFor(null), '-');
  assert.notDeepStrictEqual(renderBadge(null).buffer, renderBadge(0).buffer);
});

test('badge GUIDs are stable, distinct, and follow the executable path', () => {
  const exe = 'C:\\Apps\\Claude Usage Meter.exe';
  const guids = CANONICAL_ORDER.map((key) => trayGuid(exe, key));
  for (const guid of guids) {
    assert.match(guid, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  assert.strictEqual(new Set(guids).size, guids.length);
  assert.strictEqual(trayGuid(exe.toUpperCase(), 'session'), guids[0]);
  assert.notStrictEqual(trayGuid('D:\\Other\\app.exe', 'session'), guids[0]);
});

console.log('badges');

const { badgeKeys } = require('../src/main/format');
const reading = (...keys) => keys.map((key) => ({ key, pct: 1 }));

test('any combination of badges can be shown, including none or all', () => {
  const all = reading(...CANONICAL_ORDER);
  for (let mask = 0; mask < 2 ** CANONICAL_ORDER.length; mask++) {
    const show = CANONICAL_ORDER.filter((_, i) => mask & (1 << i));
    assert.deepStrictEqual(badgeKeys(all, show, []), show);
  }
});

test('badges survive a gap in readings but not a limit that is gone', () => {
  const show = ['session', 'weekly'];
  assert.deepStrictEqual(badgeKeys([], show, show), show);
  assert.deepStrictEqual(badgeKeys([], show, []), []);
  assert.deepStrictEqual(badgeKeys([], ['weekly'], show), ['weekly']);
  assert.deepStrictEqual(badgeKeys(reading('session'), show, show), ['session']);
});

console.log('oauth');

// fetcher.js requires 'electron', which does not exist under plain node. Serve
// a stub straight from memory rather than writing one to disk — the previous
// version hardcoded /tmp, which on Windows resolves to a D:\tmp that is not
// there, and the whole suite died on the CI runner.
const Module = require('module');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cum-test-'));
const electronStub = {
  app: { getPath: () => userData },
  BrowserWindow: class {},
  session: { fromPartition: () => ({ getUserAgent: () => 'Chrome/128' }) },
  shell: { openExternal() {} },
};
const _load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'electron' ? electronStub : _load.call(this, request, ...rest);
};
const { hostAllowed, rankOrgs } = require('../src/main/fetcher');
const { Store } = require('../src/main/store');
Module._load = _load;

test('Google OAuth popups are allowed to open in-app', () => {
  assert.ok(hostAllowed('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'));
  assert.ok(hostAllowed('https://accounts.youtube.com/accounts/SetSID'));
});

test('Claude and other sign-in providers allowed', () => {
  for (const u of ['https://claude.ai/login', 'https://appleid.apple.com/auth',
                   'https://login.microsoftonline.com/common'])
    assert.ok(hostAllowed(u), u);
});

test('unrelated links are pushed out to the real browser', () => {
  for (const u of ['https://example.com', 'https://github.com/x'])
    assert.ok(!hostAllowed(u), u);
});

test('lookalike domains and non-http schemes are rejected', () => {
  for (const u of ['https://accounts.google.com.evil.tld/x', 'https://fakeclaude.ai.co/x',
                   'javascript:alert(1)', 'file:///etc/passwd'])
    assert.ok(!hostAllowed(u), u);
});

console.log('\norg selection');

// The v1.0.3 bug, verbatim: a Team member's account. Both orgs advertise
// `chat`, so the old scoring tied and kept whichever came first — the personal
// org, which reports no usage. The account was then declared "Free plan".
const TEAM_ACCOUNT = [
  { uuid: 'personal-1', name: 'Sanjay', capabilities: ['chat'] },
  { uuid: 'team-1', name: 'Acme Inc', capabilities: ['chat', 'claude_team'], member_count: 12 },
];

test('a Team workspace outranks the personal org it ties with', () => {
  assert.strictEqual(rankOrgs(TEAM_ACCOUNT)[0].uuid, 'team-1');
});

test('ordering from the API cannot decide the plan', () => {
  // Same two orgs, reversed. The old reduce() returned a different winner for
  // each order; ranking must not.
  const forward = rankOrgs(TEAM_ACCOUNT)[0].uuid;
  const reversed = rankOrgs([...TEAM_ACCOUNT].reverse())[0].uuid;
  assert.strictEqual(forward, reversed);
});

test('an Enterprise seat is preferred over a personal org', () => {
  const ranked = rankOrgs([
    { uuid: 'p', name: 'Me', capabilities: ['chat'] },
    { uuid: 'e', name: 'BigCo', capabilities: ['chat', 'claude_enterprise'] },
  ]);
  assert.strictEqual(ranked[0].uuid, 'e');
});

test('an unannounced claude_* tier still counts as paid', () => {
  const ranked = rankOrgs([
    { uuid: 'p', name: 'Me', capabilities: ['chat'] },
    { uuid: 'x', name: 'New Tier', capabilities: ['chat', 'claude_max_20x'] },
  ]);
  assert.strictEqual(ranked[0].uuid, 'x');
});

test('an API-only console org never wins over a chat org', () => {
  const ranked = rankOrgs([
    { uuid: 'api-1', name: 'Console', capabilities: ['api'] },
    { uuid: 'chat-1', name: 'Me', capabilities: ['chat'] },
  ]);
  assert.strictEqual(ranked[0].uuid, 'chat-1');
  assert.strictEqual(ranked[ranked.length - 1].uuid, 'api-1');
});

test('every org is kept as a probe candidate, not just the winner', () => {
  // The prober needs the whole list — the heuristic is a starting order, and
  // the org that actually returns usage is the one that wins.
  assert.strictEqual(rankOrgs(TEAM_ACCOUNT).length, 2);
});

test('orgs without a uuid or capabilities do not crash the ranking', () => {
  const ranked = rankOrgs([null, {}, { id: 'legacy', name: 'Old' }, 'nonsense']);
  assert.strictEqual(ranked.length, 1);
  assert.strictEqual(ranked[0].uuid, 'legacy');
});

test('empty and malformed org lists rank to nothing', () => {
  for (const input of [[], null, undefined, {}]) {
    assert.deepStrictEqual(rankOrgs(input), []);
  }
});

test('hasUsageData agrees with the meters the UI shows', () => {
  assert.strictEqual(hasUsageData(require('./fixtures/usage.json')), true);
  assert.strictEqual(hasUsageData({ five_hour: null, seven_day: null, limits: [] }), false);
  assert.strictEqual(hasUsageData(null), false);
});

console.log('\nsettings');

const openStore = (config) => {
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify(config));
  return new Store();
};
const V3 = {
  settingsVersion: 3, orgUuid: 'team-1', orgName: 'Acme Inc', orgPinnedByUser: true,
  startAtLogin: false, firstRunDone: true, pollSeconds: 60,
};

test('single mode migrates to one badge and leaves other settings alone', () => {
  const { data } = openStore({ ...V3, windowsTrayMode: 'single', show: ['weekly', 'fable'] });
  assert.deepStrictEqual(data.show, ['weekly']);
  assert.ok(!('windowsTrayMode' in data));
  for (const key of Object.keys(V3).filter((k) => k !== 'settingsVersion')) {
    assert.strictEqual(data[key], V3[key], key);
  }
});

test('per-meter mode keeps every badge that was ticked', () => {
  const show = ['session', 'weekly', 'weekly_opus', 'fable'];
  assert.deepStrictEqual(openStore({ ...V3, windowsTrayMode: 'per-meter', show }).data.show, show);
});

test('turning every badge off survives a restart', () => {
  openStore({ ...V3, windowsTrayMode: 'single', show: ['weekly'] }).set('show', []);
  assert.deepStrictEqual(new Store().get('show'), []);
});

fs.rmSync(userData, { recursive: true, force: true });

console.log(`\n${passed} passed`);
