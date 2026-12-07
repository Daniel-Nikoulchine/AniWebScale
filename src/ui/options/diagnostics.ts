import { NATIVE_PROTOCOL_VERSION } from '../../native/protocol';
import { NativeMessagingClient, createRequestId } from '../../native/client';
import { message } from '../i18n';

export type CapabilityStatus = 'available' | 'unavailable' | 'windows-only';

export function setBadge(el: HTMLElement, text: string, ok: boolean | null): void {
  el.textContent = text;
  el.className = 'status-badge';
  if (ok === true) el.classList.add('available');
  else if (ok === false) el.classList.add('unavailable');
  else el.classList.add('checking');
}

export type NativeHostKind = 'windows-capture' | 'linux-vulkan' | 'unavailable';

export async function probeNativeHost(): Promise<NativeHostKind> {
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

export interface SystemStatus {
  webgpu: Exclude<CapabilityStatus, 'windows-only'>;
  native: CapabilityStatus;
  nativeKind: NativeHostKind;
}

export async function renderSystemStatus(): Promise<SystemStatus> {
  const webgpuEl = document.getElementById('webgpu-status') as HTMLSpanElement;
  const nativeEl = document.getElementById('native-host-status') as HTMLSpanElement;

  let webgpuOk = false;
  if (navigator.gpu) {
    try {
      webgpuOk = Boolean(await navigator.gpu.requestAdapter());
    } catch { void 0; }
  }
  setBadge(
    webgpuEl,
    webgpuOk ? message('statusAvailable', 'Available') : message('statusUnavailable', 'Unavailable'),
    webgpuOk,
  );

  const nativeKind = await probeNativeHost();
  const installed = nativeKind !== 'unavailable';
  const text = nativeKind === 'windows-capture'
    ? message('nativeWindowsAvailable', 'Windows capture available')
    : nativeKind === 'linux-vulkan'
      ? message('nativeVulkanAvailable', 'Linux Vulkan inference available')
      : message('statusUnavailable', 'Unavailable');
  setBadge(nativeEl, text, installed);
  return {
    webgpu: webgpuOk ? 'available' : 'unavailable',
    native: installed ? 'available' : 'unavailable',
    nativeKind,
  };
}

export async function runWebGpuTestRender(): Promise<boolean> {
  if (!navigator.gpu) return false;
  try {
    const adapter = await navigator.gpu.requestAdapter();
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
