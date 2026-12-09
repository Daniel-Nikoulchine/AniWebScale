import { log } from '../utils/logger';
function moveNode(parent: Node, node: Node, before: Node | null): void {
  const moveBefore = (parent as { moveBefore?: unknown }).moveBefore;
  if (typeof moveBefore === 'function' && node.isConnected) {
    Reflect.apply(moveBefore, parent, [node, before]);
    return;
  }
  if (typeof HTMLVideoElement !== 'undefined' && node instanceof HTMLVideoElement && node.isConnected) {
    const time = node.currentTime;
    const paused = node.paused;
    const rate = node.playbackRate;
    parent.insertBefore(node, before);
    if (node.currentTime !== time) node.currentTime = time;
    node.playbackRate = rate;
    if (!paused) void Promise.resolve(node.play()).catch(() => {});
    return;
  }
  parent.insertBefore(node, before);
}

export function createTemporaryPlayerSurface(video: HTMLVideoElement): {
  root: HTMLElement;
  restore: () => void;
} {
  const root = video.ownerDocument.createElement('div');
  root.setAttribute('data-anime4k-player-surface', 'true');
  const rect = video.getBoundingClientRect();
  Object.assign(root.style, {
    display: 'inline-block', position: 'relative', verticalAlign: 'top',
    width: `${rect.width}px`, height: `${rect.height}px`,
  });
  video.before(root);
  moveNode(root, video, null);
  return {
    root,
    restore() {
      const parent = root.parentNode;
      if (!parent) return;
      for (const child of Array.from(root.childNodes)) moveNode(parent, child, root);
      root.remove();
    },
  };
}

type ExitListener = () => void;
const exitListeners = new Set<ExitListener>();
let exitHookInstalled = false;

function ensureExitHook(): void {
  if (exitHookInstalled || typeof Document === 'undefined') return;
  const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'exitFullscreen');
  const native = descriptor?.value as ((this: Document) => Promise<void>) | undefined;
  if (!descriptor || typeof native !== 'function') return;
  exitHookInstalled = true;
  Object.defineProperty(Document.prototype, 'exitFullscreen', {
    ...descriptor,
    value(this: Document): Promise<void> {
      const resultValue: unknown = Reflect.apply(native, this, []);
      const result = resultValue as Promise<void>;
      void Promise.resolve(result).then(() => {
        for (const listener of [...exitListeners]) {
          try {
            listener();
          } catch (error) {
            log.error('[AniWebScale] fullscreen exit watch failed:', error);
          }
        }
      }, () => {});
      return result;
    },
  });
}

interface FullscreenExitWatch {
  confirmEntry(): void;
  stop(): void;
}

export function watchFullscreenExit(target: Element, onExit: () => void): FullscreenExitWatch {
  let entered = false;
  let done = false;
  const currentFullscreen = (): Element | null => {
    const root = target.getRootNode();
    return typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot
      ? root.fullscreenElement
      : document.fullscreenElement;
  };
  const finish = (fire: boolean): void => {
    if (done) return;
    done = true;
    document.removeEventListener('fullscreenchange', check);
    exitListeners.delete(check);
    window.clearInterval(poll);
    if (fire) {
      try {
        onExit();
      } catch (error) {
        log.error('[AniWebScale] fullscreen restore failed:', error);
      }
    }
  };
  const check = (): void => {
    const fullscreen = currentFullscreen();
    if (fullscreen === target) entered = true;
    else if (entered) finish(true);
  };
  const poll = window.setInterval(check, 200);
  document.addEventListener('fullscreenchange', check);
  ensureExitHook();
  exitListeners.add(check);
  return {
    confirmEntry() {
      entered = true;
      check();
    },
    stop() {
      finish(false);
    },
  };
}
