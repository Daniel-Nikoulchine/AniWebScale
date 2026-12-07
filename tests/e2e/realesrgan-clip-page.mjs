export function renderClipPage(e2eDataJson) {
  return `<!doctype html><html><head><style>
      html,body{margin:0;background:#000;height:100%;overflow:hidden}
      video{position:fixed;inset:0;width:100vw;height:100vh;object-fit:contain;background:#000}
    </style></head><body>
    <video id="clip" muted autoplay loop playsinline src="/one_piece_clip.mp4"></video>
    <script>
      const E2E = ${e2eDataJson};
      const send = (level, text) => {
        try {
          void fetch('/__console', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ level, text }),
          });
        } catch { }
      };
      for (const level of ['log', 'info', 'warn', 'error']) {
        const original = console[level].bind(console);
        console[level] = (...args) => { send(level, args.map(a => String(a?.message ?? a)).join(' ')); original(...args); };
      }
      const beacon = state => { document.title = 'CLIP ' + state; };
      beacon('loading token=' + (new URLSearchParams(location.search).get('token') ? 'yes' : 'no'));
      const clipEl = () => document.querySelector('#clip');
      setInterval(() => send('info', '[clip-e2e] heartbeat t=' + Math.round(performance.now() / 1000)
        + 's videoT=' + clipEl()?.currentTime?.toFixed(1)
        + ' paused=' + clipEl()?.paused
        + ' readyState=' + clipEl()?.readyState
        + ' visibility=' + document.visibilityState
        + ' fullscreen=' + Boolean(document.fullscreenElement)), 5000);
      clipEl()?.addEventListener('pause', () => {
        send('warn', '[clip-e2e] video paused at videoT=' + clipEl()?.currentTime?.toFixed(2)
          + ' visibility=' + document.visibilityState
          + ' hidden=' + document.hidden
          + ' hasFocus=' + document.hasFocus());
        if (document.fullscreenElement && !clipEl()?.ended) {
          clipEl()?.play()?.catch(() => {});
          send('info', '[clip-e2e] resumed playback for the gate');
        }
      });
      document.addEventListener('visibilitychange', () => {
        send('warn', '[clip-e2e] visibilitychange -> ' + document.visibilityState);
      });
      const lastLog = [];
      const noteTitle = line => {
        lastLog.push(line);
        if (lastLog.length > 3) lastLog.shift();
        beacon(lastLog.join(' | '));
      };
      window.addEventListener(E2E.messages.LOG, event => {
        const detail = event.detail ?? {};
        send(detail.level ?? 'info', detail.text ?? String(detail));
        noteTitle(String(detail.text ?? detail));
      });

      document.querySelector('#clip').addEventListener('error', event => {
        send('error', 'video element error ' + String(event.message ?? ''));
      });
      (async () => {
        const params = new URLSearchParams(location.search);
        const token = params.get('token');
        if (!token) {
          const params0 = new URLSearchParams(location.search);
          const next = new URLSearchParams({ token: crypto.randomUUID() });
          for (const key of E2E.queryKeys) {
            const value = params0.get(key);
            if (value) next.set(key, value);
          }
          location.href = '/clip.html?' + next.toString();
          return;
        }
        const seenLogs = new Set();
        const bridgeOnce = (action, payload = {}) => new Promise((resolve, reject) => {
          const id = crypto.randomUUID();
          const timeout = setTimeout(() => reject(new Error('bridge timeout: ' + action)), 5000);
          const receive = event => {
            if (event.source !== window || event.data?.type !== E2E.messages.RESPONSE
                || event.data?.token !== token || event.data?.id !== id) return;
            window.removeEventListener('message', receive); clearTimeout(timeout);
            if (event.data.ok) resolve(event.data); else reject(new Error(event.data.message || 'bridge failed'));
          };
          window.addEventListener('message', receive);
          window.postMessage({ type: E2E.messages.COMMAND, token, id, action, ...payload }, location.origin);
        });
      setInterval(async () => {
        try {
          const response = await bridgeOnce(E2E.actions.GET_LOGS);
          for (const line of response.logs ?? []) {
            if (!seenLogs.has(line)) {
              seenLogs.add(line);
              send('ext', line);
            }
          }
        } catch { }
      }, 1000);
      setInterval(async () => {
        try {
          const response = await bridgeOnce(E2E.actions.GET_STATS);
          const s = response.stats;
          if (s) send('info', '[clip-e2e] stats infer=' + Number(s.inferMs).toFixed(1) + 'ms'
            + ' readback=' + Number(s.readbackMs).toFixed(1) + 'ms'
            + ' compose=' + Number(s.composeMs).toFixed(1) + 'ms'
            + ' fps=' + Number(s.enhancedFps).toFixed(1)
            + ' precision=' + (s.precision ?? 'n/a')
            + ' n=' + s.count);
        } catch { }
      }, 5000);
        const bridge = async (action, payload = {}) => {
          let lastError = null;
          for (let attempt = 0; attempt < 40; attempt += 1) {
            try { return await bridgeOnce(action, payload); } catch (error) { lastError = error; }
            await new Promise(resolve => setTimeout(resolve, 500));
          }
          throw lastError ?? new Error('bridge unreachable');
        };
        try {
          await bridge(E2E.actions.CONFIGURE_REALESRGAN, E2E.payload);
          send('info', '[clip-e2e] configured mode=REALESRGAN');
          noteTitle('configured');
          if (E2E.forceOverload) {
            const force = async label => {
              try {
                const r = await bridge(E2E.actions.FORCE_OVERLOAD);
                send('info', '[clip-e2e] force-overload ' + label + ' effectiveCap=' + r.effectiveCap);
              } catch (error) {
                send('warn', '[clip-e2e] force-overload ' + label + ' failed ' + String(error?.message || error));
              }
            };
            setTimeout(() => void force('t1'), 8000);
            setTimeout(() => void force('t2'), 16000);
          }
          send('info', '[clip-e2e] fullscreenEnabled=' + String(document.fullscreenEnabled));
          await document.querySelector('#clip').requestFullscreen();
          send('info', '[clip-e2e] fullscreen requested');
        } catch (error) {
          send('warn', '[clip-e2e] bridge configure failed ' + String(error?.message || error));
          noteTitle('bridge-fail ' + String(error?.message || error).slice(0, 60));
        }
        const tryFullscreen = async () => {
          try {
            if (!document.fullscreenElement) {
              await document.querySelector('#clip').requestFullscreen();
              send('info', '[clip-e2e] fullscreen entered');
            }
          } catch (error) {
            send('warn', '[clip-e2e] fullscreen retry failed ' + String(error?.message || error));
          }
        };
        window.addEventListener('click', () => void tryFullscreen(), true);
        window.addEventListener('keydown', () => void tryFullscreen(), true);
      })();
    </script></body></html>`;
}
