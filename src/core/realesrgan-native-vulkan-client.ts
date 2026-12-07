
import type { RealEsrganInferenceRunner, RealEsrganFrameResult } from './realesrgan-runner';
import {
  formatRealEsrganError,
  REALESRGAN_ERROR_CODES,
  realEsrganErrorCodeOf,
  withRealEsrganCode,
  type RealEsrganCodedError,
} from '../shared/realesrgan-error-codes';

const CAP_TIMEOUT_MS = 10_000;
const FRAME_TIMEOUT_MS = 6_000;
export const REALESRGAN_NATIVE_MAX_FRAME_DIM = 4096;
const MAX_DIM = REALESRGAN_NATIVE_MAX_FRAME_DIM;

interface HttpEndpointInfo {
  ok: true;
  port: number;
  token: string;
}

interface HttpEndpointFailure {
  ok: false;
  message: string;
}

function planarToRgba(planar: Float32Array, width: number, height: number): Uint8Array<ArrayBuffer> {
  const pixels = width * height;
  const out = new Uint8Array(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    const vr = planar[i]!;
    const vg = planar[i + pixels]!;
    const vb = planar[i + pixels * 2]!;
    const o = i * 4;
    out[o] = ((vr <= 0 ? 0 : vr >= 1 ? 1 : vr) * 255 + 0.5) | 0;
    out[o + 1] = ((vg <= 0 ? 0 : vg >= 1 ? 1 : vg) * 255 + 0.5) | 0;
    out[o + 2] = ((vb <= 0 ? 0 : vb >= 1 ? 1 : vb) * 255 + 0.5) | 0;
    out[o + 3] = 255;
  }
  return out;
}

function isFetchTimeoutError(error: unknown): boolean {
  try {
    const name = (error as { name?: unknown })?.name;
    return name === 'TimeoutError' || name === 'AbortError';
  } catch {
    return false;
  }
}

export type NativeInferenceStage = 'upload' | 'tile' | 'submit';

const NATIVE_INFERENCE_STAGES = ['upload', 'tile', 'submit'] as const;

export function nativeInferenceStageFromDetail(detail: string): NativeInferenceStage | null {
  const match = /upscale failed \(([^)]+)\)/.exec(detail);
  const stage = match?.[1];
  return stage !== undefined && (NATIVE_INFERENCE_STAGES as readonly string[]).includes(stage)
    ? (stage as NativeInferenceStage)
    : null;
}

interface FetchLike {
  (input: string, init?: RequestInit): Promise<Response>;
}

export interface RealEsrganNativeVulkanClientOptions {
  fetchImpl?: FetchLike;
  resolveEndpoint?: () => Promise<HttpEndpointInfo | null>;
  engine?: 'ncnn' | 'srvgg';
}

export function rehomeResponseBuffer(raw: ArrayBuffer): ArrayBuffer {
  try {
    new Uint8Array(raw, 0, Math.min(4, raw.byteLength)).slice();
    return raw;
  } catch {
    return structuredClone(raw);
  }
}


function shortError(error: unknown): string {
  try {
    const message = (error as { message?: unknown })?.message;
    if (typeof message === 'string' && message) {
      return message.slice(0, 120).replace(/[()\r\n]+/g, ' ');
    }
  } catch { void 0; }
  try {
    return String(error).slice(0, 120).replace(/[()\r\n]+/g, ' ');
  } catch {
    return 'unreadable cross-compartment error';
  }
}

function tagNativeTransient(error: unknown): Error {
  try {
    if (realEsrganErrorCodeOf(error) !== null) return error as Error;
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      return withRealEsrganCode(error as Error, REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED);
    }
  } catch { void 0; }
  return withRealEsrganCode(
    new Error(`native frame failed: ${shortError(error)}`),
    REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
  );
}

