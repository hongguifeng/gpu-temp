/**
 * Minimal stand-in for LibreHardwareMonitor's HTTP server.
 *
 * It speaks the two endpoints the plugin uses — `GET /data.json` for sensor
 * discovery and `/Sensor?action=Get|Set` for reads and PWM writes — so the
 * Windows fan backend can be exercised without touching real hardware.
 */
import http from 'node:http';

/** Same shape LHM builds: hardware node → type node → sensor nodes. */
function buildTree(state) {
  const controls = state.controls.map((value, index) => ({
    Text: `Fan #${index + 1}`,
    SensorId: `/lpc/nct6798d/0/control/${index}`,
    Type: 'Control',
    Value: `${value.toFixed(1)} %`,
    RawValue: `${value.toFixed(1)} %`,
    Children: [],
  }));
  const fans = state.fans.map((value, index) => ({
    Text: `Fan #${index + 1}`,
    SensorId: `/lpc/nct6798d/0/fan/${index}`,
    Type: 'Fan',
    Value: `${value} RPM`,
    RawValue: `${value} RPM`,
    Children: [],
  }));
  return {
    Text: 'Sensor',
    Children: [
      {
        // A graphics card also exposes a Control sensor, and it comes first in
        // document order: discovery must still pick the motherboard channel.
        Text: 'AMD Radeon RX 550',
        Children: [
          {
            Text: 'GPU',
            HardwareId: '/gpu-amd/0',
            Children: [
              { Text: 'Fan #1', SensorId: '/gpu-amd/0/control/0', Type: 'Control', Value: '19.0 %', RawValue: '19.0 %' },
              { Text: 'Fan #1', SensorId: '/gpu-amd/0/fan/0', Type: 'Fan', Value: '0 RPM', RawValue: '0 RPM' },
            ],
          },
        ],
      },
      {
        Text: 'ROG STRIX X570-E GAMING WIFI II',
        Children: [
          {
            Text: 'Nuvoton NCT6798D',
            HardwareId: '/lpc/nct6798d/0',
            Children: [
              { Text: 'Temperature', Children: [{ Text: 'CPU Core', SensorId: '/lpc/nct6798d/0/temperature/0', Type: 'Temperature', Value: '45.0 °C', RawValue: 45 }] },
              { Text: 'Fan', Children: fans },
              { Text: 'Control', Children: controls },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Start the fake server.
 * @param options - `port` to listen on and how many channels to fake.
 * @returns the server handle, the mutable state and every write it received.
 */
export function startLhmMock({ port = 18085, channels = 7, defaultDuty = 40, defaultRpm = 1200 } = {}) {
  const state = {
    controls: new Array(channels).fill(defaultDuty),
    fans: new Array(channels).fill(defaultRpm),
    writes: [],
  };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const reply = (body, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === '/data.json') {
      reply(buildTree(state));
      return;
    }
    if (url.pathname === '/Sensor') {
      const id = url.searchParams.get('id') ?? '';
      const match = /\/lpc\/nct6798d\/0\/(control|fan)\/(\d+)$/.exec(id);
      if (match === null) {
        reply({ result: 'fail', message: `Unknown id ${id}` });
        return;
      }
      const [, kind, rawIndex] = match;
      const index = Number(rawIndex);
      const action = url.searchParams.get('action');
      if (action === 'Get') {
        // Real LHM answers the GET route with the sensor values only; the
        // `{"result":...}` envelope belongs to the POST route.
        const value = kind === 'control' ? state.controls[index] : state.fans[index];
        reply({
          value,
          min: value,
          max: value,
          format: kind === 'control' ? '{0:F1} %' : '{0:F0} RPM',
        });
        return;
      }
      if (action === 'Set') {
        if (kind !== 'control') {
          reply({ result: 'fail', message: `Sensor ${id} cannot be set` });
          return;
        }
        const raw = url.searchParams.get('value');
        if (raw === 'null') {
          state.controls[index] = defaultDuty;
          state.writes.push({ kind: 'default', index, value: null });
          reply({ result: 'ok' });
          return;
        }
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > 100) {
          reply({ result: 'fail', message: `out of range ${raw}` });
          return;
        }
        state.controls[index] = value;
        state.writes.push({ kind: 'set', index, value });
        reply({ result: 'ok' });
        return;
      }
      reply({ result: 'fail', message: `Unknown action ${action}` });
      return;
    }
    reply({ result: 'fail', message: `Unknown URL ${url.pathname}` }, 404);
  });
  return new Promise((resolve) => {
    server.listen(port, () => {
      resolve({
        state,
        port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}
