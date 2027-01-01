const root = document.documentElement;
const menuButton = document.querySelector('.menu-button');
const nav = document.querySelector('#site-nav');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function remember(key, value) {
  try { localStorage.setItem(key, value); } catch { void 0; }
}

const themeButton = document.querySelector('.theme-button');

function applyTheme(theme) {
  root.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#20263a' : '#fffaf3');
  themeButton?.setAttribute('aria-label', theme === 'dark' ? themeButton.dataset.labelLight : themeButton.dataset.labelDark);
}

applyTheme(root.dataset.theme);
themeButton?.addEventListener('click', () => {
  const theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(theme);
  remember('aniwebscale-theme', theme);
});

document.querySelectorAll('[data-language]').forEach(link => {
  link.addEventListener('click', () => remember('aniwebscale-lang', link.dataset.language));
});

menuButton?.addEventListener('click', () => {
  const open = menuButton.getAttribute('aria-expanded') !== 'true';
  menuButton.setAttribute('aria-expanded', String(open));
  nav?.classList.toggle('open', open);
});
nav?.addEventListener('click', event => {
  if (event.target.closest('a')) {
    menuButton?.setAttribute('aria-expanded', 'false');
    nav.classList.remove('open');
  }
});

const comparison = document.querySelector('.compare');
const slider = document.querySelector('#compare-slider');

function setSplit(value) {
  slider.parentElement.style.setProperty('--split', `${value}%`);
  slider.setAttribute('aria-valuetext', `${Math.round(value)} %`);
}

function playSliderHint() {
  let cancelled = false;
  const cancel = () => { cancelled = true; };
  for (const type of ['pointerdown', 'keydown', 'input']) slider.addEventListener(type, cancel, { once: true });
  const duration = 1100;
  const startedAt = performance.now();
  const frame = now => {
    if (cancelled) return;
    const progress = Math.min(1, Math.max(0, (now - startedAt) / duration));
    const value = 85 - 35 * (1 - Math.pow(1 - progress, 3));
    slider.value = String(value);
    setSplit(value);
    if (progress < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

if (comparison && slider) {
  slider.addEventListener('input', () => setSplit(Number(slider.value)));
  slider.addEventListener('keydown', event => {
    const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    slider.value = String(Number(slider.value) + direction * 2);
    setSplit(Number(slider.value));
  });
  setSplit(Number(slider.value));
  if (!reduceMotion) playSliderHint();

  const player = createMotionPlayer(comparison);
  const sceneButtons = comparison.querySelectorAll('[data-scene-button]');
  sceneButtons.forEach(button => {
    button.addEventListener('click', () => {
      comparison.dataset.scene = button.dataset.sceneButton;
      sceneButtons.forEach(other => other.setAttribute('aria-pressed', String(other === button)));
      player.update();
    });
  });
  window.addEventListener('load', () => {
    comparison.querySelectorAll('img[loading="lazy"]').forEach(image => { image.loading = 'eager'; });
    if (!reduceMotion && !navigator.connection?.saveData) player.start();
  });
}

function createMotionPlayer(container) {
  const video = container.querySelector('.compare-video');
  const toggle = container.querySelector('.play-toggle');
  const canvases = [...container.querySelectorAll('[data-video-half]')];
  let wanted = false;
  let onScreen = true;
  let drawnTime = -1;

  const draw = () => {
    if (video.paused) return;
    if (video.readyState >= 2 && video.currentTime !== drawnTime) {
      drawnTime = video.currentTime;
      const halfHeight = video.videoHeight / 2;
      for (const canvas of canvases) {
        const top = canvas.dataset.videoHalf === 'source' ? 0 : halfHeight;
        canvas.getContext('2d').drawImage(video, 0, top, video.videoWidth, halfHeight, 0, 0, canvas.width, canvas.height);
      }
    }
    requestAnimationFrame(draw);
  };

  const showState = () => {
    toggle.setAttribute('aria-label', wanted ? toggle.dataset.labelPause : toggle.dataset.labelPlay);
    toggle.classList.toggle('playing', wanted);
  };

  const update = () => {
    const shouldPlay = wanted && onScreen && container.dataset.scene === 'motion';
    if (!shouldPlay) {
      video.pause();
    } else if (video.paused) {
      video.play().then(() => requestAnimationFrame(draw)).catch(error => {
        if (error.name === 'AbortError') return;
        wanted = false;
        showState();
      });
    }
    showState();
  };

  toggle.addEventListener('click', () => {
    wanted = !wanted;
    update();
  });
  new IntersectionObserver(entries => {
    onScreen = entries.at(-1).isIntersecting;
    update();
  }).observe(container);

  return {
    update,
    start() {
      wanted = true;
      update();
    },
  };
}

const gpuButton = document.querySelector('[data-gpu-check]');
const gpuResult = document.querySelector('[data-gpu-result]');

async function describeWebGpu() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (!adapter) return gpuResult.dataset.missing;
  if (adapter.info?.isFallbackAdapter || adapter.isFallbackAdapter) return gpuResult.dataset.software;
  const name = [adapter.info?.vendor, adapter.info?.architecture].filter(Boolean).join(' ');
  return gpuResult.dataset.ready.replace('{gpu}', name ? ` (${name})` : '');
}

gpuButton?.addEventListener('click', async () => {
  gpuButton.disabled = true;
  gpuResult.textContent = await describeWebGpu();
  gpuButton.disabled = false;
});