async function queryBackgroundEndpoint(): Promise<HttpEndpointInfo | null> {
  console.info('[RealESRGAN] querying native transport endpoint from background...');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = (await Promise.race([
      chrome.runtime.sendMessage({ type: 'REALESRGAN_HTTP_INFO' }),
      new Promise(resolve => { timeout = setTimeout(() => resolve('timeout'), CAP_TIMEOUT_MS); }),
    ])) as HttpEndpointInfo | HttpEndpointFailure | 'timeout' | null;
    if (reply === 'timeout') {
      console.warn(`[RealESRGAN] native transport endpoint query timed out after ${CAP_TIMEOUT_MS}ms (cold host start?)`);
      return null;
    }
    if (reply && reply.ok) {
      const clean: HttpEndpointInfo = { ok: true, port: Number(reply.port), token: String(reply.token) };
      console.info(`[RealESRGAN] native transport endpoint ready on 127.0.0.1:${clean.port}`);
      return clean;
    }
    if (reply) {
      console.info('[RealESRGAN] native Vulkan HTTP transport unavailable:', (reply as HttpEndpointFailure).message);
    } else {
      console.info('[RealESRGAN] native transport query returned no reply (background unreachable or not wired)');
    }
    return null;
  } catch (error) {
    console.info('[RealESRGAN] native Vulkan HTTP transport query failed', error);
    return null;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export class RealEsrganNativeVulkanClient implements RealEsrganInferenceRunner {
  private readonly fetchImpl: FetchLike;
  private readonly resolveEndpoint: () => Promise<HttpEndpointInfo | null>;
  private readonly engine: 'ncnn' | 'srvgg';
  private endpoint: HttpEndpointInfo | null = null;
  private endpointPromise: Promise<HttpEndpointInfo | null> | null = null;
  public readonly kind = 'native' as const;
  public onFramePath: ((path: string) => void) | null = null;
  private disposed = false;
  private loggedPath = false;
  private frameCount = 0;
  private inFlight = 0;
  public readonly maxInFlight = 8;
  private readonly waiters: Array<() => void> = [];
  public readonly supportsTargetDownscale = true;
  public readonly maxFrameDim = REALESRGAN_NATIVE_MAX_FRAME_DIM;

  private readonly uploadBuffers: Array<Uint8Array<ArrayBuffer> | null> = [null, null, null, null, null, null, null, null];
  private uploadSlot = 0;

  private constructor(
    fetchImpl: FetchLike,
    resolveEndpoint: () => Promise<HttpEndpointInfo | null>,
    engine: 'ncnn' | 'srvgg',
  ) {
    this.fetchImpl = fetchImpl;
    this.resolveEndpoint = resolveEndpoint;
    this.engine = engine;
  }

  static async create(options: RealEsrganNativeVulkanClientOptions = {}): Promise<RealEsrganNativeVulkanClient | null> {
    const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    const client = new RealEsrganNativeVulkanClient(
      fetchImpl, options.resolveEndpoint ?? queryBackgroundEndpoint, options.engine ?? 'ncnn',
    );
    const endpoint = await client.ensureEndpoint();
    if (!endpoint) return null;
    return client;
  }

  private async ensureEndpoint(): Promise<HttpEndpointInfo | null> {
    if (this.endpoint) return this.endpoint;
    if (!this.endpointPromise) {
      this.endpointPromise = this.resolveEndpoint().finally(() => {
        this.endpointPromise = null;
      });
    }
    const info = await this.endpointPromise;
    if (info) this.endpoint = info;
    return info;
  }

  private invalidateEndpoint(failedEndpoint: HttpEndpointInfo): void {
    if (this.endpoint === failedEndpoint) this.endpoint = null;
  }

  private async withSlot<T>(task: () => Promise<T>): Promise<T> {
    while (this.inFlight >= this.maxInFlight && !this.disposed) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    if (this.disposed) throw new Error('native client disposed');
    this.inFlight += 1;
    try {
      return await task();
    } finally {
      this.inFlight -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  private claimUploadBuffer(byteLength: number): Uint8Array<ArrayBuffer> {
    this.uploadSlot = (this.uploadSlot + 1) % this.uploadBuffers.length;
    let buffer = this.uploadBuffers[this.uploadSlot];
    if (!buffer || buffer.byteLength !== byteLength) {
      buffer = new Uint8Array(byteLength);
      this.uploadBuffers[this.uploadSlot] = buffer;
    }
    return buffer;
  }

  async runFrame(
    _modelUrl: string,
    _modelUrlFp16: string | null,
    width: number,
    height: number,
    data: Float32Array,
    targetWidth = 0,
    targetHeight = 0,
  ): Promise<RealEsrganFrameResult> {
    const rgba = planarToRgba(data, width, height);
    try {
      return await this.withSlot(() => this.runFrameInner(width, height, rgba, targetWidth, targetHeight));
    } catch (error) {
      throw tagNativeTransient(error);
    }
  }

  async runFrameRgba(
    _modelUrl: string,
    width: number,
    height: number,
    data: Uint8Array,
    targetWidth = 0,
    targetHeight = 0,
  ): Promise<RealEsrganFrameResult> {
    if (data.length !== width * height * 4) {
      throw new Error(`native RGBA frame holds ${data.length} bytes; expected ${width * height * 4}.`);
    }
    try {
      return await this.withSlot(() => {
        const rgba = this.claimUploadBuffer(data.length);
        rgba.set(data);
        return this.runFrameInner(width, height, rgba, targetWidth, targetHeight);
      });
    } catch (error) {
      throw tagNativeTransient(error);
    }
  }

  private async runFrameInner(
    width: number,
    height: number,
    rgba: Uint8Array<ArrayBuffer>,
    targetWidth: number,
    targetHeight: number,
  ): Promise<RealEsrganFrameResult> {
    if (this.disposed) throw new Error('native client disposed');
    if (width > MAX_DIM || height > MAX_DIM) {
      throw new Error(`frame ${width}x${height} exceeds the host's ${MAX_DIM}px limit`);
    }
    let runStage = 'endpoint';
    let endpoint;
    try {
      endpoint = await this.ensureEndpoint();
    } catch (error) {
      console.info(formatRealEsrganError(REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
        `native frame failed at run stage=${runStage} err=${shortError(error)}`));
      throw error;
    }
    if (!endpoint) throw new Error('native host HTTP endpoint unavailable');
    try {
      runStage = 'fetch';
      let query = `token=${encodeURIComponent(endpoint.token)}&w=${width}&h=${height}`;
      if (targetWidth > 0 && targetHeight > 0) {
        query += `&tw=${targetWidth}&th=${targetHeight}`;
      }
      if (this.engine === 'srvgg') query += '&engine=srvgg';
      const url = `http://127.0.0.1:${endpoint.port}/upscale?${query}`;
      const t0 = performance.now();
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: rgba,
        signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(FRAME_TIMEOUT_MS) : undefined,
      }).catch(error => {
        this.invalidateEndpoint(endpoint);
        if (isFetchTimeoutError(error)) {
          throw withRealEsrganCode(
            new Error(`native host fetch timed out after ${FRAME_TIMEOUT_MS}ms`),
            REALESRGAN_ERROR_CODES.NATIVE_FRAME_TIMEOUT,
          );
        }
        throw withRealEsrganCode(
          new Error(`native host fetch failed: ${shortError(error)}`),
          REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
        );
      });
      runStage = 'status';
      if (response.status === 403) {
          this.invalidateEndpoint(endpoint);
          throw withRealEsrganCode(
            new Error('native host rejected the transport token'),
            REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
          );
        }
        if (!response.ok) {
          const detail = await response.text().then(t => t.slice(0, 200), () => '');
          const stage = nativeInferenceStageFromDetail(detail);
          const error: RealEsrganCodedError & { stage?: NativeInferenceStage } = withRealEsrganCode(
            new Error(`native host HTTP ${response.status}${detail ? `: ${detail}` : ''}${stage ? ` [stage=${stage}]` : ''}`),
            REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
          );
          if (stage) error.stage = stage;
          throw error;
        }
        runStage = 'headers';
        const outW = Number(response.headers.get('X-Frame-Width')) || width * 4;
        const outH = Number(response.headers.get('X-Frame-Height')) || height * 4;
        let bodyTimeout: ReturnType<typeof setTimeout> | undefined;
        try {
          runStage = 'arraybuffer';
          const raw = await Promise.race([
            response.arrayBuffer(),
            new Promise<never>((_, reject) => {
              bodyTimeout = setTimeout(
                () => reject(withRealEsrganCode(
                  new Error(`native host response body timed out after ${FRAME_TIMEOUT_MS}ms`),
                  REALESRGAN_ERROR_CODES.NATIVE_FRAME_TIMEOUT)),
                FRAME_TIMEOUT_MS,
              );
            }),
          ]);
          const tBody = performance.now();
          runStage = 'rehome';
          let buffer: ArrayBuffer;
          try {
            buffer = rehomeResponseBuffer(raw);
          } catch {
            buffer = raw;
          }
          const tRehome = performance.now();
          runStage = 'validate';
          const expected = outW * outH * 4;
          if (!outW || !outH || buffer.byteLength !== expected) {
            throw new Error(`native host returned ${buffer.byteLength} bytes; expected ${expected}`);
          }
          runStage = 'view';
          const data = new Uint8Array(buffer);
          runStage = 'done';
          const ms = performance.now() - t0;
          const engineLabel = this.engine === 'srvgg' ? 'native-srvgg' : 'native-vulkan-gpu';
          const firePath = (label: string): void => {
            try {
              this.onFramePath?.(label);
            } catch (error) {
              console.warn('[RealESRGAN] onFramePath hook threw; frame already served', error);
            }
          };
          if (this.onFramePath && !this.loggedPath) {
            this.loggedPath = true;
            firePath(`${engineLabel} (${width}x${height}→${outW}x${outH} ${ms.toFixed(0)}ms http)`);
          }
          this.frameCount += 1;
          if (this.onFramePath && typeof __ANIME4K_E2E__ !== 'undefined' && __ANIME4K_E2E__
              && this.frameCount % 30 === 0) {
            const netMs = Math.round(tBody - t0);
            const postMs = Math.round(tRehome - tBody);
            firePath(`${engineLabel} (frame#${this.frameCount} ${width}x${height} ${ms.toFixed(0)}ms http net=${netMs}ms post=${postMs}ms)`);
          }
          return { data, width: outW, height: outH };
        } finally {
          if (bodyTimeout !== undefined) clearTimeout(bodyTimeout);
        }
      } catch (error) {
        console.info(formatRealEsrganError(REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
          `native frame failed at run stage=${runStage} err=${shortError(error)}`));
        throw error;
      }
  }

  dispose(): void {
    this.disposed = true;
    this.endpoint = null;
    while (this.waiters.length) this.waiters.shift()!();
  }
}
