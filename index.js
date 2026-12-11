/**
 * Host half of the GPU temperature bundle.
 *
 * Polls `nvidia-smi` for die/memory temperature plus clocks/power/link, and, on
 * Linux, reads the motherboard fan channel (nct6798 pwm N) and speaks to the
 * privileged `gpu-fan-control` daemon over its Unix socket so the Web UI can
 * change the fan curve without running as root.
 *
 * Windows has no sysfs hwmon node and no Unix socket daemon, so PWM control is
 * reported as unavailable there and the panel falls back to the read-only fan
 * speed the driver exposes through `nvidia-smi --query-gpu=fan.speed`.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';

/** Read-only snapshot route consumed by the Client half. */
const ROUTE_PATH = '/gpu-temp/state';
/** Fan curve route (a read, or query parameters that apply one). */
const FAN_PATH = '/gpu-temp/fan';
/** Fan daemon socket; its default only exists on Linux. */
const DEFAULT_SOCKET = '/run/gpu-fan-control.sock';
/** LibreHardwareMonitor's HTTP listener, the Windows fan backend. */
const DEFAULT_LHM_URL = 'http://127.0.0.1:8085';
/** Curve used before the user applies one. */
const DEFAULT_CURVE = '40:20,50:30,60:45,70:75,80:100';
/** The daemon and the panel both reject longer curves. */
const MAX_CURVE_POINTS = 8;
/** Fan backends: Linux sysfs plus socket daemon, or LHM's HTTP control route. */
const BACKENDS = ['auto', 'hwmon', 'lhm', 'off'];
/** Supervisor chips the nct6775 driver may bind. */
const HWMON_NAMES = ['nct6798', 'nct6799', 'nct6775', 'nct6776', 'nct6779', 'nct6796'];
/** Cells `parseQuery` needs before it trusts a line; one more than the core fields. */
const MIN_CELLS = 7;
/** PWM control needs sysfs hwmon plus a Unix socket, so it is Linux-only. */
const FAN_CONTROL_PLATFORM = process.platform === 'linux';
/** Fields asked from nvidia-smi, in display order. */
const QUERY_FIELDS = [
  'index',
  'name',
  'temperature.gpu',
  'clocks.sm',
  'power.draw',
  'pcie.link.gen.current',
  'pcie.link.width.current',
  // Appended, so the indexes above stay stable for `parseQuery`.
  'memory.used',
  'memory.total',
  'fan.speed',
];

/** Required service: the HTTP carrier that serves the snapshot route. */
export const inject = ['webServer'];

function clampNumber(value, fallback, min, max) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Install locations worth trying, most specific first.
 *
 * Windows ships the tool inside `System32` from the driver onward; the legacy
 * `NVIDIA Corporation\NVSMI` directory only exists for pre-R465 packages. WSL
 * exposes the Windows driver under `/usr/lib/wsl/lib`.
 */
function smiCandidates() {
  const candidates = [];
  const programFiles = process.env['ProgramFiles'];
  if (typeof programFiles === 'string' && programFiles !== '') {
    candidates.push(path.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'));
  }
  const systemRoot = process.env['SystemRoot'] ?? process.env['WINDIR'];
  if (typeof systemRoot === 'string' && systemRoot !== '') {
    candidates.push(path.join(systemRoot, 'System32', 'nvidia-smi.exe'));
  }
  if (process.platform === 'linux') {
    candidates.push('/usr/lib/wsl/lib/nvidia-smi', '/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi');
  }
  return candidates;
}

/**
 * Pick the executable to spawn.
 *
 * An absolute path is used when one is configured or discovered, because a
 * driver update can move the tool; the bare name is the last resort, resolved
 * through `PATH` (and `PATHEXT` on Windows) by the spawn itself.
 * @param explicit - Configured `smi` path, or null when the config omits it.
 */
function resolveSmi(explicit) {
  if (explicit !== null) return { command: explicit, source: 'config' };
  for (const candidate of smiCandidates()) {
    if (existsSync(candidate)) return { command: candidate, source: 'path' };
  }
  return { command: process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi', source: 'name' };
}

/**
 * Spawn a command without throwing, so a missing or failing tool becomes a
 * snapshot instead of an unhandled rejection.
 * @param command - Executable path or name.
 * @param args - Argument list.
 * @param timeoutMs - Kill the process after this long.
 */
function run(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      // `windowsHide` matters on Windows: without it every poll flashes a
      // console window out of the GUI host process.
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        resolve(error
          ? {
              error: error.message || String(error),
              code: typeof error.code === 'string' ? error.code : null,
              // `timeout` surfaces as a kill, not as an errno.
              killed: error.killed === true,
            }
          : { stdout: String(stdout) });
      },
    );
  });
}

