import { NATIVE_PROTOCOL_VERSION } from '../../native/protocol';
import { hasNativeMessagingPermission, NativeMessagingClient, createRequestId } from '../../native/client';
import { parseVideoDiagnosticsReply, type VideoDiagnostics } from '../../shared/video-diagnostics';
import type { Anime4KWebExtSettings } from '../../types';
import { message } from '../i18n';
import { log } from '../../utils/logger';

export type CapabilityStatus = 'available' | 'unavailable';

interface BadgeLabel {
  key: string;
  fallback: string;
}

export const AVAILABLE_LABEL: BadgeLabel = { key: 'statusAvailable', fallback: 'Available' };
export const UNAVAILABLE_LABEL: BadgeLabel = { key: 'statusUnavailable', fallback: 'Unavailable' };
export const CHECKING_LABEL: BadgeLabel = { key: 'statusChecking', fallback: 'Checking...' };

export function setBadge(el: HTMLElement, label: BadgeLabel, ok: boolean | null): void {
  el.dataset.i18n = label.key;
  el.textContent = message(label.key, label.fallback);
  el.className = 'status-badge';
  if (ok === true) el.classList.add('available');
  else if (ok === false) el.classList.add('unavailable');
  else el.classList.add('checking');
}

export type NativeHostKind = 'windows-capture' | 'linux-vulkan' | 'unavailable';

const NATIVE_HOST_LABELS: Record<NativeHostKind, BadgeLabel> = {
  'windows-capture': { key: 'nativeWindowsAvailable', fallback: 'Windows capture available' },
  'linux-vulkan': { key: 'nativeVulkanAvailable', fallback: 'Linux Vulkan inference available' },
  unavailable: UNAVAILABLE_LABEL,
};

async function probeNativeHost(): Promise<NativeHostKind> {
  if (!await hasNativeMessagingPermission()) return 'unavailable';
  const client = new NativeMessagingClient();
  const requestBase = () => ({ requestId: createRequestId(), protocolVersion: NATIVE_PROTOCOL_VERSION });
  try {
    client.connect();
    const ready = await client.request({ ...requestBase(), type: 'hello' }, 8000);
    if (ready.type !== 'ready') return 'unavailable';
    const capabilities = await client.request({ ...requestBase(), type: 'capabilities' }, 8000);
    if (capabilities.type !== 'capabilities') return 'unavailable';
    if (capabilities.windowsCapture && capabilities.d3d11) return 'windows-capture';
    if (capabilities.realesrganVulkan && capabilities.realesrganHttp) return 'linux-vulkan';
    return 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    client.disconnect();
  }
}

interface SystemStatus {
  webgpu: CapabilityStatus;
  native: CapabilityStatus;
  nativeKind: NativeHostKind;
}

export async function renderSystemStatus(): Promise<SystemStatus> {
  const webgpuEl = document.getElementById('webgpu-status') as HTMLSpanElement;
  const nativeEl = document.getElementById('native-host-status') as HTMLSpanElement;

  let webgpuOk = false;
  if (navigator.gpu) {
    try {
      webgpuOk = Boolean(await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }));
    } catch (error) { log.debug('[Diagnostics] WebGPU adapter probe failed', error); }
  }
  setBadge(webgpuEl, webgpuOk ? AVAILABLE_LABEL : UNAVAILABLE_LABEL, webgpuOk);

  const nativeKind = await probeNativeHost();
  const installed = nativeKind !== 'unavailable';
  setBadge(nativeEl, NATIVE_HOST_LABELS[nativeKind], installed);
  return {
    webgpu: webgpuOk ? 'available' : 'unavailable',
    native: installed ? 'available' : 'unavailable',
    nativeKind,
  };
}

export async function runWebGpuTestRender(): Promise<boolean> {
  if (!navigator.gpu) return false;
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return false;
    const device = await adapter.requestDevice();
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      const context = canvas.getContext('webgpu');
      if (!context) return false;
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({ device, format });
      const shader = device.createShaderModule({
        code: `
@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}
@fragment
fn fs() -> @location(0) vec4f {
  return vec4f(0.4, 0.72, 0.62, 1.0);
}
`,
      });
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: shader, entryPoint: 'vs' },
        fragment: { module: shader, entryPoint: 'fs', targets: [{ format }] },
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      pass.setPipeline(pipeline);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      return true;
    } finally {
      device.destroy();
    }
  } catch {
    return false;
  }
}

export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { void 0; }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  textarea.remove();
  return ok;
}

interface DiagnosticsSnapshot {
  version: string;
  platform: string;
  userAgent: string;
  webgpu: 'available' | 'unavailable';
  native: CapabilityStatus;
  theme: string;
  settings?: Anime4KWebExtSettings;
  nativeKind?: NativeHostKind;
  site?: string | null;
  videos?: VideoDiagnostics[];
}

export function buildDiagnosticsText(info: DiagnosticsSnapshot): string {
  const lines = [
    `AniWebScale ${info.version}`,
    `Platform: ${info.platform}`,
    `User agent: ${info.userAgent}`,
    `WebGPU: ${info.webgpu}`,
    `Native renderer: ${info.native}`,
    `Theme: ${info.theme}`,
  ];
  if (info.nativeKind) lines.push(`Native host type: ${info.nativeKind}`);
  if (info.settings) {
    lines.push(`Configured mode: ${info.settings.mode}`, `Quality: ${info.settings.quality}`,
      `Requested backend: ${info.settings.backend}`);
  }
  if (info.site) lines.push(`Website: ${info.site}`);
  if (info.videos) {
    if (info.videos.length === 0) lines.push('Video runtime: no reachable managed video');
    for (const [index, video] of info.videos.entries()) {
      lines.push(`Video ${index + 1}: ${video.presentation}`,
        `  Inference: ${video.inference}`,
        `  Mode: ${video.mode ?? 'unknown'} / ${video.quality ?? 'unknown'}`,
        `  Source: ${video.source.width}x${video.source.height}`,
        `  Output: ${video.output ? `${video.output.width}x${video.output.height}` : 'unavailable'}`,
        `  Effective Real-ESRGAN cap: ${video.effectiveCap ?? 'not active'}`,
        `  FPS: ${video.fps ?? 'not sampled'}`,
        `  Last error: ${video.lastError ?? 'none'}`);
    }
  }
  return lines.join('\n');
}

export async function collectVideoDiagnostics(tabId: number): Promise<VideoDiagnostics[]> {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(error => { log.debug('[Diagnostics] Frame enumeration failed', error); return null; });
  const frameIds = frames?.map(frame => frame.frameId) ?? [0];
  const replies = await Promise.all(frameIds.map(async frameId => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply: unknown = await Promise.race([
        chrome.tabs.sendMessage(tabId, { type: 'ANIME4K_DIAGNOSTICS' }, { frameId }),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1500); }),
      ]);
      return parseVideoDiagnosticsReply(reply);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }));
  return replies.flat();
}
