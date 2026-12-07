/**
 * Client half of the GPU temperature bundle.
 *
 * Shows the hottest card's temperature as a bare number in the composer dock.
 * Clicking opens a portal panel (rendered into document.body, anchored above
 * the pill) that lists every card; being a portal it is never clipped or
 * squeezed by the dock. Polls the Host half's read-only snapshot route.
 *
 * The fan curve editor is Linux-only: the Host half reports PWM control as
 * unavailable elsewhere, and this half then shows the driver's read-only fan
 * reading with the reason instead of controls that could not work.
 */

window.__ModuleLoader__.load({
  id: '@local/gpu-temp',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;

    /** Locale namespace owning this bundle's copy. */
    const NS = 'gpu-temp';
    /** Host half's snapshot route. */
    const STATE_URL = '/gpu-temp/state';
    /** How often the browser re-reads the Host snapshot while visible. */
    const POLL_MS = 5_000;
    /** Route that applies a fan curve on the Host half. */
    const FAN_URL = '/gpu-temp/fan';
    /** Preset curves offered next to the editor. */
    const PRESETS = [
      ['quiet', '40:20,50:25,60:35,70:50,80:70,85:100'],
      ['balance', '40:20,50:30,60:45,70:75,80:100'],
      ['max', '30:100,40:100'],
    ];
    /** Opened panel width, capped to the viewport at render time. */
    const PANEL_WIDTH = 300;

    const en = {
      name: 'GPU temperature',
      temp: 'temp',
      mem: 'mem',
      clock: 'SM',
      power: 'power',
      link: 'link',
      none: 'No GPU',
      error: 'GPU status unavailable',
      cards: '{n} GPU',
      cards_plural: '{n} GPUs',
      updated: 'Updated',
      refresh: 'Refresh',
      busy: 'Refreshing…',
      aria: 'GPU temperature',
      open: 'Show all GPUs',
      close: 'Close GPU list',
      fan: 'Fan',
      auto: 'auto',
      manual: 'manual',
      apply: 'Apply',
      applying: 'Applying…',
      quiet: 'Quiet',
      balance: 'Balanced',
      max: 'Full',
      curvePlaceholder: '40:20,50:30,60:45,70:75,80:100',
      curveBad: 'Bad curve',
      curveOk: 'Curve applied',
      noFan: 'No fan reading',
      gpuFan: 'GPU fan',
      autoMode: 'Default',
      autoOk: 'BIOS control restored',
      'fanNote.platform': 'PWM fan control needs a fan backend; showing the driver reading.',
      'fanNote.no-hwmon': 'No supported Super I/O channel; showing the driver reading.',
      'fanNote.no-daemon': 'gpu-fan-control daemon is not running, so curves cannot be applied.',
      'fanNote.no-lhm': 'Start LibreHardwareMonitor with Options → Web Server enabled, then reopen this panel.',
      'fanNote.degraded': 'The GPU reading failed, so the channel was handed back to the firmware.',
      'error.pending': 'reading…',
      'error.unreachable': 'plugin offline',
      'error.no-smi': 'nvidia-smi not found',
      'error.exec': 'nvidia-smi failed',
      'error.timeout': 'nvidia-smi timed out',
      'error.no-gpu': 'No GPU',
      'error.parse': 'unreadable nvidia-smi output',
      'error.internal': 'internal error',
      'error.unsupported': 'no fan backend',
      'error.no-daemon': 'fan daemon not running',
      'error.daemon-timeout': 'fan daemon timed out',
      'error.bad-reply': 'bad reply from fan daemon',
      'error.socket': 'fan daemon socket error',
      'error.closed': 'fan daemon closed the connection',
      'error.daemon-rejected': 'fan daemon refused the value',
      'error.no-lhm': 'LibreHardwareMonitor not reachable',
      'error.lhm-refused': 'LibreHardwareMonitor refused the change',
      'error.bad-curve': 'Bad curve',
      'error.bad-mode': 'Unknown mode',
    };

    const zh = {
      name: 'GPU 温度',
      temp: '温度',
      mem: '显存',
      clock: 'SM',
      power: '功耗',
      link: '链路',
      none: '无 GPU',
      error: 'GPU 状态不可用',
      cards: '{n} 张卡',
      cards_plural: '{n} 张卡',
      updated: '更新于',
      refresh: '刷新',
      busy: '刷新中…',
      aria: 'GPU 温度',
      open: '查看全部显卡',
      close: '关闭显卡列表',
      fan: '风扇',
      auto: '自动',
      manual: '手动',
      apply: '应用',
      applying: '应用中…',
      quiet: '静音',
      balance: '均衡',
      max: '全速',
      curvePlaceholder: '40:20,50:30,60:45,70:75,80:100',
      curveBad: '曲线格式不对',
      curveOk: '曲线已应用',
      noFan: '无风扇读数',
      gpuFan: '显卡风扇',
      autoMode: '默认',
      autoOk: '已恢复 BIOS 控制',
      'fanNote.platform': '没有可用的风扇后端，这里只显示显卡风扇读数。',
      'fanNote.no-hwmon': '未找到支持的 Super I/O 通道，这里只显示显卡风扇读数。',
      'fanNote.no-daemon': 'gpu-fan-control 守护进程未运行，无法下发曲线。',
      'fanNote.no-lhm': '请启动 LibreHardwareMonitor 并在「选项 → Web Server」里打开监听，再重新打开本面板。',
      'fanNote.degraded': 'GPU 读数失败，已把通道交还固件控制。',
      'error.pending': '读取中…',
      'error.unreachable': '插件未连接',
      'error.no-smi': '找不到 nvidia-smi',
      'error.exec': 'nvidia-smi 执行失败',
      'error.timeout': 'nvidia-smi 超时',
      'error.no-gpu': '无 GPU',
      'error.parse': 'nvidia-smi 输出无法解析',
      'error.internal': '内部错误',
      'error.unsupported': '没有可用的风扇后端',
      'error.no-daemon': '风扇守护进程未运行',
      'error.daemon-timeout': '风扇守护进程超时',
      'error.bad-reply': '风扇守护进程返回异常',
      'error.socket': '风扇守护进程 socket 错误',
      'error.closed': '风扇守护进程断开了连接',
      'error.daemon-rejected': '风扇守护进程拒绝了这个值',
      'error.no-lhm': '连不上 LibreHardwareMonitor',
      'error.lhm-refused': 'LibreHardwareMonitor 拒绝了这次修改',
      'error.bad-curve': '曲线格式不对',
      'error.bad-mode': '未知模式',
    };

    const CSS = `
.gt-anchor{display:inline-flex;flex:none}
.gt-pill{display:inline-flex;align-items:center;gap:4px;height:22px;padding:1px 6px;border:0;
  background:0 0;border-radius:6px;color:var(--dsw-alias-label-tertiary);font:inherit;
  font-size:var(--dsh-content-font-size-secondary,13px);
  line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));
  font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer;flex:none}
.gt-pill:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.gt-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.gt-pill[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.gt-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary);flex:none}
.gt-dot.is-warn{background:var(--dsw-alias-state-warn-primary)}
.gt-dot.is-danger{background:var(--dsw-alias-state-error-primary)}
.gt-v{color:var(--dsw-alias-label-secondary)}
.gt-v.is-warn{color:var(--dsw-alias-state-warn-primary)}
.gt-v.is-danger{color:var(--dsw-alias-state-error-primary)}
.gt-count{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:1px}
.gt-panel{position:fixed;z-index:1100;box-sizing:border-box;padding:12px;border-radius:12px;
  /* Menu-surface material, same as the native popover cards (TaskMenu,
     PickerPopover, CordisPanel): translucent fill + frosted backdrop, so the
     panel picks up the colors behind it instead of reading as a flat gray
     slab. --dsw-alias-bg-overlay is an opaque neutral and does not blur. */
  background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);border:0;
  --dsw-elevation-stroke-color:var(--dsw-alias-border-l1);
  box-shadow:var(--dsw-elevation-prominent);
  color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;
  display:flex;flex-direction:column;gap:11px;overflow:auto}
.gt-panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.gt-panel-title{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600}
.gt-panel-sub{color:var(--dsw-alias-label-secondary);font-size:11px}
.gt-row{display:flex;flex-direction:column;gap:4px}
.gt-row-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.gt-row-label{color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gt-row-value{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;font-weight:500;flex:none}
.gt-row-value.is-warn{color:var(--dsw-alias-state-warn-primary)}
.gt-row-value.is-danger{color:var(--dsw-alias-state-error-primary)}
.gt-row-temps{display:flex;align-items:baseline;gap:6px;flex:none}
.gt-row-memtemp{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-weight:400}
.gt-row-foot{display:flex;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-secondary);font-size:11px}
.gt-panel-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;
  border-top:.5px solid var(--dsw-alias-border-l1);padding-top:8px}
.gt-foot-note{color:var(--dsw-alias-label-secondary);font-size:11px}
.gt-link{appearance:none;border:0;background:0 0;color:var(--dsw-alias-brand-primary);cursor:pointer;
  font:inherit;font-size:11px;padding:2px 5px;border-radius:4px}
.gt-link:hover{background:var(--dsw-alias-bg-layer-2)}
.gt-link:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.gt-error{color:var(--dsw-alias-state-error-primary)}
.gt-fan{display:flex;flex-direction:column;gap:6px;border-top:.5px solid var(--dsw-alias-border-l1);padding-top:9px}
.gt-fan-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.gt-fan-title{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600}
.gt-fan-state{color:var(--dsw-alias-label-secondary);font-size:11px;font-variant-numeric:tabular-nums}
.gt-fan-edit{display:flex;gap:6px}
.gt-input{flex:1;min-width:0;height:24px;padding:0 7px;border-radius:6px;
  border:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);
  color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;font-variant-numeric:tabular-nums}
.gt-input:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.gt-btn{appearance:none;border:0;height:24px;padding:0 9px;border-radius:6px;cursor:pointer;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px}
.gt-btn:hover{color:var(--dsw-alias-label-primary)}
.gt-btn:disabled{opacity:.55;cursor:default}
.gt-btn.is-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.gt-btn.is-primary:hover{background:var(--dsw-alias-button-primary-hover)}
.gt-presets{display:flex;gap:6px}
.gt-msg{font-size:11px}
.gt-msg.is-ok{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-state-warn-primary))}
.gt-msg.is-err{color:var(--dsw-alias-state-error-primary)}
.gt-note{color:var(--dsw-alias-label-tertiary)}
`;

    /**
     * Warning level of a temperature.
     * @param temp - Die temperature in °C.
     */
    function levelOf(temp) {
      if (temp >= 90) return 'danger';
      if (temp >= 80) return 'warn';
      return 'ok';
    }

    /**
     * `used/total` VRAM text, in GiB from nvidia-smi's MiB values.
     * @param used - Memory in use, MiB; null when the driver reports [N/A].
     * @param total - Installed framebuffer, MiB.
     * @returns Display text, or null when either value is unavailable.
     */
    function memoryText(used, total) {
      if (used === null || used === undefined || total === null || total === undefined) return null;
      if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
      return `${Number((used / 1024).toFixed(1))}/${Math.round(total / 1024)}G`;
    }

    /**
     * One rounded numeric cell of the per-card meta line.
     * @param value - Raw value from the Host snapshot.
     * @param unit - Unit suffix rendered without a separating space.
     * @returns `61W`-style text, or `?` when the value is unavailable.
     */
    function quantity(value, unit) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '?';
      return `${Math.round(value)}${unit}`;
    }

    /**
     * The dock-row pill and its opened portal panel.
     * @param props - slot props; `t` is bound to this bundle's namespace.
     */
    function GpuPill({ t }) {
      const translate = React.useCallback((key) => (typeof t === 'function' ? t(key) : key), [t]);
      const format = React.useCallback(
        (key, values) =>
          Object.entries(values).reduce(
            (text, [name, value]) => text.split(`{${name}}`).join(String(value)),
            translate(key),
          ),
        [translate],
      );
      const [view, setView] = React.useState({ status: 'loading', data: null });
      const [busy, setBusy] = React.useState(false);
      const [open, setOpen] = React.useState(false);
      const [position, setPosition] = React.useState(undefined);
      const [fanDraft, setFanDraft] = React.useState('');
      const [fanBusy, setFanBusy] = React.useState(false);
      const [fanMsg, setFanMsg] = React.useState(null);
      const anchorRef = React.useRef(null);
      const panelRef = React.useRef(null);
      const alive = React.useRef(true);

      React.useEffect(() => {
        alive.current = true;
        return () => {
          alive.current = false;
        };
      }, []);

      const load = React.useCallback(async (force) => {
        if (force) setBusy(true);
        try {
          const response = await fetch(`${STATE_URL}${force ? '?force=1' : ''}`, {
            headers: { accept: 'application/json' },
            cache: 'no-store',
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          if (alive.current) setView({ status: 'ready', data });
        } catch (error) {
          if (alive.current) setView({ status: 'unreachable', message: error instanceof Error ? error.message : String(error) });
        } finally {
          if (force && alive.current) setBusy(false);
        }
      }, []);

      React.useEffect(() => {
        void load(false);
        const timer = setInterval(() => {
          if (!document.hidden) void load(false);
        }, POLL_MS);
        const onVisible = () => {
          if (!document.hidden) void load(false);
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [load]);

      // Place the panel above the pill, clamped to the viewport, and keep it
      // there while the window resizes or the page scrolls.
      React.useLayoutEffect(() => {
        if (!open) return undefined;
        const place = () => {
          const anchor = anchorRef.current;
          if (anchor === null) return;
          const rect = anchor.getBoundingClientRect();
          const width = Math.min(PANEL_WIDTH, window.innerWidth - 24);
          const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12));
          setPosition({
            left,
            width,
            bottom: Math.max(12, window.innerHeight - rect.top + 8),
            maxHeight: Math.max(140, rect.top - 20),
          });
        };
        place();
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        return () => {
          window.removeEventListener('resize', place);
          window.removeEventListener('scroll', place, true);
        };
      }, [open]);

      React.useEffect(() => {
        if (!open) {
          setPosition(undefined);
          return undefined;
        }
        const onPointerDown = (event) => {
          const target = event.target;
          if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
          setOpen(false);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [open]);

      // Seed the curve editor from the Host snapshot when the panel opens.
      React.useEffect(() => {
        if (!open) return;
        const curve = view.data?.fan?.curve;
        if (typeof curve === 'string' && curve !== '') setFanDraft(curve);
      }, [open]);

      /**
       * Turn a fan route answer into the one-line status the panel shows.
       * @param reply - Parsed JSON from `/gpu-temp/fan`, or null on a network failure.
       * @param okKey - Locale key announcing success.
       * @param networkError - Detail kept when the request itself failed.
       */
      const fanReplyMessage = React.useCallback(
        (reply, okKey, networkError) => {
          if (reply !== null && reply.ok === true) return { ok: true, text: translate(okKey) };
          if (reply !== null && typeof reply.code === 'string') {
            return {
              ok: false,
              text: translate(`error.${reply.code}`),
              detail: typeof reply.error === 'string' ? reply.error : undefined,
            };
          }
          if (reply !== null && typeof reply.error === 'string') return { ok: false, text: reply.error };
          return { ok: false, text: networkError };
        },
        [translate],
      );

      const applyCurve = React.useCallback(
        async (value) => {
          const curve = String(value ?? fanDraft).trim();
          setFanBusy(true);
          setFanMsg(null);
          try {
            const response = await fetch(`${FAN_URL}?curve=${encodeURIComponent(curve)}&mode=manual`, {
              cache: 'no-store',
              headers: { accept: 'application/json' },
            });
            const reply = await response.json().catch(() => null);
            const message = fanReplyMessage(reply, 'curveOk', `HTTP ${response.status}`);
            if (message.ok) {
              setFanDraft(curve);
              void load(false);
            }
            setFanMsg(message);
          } catch (error) {
            setFanMsg({ ok: false, text: error instanceof Error ? error.message : String(error) });
          } finally {
            setFanBusy(false);
          }
        },
        [fanDraft, fanReplyMessage, load],
      );

      const setAuto = React.useCallback(async () => {
        setFanBusy(true);
        setFanMsg(null);
        try {
          const response = await fetch(`${FAN_URL}?mode=auto`, { cache: 'no-store', headers: { accept: 'application/json' } });
          const reply = await response.json().catch(() => null);
          const message = fanReplyMessage(reply, 'autoOk', `HTTP ${response.status}`);
          if (message.ok) void load(false);
          setFanMsg(message);
        } catch (error) {
          setFanMsg({ ok: false, text: error instanceof Error ? error.message : String(error) });
        } finally {
          setFanBusy(false);
        }
      }, [fanReplyMessage, load]);

      const data = view.status === 'ready' ? view.data : undefined;
      const gpus = Array.isArray(data?.gpus) ? data.gpus : [];
      const hottest = gpus.reduce(
        (best, item) => ((item.temp ?? -1) > (best?.temp ?? -1) ? item : best),
        null,
      );
      const temp = hottest?.temp ?? null;
      const level = temp === null ? 'ok' : levelOf(temp);

      // Failure copy is chosen by the Host's stable code, so an unavailable
      // tool reads differently from a missing card and from a crashed plugin.
      const errorCode = view.status === 'unreachable'
        ? 'unreachable'
        : data !== undefined && data.ok !== true
          ? data.error?.code ?? 'pending'
          : null;
      const errorText = errorCode === null
        ? null
        : translate(`error.${errorCode}`);
      // The first snapshot is a `pending` placeholder: it is not a failure yet,
      // so it must not be painted in the error color.
      const failing = errorCode !== null && errorCode !== 'pending';
      const errorDetail = data?.error?.message;

      const label = temp === null
        ? h('span', { className: failing ? 'gt-error' : undefined }, errorText ?? translate('none'))
        : h('span', { className: `gt-v${level === 'ok' ? '' : ` is-${level}`}` }, `${Math.round(temp)}°C`);

      const fan = data?.fan ?? null;
      // `supported` means the Host found a writable channel; `daemon` means it
      // can actually apply a curve. The editor needs both.
      const fanEditable = fan?.supported === true && fan?.daemon === true;
      const fanReason = fan === null
        ? null
        : fan.supported === true
          ? (fan.daemon === true ? null : 'no-daemon')
          : fan.reason ?? 'platform';
      let fanStateText;
      if (fan === null) {
        fanStateText = translate('noFan');
      } else if (fan.supported === true) {
        // A channel can have a duty without a tachometer reading, so each part
        // is added only when the Host actually reported it. The channel name
        // leads, so it is always visible which header a curve is driving.
        const parts = [];
        if (typeof fan.channelName === 'string') parts.push(fan.channelName);
        if (typeof fan.rpm === 'number' && Number.isFinite(fan.rpm)) parts.push(`${Math.round(fan.rpm)} RPM`);
        if (typeof fan.duty === 'number' && Number.isFinite(fan.duty)) parts.push(`${Math.round(fan.duty)}%`);
        parts.push(fan.mode === 'auto' || !fan.manual ? translate('auto') : translate('manual'));
        fanStateText = parts.join(' · ');
      } else if (typeof fan.duty === 'number' && Number.isFinite(fan.duty)) {
        fanStateText = `${translate('gpuFan')} ${Math.round(fan.duty)}%`;
      } else {
        fanStateText = translate('noFan');
      }
      const fanChannelTitle = typeof fan?.channelName === 'string'
        ? `${fan.source === 'lhm' ? 'LibreHardwareMonitor' : 'hwmon'} · ${fan.channelName}`
        : undefined;

      const fanSection = h(
        'div',
        { className: 'gt-fan' },
        h(
          'div',
          { className: 'gt-fan-head' },
          h('span', { className: 'gt-fan-title' }, translate('fan')),
          h('span', { className: 'gt-fan-state', title: fanChannelTitle }, fanStateText),
        ),
        fanReason === null
          ? null
          : h('span', { className: 'gt-msg gt-note' }, translate(`fanNote.${fanReason}`)),
        fanEditable
          ? h(
              'div',
              { className: 'gt-fan-edit' },
              h('input', {
                className: 'gt-input',
                value: fanDraft,
                placeholder: translate('curvePlaceholder'),
                spellCheck: false,
                onChange: (event) => setFanDraft(event.target.value),
              }),
              h(
                'button',
                { type: 'button', className: 'gt-btn is-primary', disabled: fanBusy, onClick: () => void applyCurve() },
                translate(fanBusy ? 'applying' : 'apply'),
              ),
            )
          : null,
        fanEditable
          ? h(
              'div',
              { className: 'gt-presets' },
              h(
                'button',
                { type: 'button', className: 'gt-btn', disabled: fanBusy, onClick: () => void setAuto() },
                translate('autoMode'),
              ),
              PRESETS.map(([key, curve]) =>
                h(
                  'button',
                  { key, type: 'button', className: 'gt-btn', disabled: fanBusy, onClick: () => void applyCurve(curve) },
                  translate(key),
                ),
              ),
            )
          : null,
        fanMsg === null
          ? null
          : h(
              'span',
              { className: `gt-msg ${fanMsg.ok ? 'is-ok' : 'is-err'}`, title: fanMsg.detail },
              fanMsg.text,
            ),
      );

      const panel = open
        ? ReactDOM.createPortal(
            h(
              'div',
              {
                ref: panelRef,
                className: 'gt-panel',
                role: 'dialog',
                'aria-label': translate('aria'),
                style: position === undefined
                  ? { visibility: 'hidden', left: 0, bottom: 0, width: PANEL_WIDTH }
                  : position,
              },
              h(
                'div',
                { className: 'gt-panel-head' },
                h('span', { className: 'gt-panel-title' }, translate('aria')),
                h('span', { className: 'gt-panel-sub' }, format(gpus.length === 1 ? 'cards' : 'cards_plural', { n: gpus.length })),
              ),
              gpus.length === 0
                ? h(
                    'div',
                    { className: 'gt-row-foot' },
                    h(
                      'span',
                      { className: failing ? 'gt-error' : undefined, title: errorDetail },
                      errorText ?? translate('none'),
                    ),
                  )
                : gpus.map((gpu) => {
                    const gpuLevel = gpu.temp === null || gpu.temp === undefined ? 'ok' : levelOf(gpu.temp);
                    const memory = memoryText(gpu.memUsed, gpu.memTotal);
                    const memTemp = gpu.memTemp === null || gpu.memTemp === undefined ? null : Math.round(gpu.memTemp);
                    const meta = [];
                    // The memory temperature sits beside the die temperature in
                    // the row head, so this line carries the occupancy alone —
                    // the label would repeat the head's.
                    if (memory !== null) meta.push(memory);
                    if (Number.isFinite(gpu.clock)) meta.push(quantity(gpu.clock, 'MHz'));
                    if (Number.isFinite(gpu.power)) meta.push(quantity(gpu.power, 'W'));
                    meta.push(`Gen${gpu.gen ?? '?'} x${gpu.width ?? '?'}`);
                    return h(
                      'div',
                      { className: 'gt-row', key: gpu.index },
                      h(
                        'div',
                        { className: 'gt-row-head' },
                        h('span', { className: 'gt-row-label' }, `GPU${gpu.index} · ${gpu.name}`),
                        h(
                          'span',
                          { className: 'gt-row-temps' },
                          h(
                            'span',
                            { className: `gt-row-value${gpuLevel === 'ok' ? '' : ` is-${gpuLevel}`}` },
                            gpu.temp === null || gpu.temp === undefined ? '—' : `${Math.round(gpu.temp)}°C`,
                          ),
                          memTemp === null
                            ? null
                            : h(
                                'span',
                                {
                                  className: 'gt-row-memtemp',
                                  title: `${translate('mem')} ${memTemp}°C`,
                                },
                                `${memTemp}°C`,
                              ),
                        ),
                      ),
                      h('div', { className: 'gt-row-foot' }, h('span', null, meta.join(' · '))),
                    );
                  }),
              fanSection,
              h(
                'div',
                { className: 'gt-panel-foot' },
                h('span', { className: 'gt-foot-note' }, `${translate('updated')} ${data?.ts ? new Date(data.ts).toLocaleTimeString() : '—'}`),
                h(
                  'button',
                  { type: 'button', className: 'gt-link', onClick: () => void load(true), disabled: busy },
                  translate(busy ? 'busy' : 'refresh'),
                ),
              ),
            ),
            document.body,
          )
        : null;

      const tooltip = hottest === null
        ? [errorText ?? translate('none'), errorDetail ?? '']
        : [`GPU ${hottest.index} · ${hottest.name} · ${Math.round(temp)}°C`];

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
        'span',
        { className: 'gt-anchor', ref: anchorRef },
        h(
          'button',
          {
            type: 'button',
            className: 'gt-pill',
            title: tooltip.filter((line) => line !== '').join('\n'),
            onClick: () => setOpen((value) => !value),
            'aria-expanded': open,
            'aria-label': `${translate('aria')}. ${translate(open ? 'close' : 'open')}`,
          },
          h('span', { className: `gt-dot${level === 'ok' ? '' : ` is-${level}`}` }),
          label,
          gpus.length > 1 ? h('span', { className: 'gt-count' }, `+${gpus.length - 1}`) : null,
        ),
        panel,
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      /**
       * Register the dictionaries and the composer-dock occupant.
       * @param ctx - Client root context.
       */
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'gpu-temp: dictionaries');
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'gpu-temp', order: 1, locale: NS },
            GpuPill,
          ),
        );
      },
    };
  },
});
