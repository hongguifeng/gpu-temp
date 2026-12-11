/**
 * Standalone smoke test for the gpu-temp Host half.
 *
 * Runs `apply` against a fake ctx twice per backend: once with no fan backend
 * reachable, and once against a stand-in LibreHardwareMonitor, so the Windows
 * curve loop can be checked without touching fans or a real LHM install.
 *
 * Usage: node test/smoke.mjs [pluginDir]
 */
import { pathToFileURL } from 'node:url';
import { startLhmMock } from './lhm-mock.mjs';

const target = pathToFileURL(`${process.argv[2] ?? '.'}/index.js`).href;
const mod = await import(target);
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  PASS ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`);
    failures.push(name);
  }
}

/** Boot one plugin instance against a fake ctx and return its handles. */
function boot(config) {
  const routes = new Map();
  const cleanups = [];
  const ctx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    webServer: {
      register(spec) {
        routes.set(spec.path, spec.resource);
        return () => {};
      },
    },
  };
  mod.apply(ctx, config);
  return {
    routes,
    stop() {
      for (const cleanup of cleanups) cleanup();
    },
    async state(query = '') {
      const response = await routes.get('/gpu-temp/state')(new Request(`http://x/gpu-temp/state${query}`));
      return response.json();
    },
    async fan(query) {
      const response = await routes.get('/gpu-temp/fan')(new Request(`http://x/gpu-temp/fan${query}`));
      return { status: response.status, body: await response.json() };
    },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

console.log('inject =', JSON.stringify(mod.inject));
console.log('\n[1] no fan backend reachable');
{
  const app = boot({ pollIntervalMs: 1000, timeoutMs: 3000, lhmUrl: 'http://localhost:18099' });
  await wait(600);
  const state = await app.state('?force=1');
  console.log('  state:', JSON.stringify({ ok: state.ok, gpus: state.gpus.length, fan: state.fan }));
  check('gpu snapshot is ok', state.ok === true);
  check('fan reports no backend', state.fan?.supported === false && state.fan?.reason === 'no-lhm', JSON.stringify(state.fan));
  const apply = await app.fan('?mode=auto');
  check('write is refused with no backend', apply.status === 400 && apply.body.code === 'no-lhm', JSON.stringify(apply.body));
  app.stop();
}

console.log('\n[2] LibreHardwareMonitor reachable');
{
  const mock = await startLhmMock({ port: 18085, channels: 7, defaultDuty: 40, defaultRpm: 1200 });
  const app = boot({
    pollIntervalMs: 1000,
    timeoutMs: 3000,
    lhmUrl: 'http://localhost:18085',
    fanChannel: 1,
    fanMode: 'manual',
    fanCurve: '40:20,80:100',
  });
  await wait(700);
  const first = await app.state('?force=1');
  console.log('  fan:', JSON.stringify(first.fan));
  console.log('  writes:', JSON.stringify(mock.state.writes));
  check('fan channel is writable', first.fan?.supported === true && first.fan?.source === 'lhm', JSON.stringify(first.fan));
  check('channel name is reported', first.fan?.channelName === 'Fan #1', String(first.fan?.channelName));
  check('curve drove the channel', first.fan?.duty === 20, String(first.fan?.duty));
  check('mock received the duty', mock.state.controls[0] === 20, String(mock.state.controls[0]));
  check('tachometer reading is exposed', first.fan?.rpm === 1200, String(first.fan?.rpm));
  check('mode is manual', first.fan?.mode === 'manual', String(first.fan?.mode));

  const applied = await app.fan('?curve=30:100,40:100&mode=manual');
  console.log('  apply ->', applied.status, JSON.stringify(applied.body));
  check('curve apply is accepted', applied.status === 200 && applied.body.ok === true, JSON.stringify(applied.body));
  check('new curve is enforced', mock.state.controls[0] === 100, JSON.stringify(mock.state.writes.at(-1)));

  // Something else (the firmware, another tool) moving the duty must be noticed:
  // lastDuty then describes a value the chip no longer has, and comparing the
  // target against it would never trigger a rewrite.
  mock.state.controls[0] = 67;
  mock.state.writes.length = 0;
  const retake = await app.state('?force=1');
  console.log('  after external move ->', JSON.stringify({ duty: retake.fan?.duty, writes: mock.state.writes }));
  check('external takeover is re-taken', mock.state.controls[0] === 100, String(mock.state.controls[0]));
  check('re-taken duty is reported', retake.fan?.duty === 100, String(retake.fan?.duty));

  const bad = await app.fan('?curve=40:20&mode=manual');
  check('one-point curve is refused', bad.status === 400 && bad.body.code === 'bad-curve', JSON.stringify(bad.body));

  const auto = await app.fan('?mode=auto');
  console.log('  default ->', auto.status, JSON.stringify(auto.body));
  check('default is accepted', auto.status === 200 && auto.body.ok === true, JSON.stringify(auto.body));
  check('channel was handed back', mock.state.writes.at(-1)?.value === null, JSON.stringify(mock.state.writes.at(-1)));

  await app.fan('?curve=30:60,40:60&mode=manual');
  const before = mock.state.writes.length;
  app.stop();
  await wait(150);
  check('unload hands the channel back', mock.state.writes.length > before && mock.state.writes.at(-1)?.value === null, JSON.stringify(mock.state.writes.slice(before)));
  await mock.close();
}

console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