function num(value) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

/** LHM serializes `RawValue` both as a number and as text like `39.6 %`. */
function numeric(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') return num(value);
  return null;
}

/**
 * One readable line out of a spawn failure.
 *
 * `execFile` prefixes its own `Command failed: <full argv>`, which is far too
 * long for the panel's tooltip, and puts the tool's stderr after it.
 * @param error - Error message from the spawn callback.
 */
function briefError(error) {
  const text = String(error);
  const body = text.startsWith('Command failed:') ? text.slice(text.indexOf('\n') + 1).trim() : text;
  const line = (body === '' ? text : body)
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' ');
  return line.length > 180 ? `${line.slice(0, 180)}…` : line;
}

function findHwmon() {
  let dirs = [];
  try {
    dirs = readdirSync('/sys/class/hwmon', { withFileTypes: true }).map((e) => `/sys/class/hwmon/${e.name}`);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    try {
      if (HWMON_NAMES.includes(readFileSync(`${dir}/name`, 'utf8').trim())) return dir;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function readAttr(dir, name) {
  try {
    return readFileSync(`${dir}/${name}`, 'utf8').trim();
  } catch {
    return null;
  }
}

/** Read the controlled fan channel; null when no Super I/O or channel. */
function readFan(channel) {
  const dir = findHwmon();
  if (dir === null) return null;
  const pwm = num(readAttr(dir, `pwm${channel}`));
  const rpm = num(readAttr(dir, `fan${channel}_input`));
  if (pwm === null) return null;
  return {
    channel,
    pwm,
    duty: Math.round((pwm / 255) * 1000) / 10,
    rpm,
    manual: readAttr(dir, `pwm${channel}_enable`) === '1',
  };
}

/** Highest `fan.speed` the driver reports, or null when no card exposes one. */
function maxGpuFan(gpus) {
  let best = null;
  for (const gpu of gpus) {
    if (typeof gpu.fan === 'number' && Number.isFinite(gpu.fan) && (best === null || gpu.fan > best)) {
      best = gpu.fan;
    }
  }
  return best;
}

/**
 * One request/response line on the fan daemon socket.
 *
 * A Unix socket path also covers Windows named pipes (`\\.\pipe\name`), so a
 * user-supplied `socket` still reaches any compatible daemon on that platform.
 */
function socketCommand(path, message, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ path });
    let buffer = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish({ ok: false, code: 'daemon-timeout', error: 'socket timeout' }));
    socket.on('connect', () => socket.write(`${JSON.stringify(message)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n')[0];
      if (line.trim() === '') return;
      try {
        finish(JSON.parse(line));
      } catch {
        finish({ ok: false, code: 'bad-reply', error: 'bad daemon reply' });
      }
    });
    socket.on('error', (error) => {
      const missing = error.code === 'ENOENT' || error.code === 'ECONNREFUSED' || error.code === 'EPIPE';
      finish({ ok: false, code: missing ? 'no-daemon' : 'socket', error: error.message });
    });
    socket.on('close', () => finish({ ok: false, code: 'closed', error: 'daemon closed' }));
  });
}

/**
 * Parse `nvidia-smi --query-gpu=... --format=csv,noheader,nounits` lines.
 * @returns the cards plus how many non-empty lines the tool printed, so an
 *   unrecognizable answer is distinguishable from an empty machine.
 */
function parseQuery(stdout) {
  const gpus = [];
  let lines = 0;
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    lines += 1;
    const cells = line.split(',').map((cell) => cell.trim());
    if (cells.length < MIN_CELLS) continue;
    const index = num(cells[0]);
    if (index === null) continue;
    gpus.push({
      index,
      name: cells[1] ?? '',
      temp: num(cells[2]),
      clock: num(cells[3]),
      power: num(cells[4]),
      gen: num(cells[5]),
      width: num(cells[6]),
      memUsed: num(cells[7]),
      memTotal: num(cells[8]),
      fan: num(cells[9]),
      memTemp: null,
    });
  }
  return { gpus, lines };
}

/** Pull `Memory Current Temp` out of `nvidia-smi -q -d TEMPERATURE`. */
function parseMemoryTemp(stdout, gpus) {
  const matches = [...stdout.matchAll(/Memory Current Temp\s*:\s*(\d+)\s*C/g)];
  matches.forEach((match, i) => {
    if (gpus[i]) gpus[i].memTemp = num(match[1]);
  });
}

/** Normalize the daemon's point list into `t:d,t:d` text. */
function curveText(points) {
  if (!Array.isArray(points)) return '';
  return points.map((p) => `${Number(p[0])}:${Number(p[1])}`).join(',');
}

/**
 * Parse `temp:duty,temp:duty` into sorted points, with the same limits the
 * Linux daemon enforces so both backends accept the same curves.
 * @param text - Curve text from the config or a panel request.
 * @returns sorted `[temperature, duty]` pairs.
 */
function parseCurve(text) {
  const points = [];
  for (const part of String(text).split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const [rawTemp, rawDuty, extra] = trimmed.split(':');
    if (extra !== undefined || rawDuty === undefined) throw new Error(`bad point "${trimmed}", use temp:duty`);
    const temp = Number(rawTemp);
    const duty = Number(rawDuty);
    if (!Number.isFinite(temp) || !Number.isFinite(duty)) throw new Error(`bad number in "${trimmed}"`);
    if (temp < 0 || temp > 115) throw new Error('temperature must be 0..115');
    if (duty < 0 || duty > 100) throw new Error('duty must be 0..100');
    points.push([temp, duty]);
  }
  points.sort((a, b) => a[0] - b[0]);
  if (points.length < 2 || points.length > MAX_CURVE_POINTS) {
    throw new Error(`curve needs 2..${MAX_CURVE_POINTS} points`);
  }
  for (let i = 1; i < points.length; i += 1) {
    if (points[i][0] === points[i - 1][0]) throw new Error('temperatures must increase');
  }
  return points;
}

/** Linear interpolation over a curve, clamped to `lo`..`hi` like the daemon. */
function dutyFor(temp, curve, lo = 15, hi = 100) {
  let duty;
  if (temp <= curve[0][0]) {
    duty = curve[0][1];
  } else if (temp >= curve[curve.length - 1][0]) {
    duty = curve[curve.length - 1][1];
  } else {
    duty = curve[curve.length - 1][1];
    for (let i = 1; i < curve.length; i += 1) {
      const [t0, d0] = curve[i - 1];
      const [t1, d1] = curve[i];
      if (t0 <= temp && temp <= t1) {
        duty = d0 + ((temp - t0) / (t1 - t0)) * (d1 - d0);
        break;
      }
    }
  }
  return Math.max(lo, Math.min(hi, duty));
}

/** Accept `host:port`, `http://host:port/`, and trailing slashes. */
function normalizeBaseUrl(value) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_LHM_URL;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  return withScheme.replace(/\/+$/, '');
}

/** GET or POST a JSON document, without throwing on a broken backend. */
async function httpJson(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    try {
      return { ok: response.ok, status: response.status, body: JSON.parse(text) };
    } catch {
      return { ok: false, status: response.status, error: 'backend did not answer with JSON' };
    }
  } catch (error) {
    return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Collect control and fan sensors from LibreHardwareMonitor's `/data.json`.
 *
 * LHM exposes one `Control` sensor per PWM channel and one `Fan` sensor per
 * tachometer, both under the Super I/O hardware node; the order matches the
 * chip's channel order, so `/control/2` pairs with `/fan/2`.
 * @param tree - Parsed `/data.json`.
 * @returns every control and fan sensor seen, in document order.
 */
function lhmSensors(tree) {
  const controls = [];
  const fans = [];
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (typeof node.SensorId === 'string' && typeof node.Type === 'string') {
      const entry = {
        id: node.SensorId,
        name: typeof node.Text === 'string' ? node.Text : node.SensorId,
        value: numeric(node.RawValue),
      };
      if (node.Type === 'Control') controls.push(entry);
      else if (node.Type === 'Fan') fans.push(entry);
    }
    if (Array.isArray(node.Children)) for (const child of node.Children) walk(child);
  };
  walk(tree);
  return { controls, fans };
}

/** JSON answer shared by both routes. */
function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/**
 * Activate the poller and the routes.
 * @param ctx - Host plugin context.
 * @param config - Resolved row config from the bundle patch.
 */
export function apply(ctx, config = {}) {
  const pollIntervalMs = clampNumber(config.pollIntervalMs, 5_000, 1_000, 60_000);
  const timeoutMs = clampNumber(config.timeoutMs, 4_000, 1_000, 30_000);
  /** Linux sysfs channel; keeps the upstream `pwm6` default. */
  const hwmonChannel = clampNumber(config.fanPwm, 6, 1, 8);
  /** LibreHardwareMonitor `Control #N`, 1-based. */
  const lhmChannel = clampNumber(config.fanChannel, 1, 1, 8);
  const socketPath = typeof config.socket === 'string' && config.socket.trim() !== ''
    ? config.socket.trim()
    : DEFAULT_SOCKET;
  const configuredSmi = typeof config.smi === 'string' && config.smi.trim() !== ''
    ? config.smi.trim()
    : null;
  const backendConfig = typeof config.fanBackend === 'string' && BACKENDS.includes(config.fanBackend)
    ? config.fanBackend
    : 'auto';
  const lhmUrl = normalizeBaseUrl(config.lhmUrl);
  const fanHysteresis = clampNumber(config.fanHysteresis, 2, 0, 100);
  const fanFailMode = config.fanFailMode === 'hold' ? 'hold' : 'default';
  const fanFloor = clampNumber(config.fanMin, 15, 0, 100);
  // A curve that fails validation falls back instead of failing activation.
  let curve;
  try {
    curve = parseCurve(config.fanCurve ?? DEFAULT_CURVE);
  } catch {
    curve = parseCurve(DEFAULT_CURVE);
  }
  /** `auto` leaves the BIOS in charge until the panel applies a curve. */
  let fanMode = config.fanMode === 'manual' ? 'manual' : 'auto';

  /**
   * Which backend may write PWM here.
   *
   * sysfs needs Linux; LibreHardwareMonitor's HTTP control route works on
   * Windows but only while the user runs LHM with its web server enabled.
   */
  const controlBackend = backendConfig === 'off'
    ? null
    : backendConfig === 'lhm'
      ? 'lhm'
      : backendConfig === 'hwmon'
        ? (FAN_CONTROL_PLATFORM ? 'hwmon' : null)
        : (FAN_CONTROL_PLATFORM ? 'hwmon' : 'lhm');

  /** Resolved executable, kept between polls; null forces a fresh lookup. */
  let smi = resolveSmi(configuredSmi);
  let snapshot = Object.freeze({
    ok: false,
    ts: null,
    platform: process.platform,
    gpus: [],
    fan: null,
    error: Object.freeze({ code: 'pending' }),
  });
  let inFlight = null;
  let lastAttempt = 0;
  /** LHM sensor ids, discovered once and re-resolved when they go stale. */
  let lhmControl = null;
  let lhmFan = null;
  /** Last duty written by this plugin, so small swings do not rewrite PWM. */
  let lastDuty = null;
  /** Set while the GPU reading is broken and the backend was handed back. */
  let degraded = false;

  /** Fan shape used whenever no backend can act, keeping the panel readable. */
  function idleFan(gpus, reason) {
    return Object.freeze({
      supported: false,
      reason,
      source: 'gpu',
      duty: maxGpuFan(gpus),
      rpm: null,
      manual: true,
      daemon: false,
      curve: null,
      mode: null,
    });
  }

  /**
   * Describe the Linux hwmon channel, talking to the privileged daemon for the
   * active curve.
   * @param gpus - Parsed cards, for the driver's own fan percentage.
   */
  async function hwmonFan(gpus) {
    const reading = readFan(hwmonChannel);
    if (reading === null) return idleFan(gpus, 'no-hwmon');
    const curveReply = await socketCommand(socketPath, { cmd: 'get_curve' }, 1_000);
    const answered = curveReply.ok === true;
    return Object.freeze({
      ...reading,
      supported: true,
      reason: answered ? null : 'no-daemon',
      source: 'hwmon',
      // The daemon may simply not be running: the channel stays readable, and
      // only applying a curve needs it.
      daemon: answered,
      curve: answered ? curveText(curveReply.curve) : null,
      mode: answered ? curveReply.mode ?? null : null,
    });
  }

  /** GET one LHM sensor by id. */
  async function lhmRead(sensor) {
    const url = `${lhmUrl}/Sensor?action=Get&id=${encodeURIComponent(sensor.id)}`;
    const reply = await httpJson(url, { headers: { accept: 'application/json' } }, timeoutMs);
    if (!reply.ok) return { ok: false, unreachable: reply.status === 0 };
    // POST answers carry `{"result":"ok"}`; the GET route answers with the
    // sensor values only, so a numeric `value` is the success signal.
    if (reply.body?.result === 'fail') return { ok: false, unreachable: false };
    const value = numeric(reply.body?.value);
    return value === null ? { ok: false, unreachable: false } : { ok: true, value };
  }

  /** Set one LHM control; `null` returns the channel to its default curve. */
  async function lhmWrite(sensor, percent) {
    const value = percent === null ? 'null' : String(Math.round(percent * 10) / 10);
    const url = `${lhmUrl}/Sensor?action=Set&id=${encodeURIComponent(sensor.id)}&value=${value}`;
    const reply = await httpJson(url, { method: 'POST', headers: { accept: 'application/json' } }, timeoutMs);
    if (reply.ok && reply.body?.result === 'ok') return { ok: true };
    return {
      ok: false,
      code: reply.status === 0 ? 'no-lhm' : 'lhm-refused',
      error: reply.body?.message ?? reply.error ?? `HTTP ${reply.status}`,
    };
  }

  /** Find the `Control` and `Fan` sensors matching the configured channel. */
  async function lhmDiscover() {
    const reply = await httpJson(`${lhmUrl}/data.json`, { headers: { accept: 'application/json' } }, timeoutMs);
    if (!reply.ok) return false;
    const { controls, fans } = lhmSensors(reply.body);
    // An AMD/NVIDIA card also exposes `Control` sensors; the motherboard's are
    // the ones under `/lpc/`, so prefer those and fall back to any match.
    const pick = (entries) => {
      const lpc = entries.filter((entry) => entry.id.startsWith('/lpc/'));
      const pool = lpc.length > 0 ? lpc : entries;
      return pool.find((entry) => entry.id.endsWith(`/${lhmChannel - 1}`))
        ?? pool[lhmChannel - 1]
        ?? null;
    };
    const control = pick(controls);
    if (control === null) return false;
    lhmControl = control;
    lhmFan = pick(fans);
    return true;
  }

  /**
   * Describe the LibreHardwareMonitor channel and, while this plugin holds it,
   * drive it from the GPU temperature.
   * @param gpus - Parsed cards, the curve's input.
   */
  async function readLhmFan(gpus) {
    if (lhmControl === null || degraded) await lhmDiscover();
    if (lhmControl === null) return idleFan(gpus, 'no-lhm');
    const hottest = gpus.reduce((best, gpu) => ((gpu.temp ?? -1) > (best?.temp ?? -1) ? gpu : best), null);
    let reading = await lhmRead(lhmControl);
    if (!reading.ok) {
      // Either the sensor ids went stale (LHM restarted, motherboard changed)
      // or the server stopped; both are answered by one more discovery.
      if (reading.unreachable || !(await lhmDiscover())) return idleFan(gpus, 'no-lhm');
      reading = await lhmRead(lhmControl);
      if (!reading.ok) return idleFan(gpus, 'no-lhm');
    }
    let duty = reading.value;
    // The driver's own reading stays visible when this plugin does not drive it.
    const rpmReading = lhmFan === null ? { ok: false } : await lhmRead(lhmFan);
    if (fanMode === 'manual' && Number.isFinite(hottest?.temp)) {
      const target = dutyFor(hottest.temp, curve, fanFloor, 100);
      // `drifted` catches a channel that was handed back while this plugin still
      // considers itself in charge: the firmware (or another tool) moved the duty
      // away from what we last wrote, so lastDuty no longer describes the chip
      // and comparing the target against it would never trigger a rewrite.
      const drifted = lastDuty !== null && Math.abs(duty - lastDuty) > 5;
      if (lastDuty === null || drifted || Math.abs(target - lastDuty) >= fanHysteresis) {
        const written = await lhmWrite(lhmControl, target);
        if (written.ok) {
          duty = target;
          lastDuty = target;
        }
      }
    }
    return Object.freeze({
      supported: true,
      reason: degraded ? 'degraded' : null,
      source: 'lhm',
      channel: lhmChannel,
      channelName: lhmControl.name,
      duty,
      rpm: rpmReading.ok ? rpmReading.value : null,
      manual: fanMode === 'manual' && !degraded,
      daemon: true,
      curve: curveText(curve),
      mode: degraded ? 'auto' : fanMode === 'manual' ? 'manual' : 'auto',
    });
  }

  /** Dispatch to the backend this host actually has. */
  async function fanSnapshot(gpus) {
    if (controlBackend === 'lhm') return readLhmFan(gpus);
    if (controlBackend === 'hwmon') return hwmonFan(gpus);
    return idleFan(gpus, FAN_CONTROL_PLATFORM ? 'no-hwmon' : 'platform');
  }

  /**
   * Hand the channel back to the firmware, once, when the GPU reading breaks:
   * a curve driven by a temperature nobody can read must not keep running.
   */
  async function degrade() {
    if (degraded || fanMode !== 'manual' || fanFailMode === 'hold') return;
    degraded = true;
    lastDuty = null;
    if (controlBackend === 'lhm' && lhmControl !== null) await lhmWrite(lhmControl, null);
  }

  /** Re-take the channel after the GPU reading came back. */
  function recover() {
    if (!degraded) return;
    degraded = false;
    lastDuty = null;
  }

  async function poll() {
    const target = smi ?? resolveSmi(configuredSmi);
    smi = target;
    const query = await run(
      target.command,
      [`--query-gpu=${QUERY_FIELDS.join(',')}`, '--format=csv,noheader,nounits'],
      timeoutMs,
    );
    if (query.error !== undefined) {
      // A driver reinstall moves or replaces the tool, so redo the lookup.
      if (query.code === 'ENOENT' && target.source !== 'name') smi = null;
      const code = query.code === 'ENOENT'
        ? 'no-smi'
        : query.killed
          ? 'timeout'
          : 'exec';
      await degrade();
      return {
        ok: false,
        ts: new Date().toISOString(),
        gpus: [],
        fan: await fanSnapshot([]),
        error: { code, message: `${target.command}: ${briefError(query.error)}` },
      };
    }
    const { gpus, lines } = parseQuery(query.stdout);
    if (gpus.length === 0) {
      await degrade();
      return {
        ok: false,
        ts: new Date().toISOString(),
        gpus: [],
        fan: await fanSnapshot([]),
        error: lines === 0
          ? { code: 'no-gpu', message: 'no GPU is attached or the driver reports none' }
          : { code: 'parse', message: `unrecognized nvidia-smi output: ${query.stdout.trim().slice(0, 200)}` },
      };
    }
    recover();
    const detailed = await run(target.command, ['-q', '-d', 'TEMPERATURE'], timeoutMs);
    if (detailed.stdout !== undefined) parseMemoryTemp(detailed.stdout, gpus);
    return { ok: true, ts: new Date().toISOString(), gpus, fan: await fanSnapshot(gpus) };
  }

  async function refresh(force) {
    const startedAt = Date.now();
    if (!force && startedAt - lastAttempt < Math.min(pollIntervalMs, 2_000)) return snapshot;
    if (inFlight !== null) return inFlight;
    lastAttempt = startedAt;
    inFlight = (async () => {
      try {
        snapshot = Object.freeze({ platform: process.platform, ...(await poll()) });
      } catch (error) {
        snapshot = Object.freeze({
          ok: false,
          ts: new Date().toISOString(),
          platform: process.platform,
          gpus: [],
          fan: await fanSnapshot([]).catch(() => idleFan([], 'internal')),
          error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
        });
      } finally {
        inFlight = null;
      }
      return snapshot;
    })();
    return inFlight;
  }

  ctx.effect(() => {
    void refresh(true);
    const timer = setInterval(() => {
      void refresh(false);
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, 'gpu-temp: poll');

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        resource: async (request) => {
          const force = new URL(request.url).searchParams.get('force') === '1';
          if (force) await refresh(true);
          return jsonResponse(snapshot, 200);
        },
      }),
    'gpu-temp: snapshot route',
  );

  /**
   * Apply a curve or a mode through LibreHardwareMonitor.
   *
   * The panel's "apply" and "default" buttons reach the same two states as on
   * Linux, but the whole curve lives here: LHM only knows single duty values,
   * so this plugin keeps the curve and rewrites the channel as the card heats.
   * @param modeParam - `manual` or `auto` from the query string.
   * @param curveParam - Curve text to adopt, when one was sent.
   */
  async function applyViaLhm(modeParam, curveParam) {
    if (lhmControl === null && !(await lhmDiscover())) {
      return { ok: false, code: 'no-lhm', error: 'LibreHardwareMonitor is not reachable' };
    }
    if (curveParam !== null) {
      let parsed;
      try {
        parsed = parseCurve(curveParam);
      } catch (error) {
        return { ok: false, code: 'bad-curve', error: error instanceof Error ? error.message : String(error) };
      }
      curve = parsed;
      fanMode = 'manual';
      degraded = false;
      lastDuty = null;
      // The panel's click should bite immediately, so make sure a temperature
      // exists before interpolating one.
      if (snapshot.gpus.length === 0) await refresh(true);
      const hottest = snapshot.gpus.reduce(
        (best, gpu) => ((gpu.temp ?? -1) > (best?.temp ?? -1) ? gpu : best),
        null,
      );
      if (Number.isFinite(hottest?.temp)) {
        const target = dutyFor(hottest.temp, curve, fanFloor, 100);
        const written = await lhmWrite(lhmControl, target);
        if (!written.ok) return written;
        lastDuty = target;
      }
      return { ok: true, mode: 'manual', curve: curve.map((p) => [p[0], p[1]]) };
    }
    if (modeParam === 'auto') {
      fanMode = 'auto';
      degraded = false;
      lastDuty = null;
      const written = await lhmWrite(lhmControl, null);
      if (!written.ok) return written;
      return { ok: true, mode: 'auto' };
    }
    if (modeParam === 'manual') {
      fanMode = 'manual';
      degraded = false;
      return { ok: true, mode: 'manual' };
    }
    return { ok: false, code: 'bad-mode', error: `unknown mode ${modeParam}` };
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: FAN_PATH,
        resource: async (request) => {
          // The web server answers GET/HEAD only; commands ride in query
          // parameters because a POST would be refused before reaching us.
          const params = new URL(request.url).searchParams;
          const mode = params.get('mode');
          const curveParam = params.get('curve');
          if (mode === null && curveParam === null) {
            return jsonResponse({ ok: true, supported: snapshot.fan?.supported === true, fan: snapshot.fan }, 200);
          }
          if (controlBackend === null) {
            return jsonResponse(
              {
                ok: false,
                code: 'unsupported',
                error: FAN_CONTROL_PLATFORM
                  ? 'PWM fan control is disabled by fanBackend'
                  : 'no PWM fan backend: run LibreHardwareMonitor with its web server, or set fanBackend',
              },
              400,
            );
          }
          let payload;
          if (controlBackend === 'lhm') {
            payload = await applyViaLhm(mode, curveParam);
          } else {
            payload = null;
            if (mode !== null) {
              payload = await socketCommand(socketPath, { cmd: 'set_mode', mode }, 2_000);
            }
            if (curveParam !== null) {
              payload = await socketCommand(socketPath, { cmd: 'set_curve', curve: curveParam }, 2_000);
            }
            if (payload.ok === true && mode !== null) fanMode = mode === 'auto' ? 'auto' : 'manual';
            if (payload.ok !== true && typeof payload.error === 'string') {
              payload = { ...payload, code: payload.code ?? 'daemon-rejected' };
            }
          }
          await refresh(true);
          return jsonResponse(payload, payload.ok === true ? 200 : 400);
        },
      }),
    'gpu-temp: fan route',
  );

  // Hand the channel back when the plugin unloads or the profile restarts, so
  // a stopped plugin cannot leave fans pinned at its last curve value.
  ctx.effect(() => () => {
    if (fanMode !== 'manual' || degraded) return;
    if (controlBackend === 'lhm' && lhmControl !== null) {
      void lhmWrite(lhmControl, null).catch(() => {});
    }
    if (controlBackend === 'hwmon') {
      void socketCommand(socketPath, { cmd: 'set_mode', mode: 'auto' }, 2_000).catch(() => {});
    }
  }, 'gpu-temp: hand the fan back');
}
