
import type { RealEsrganInferenceRunner, RealEsrganFrameResult } from './realesrgan-runner';
import {
  formatRealEsrganError,
  REALESRGAN_ERROR_CODES,
  realEsrganErrorCodeOf,
  withRealEsrganCode,
  type RealEsrganCodedError,
} from '../shared/realesrgan-error-codes';
import { log } from '../utils/logger';

const CAP_TIMEOUT_MS = 10_000;
const FRAME_TIMEOUT_MS = 6_000;
const BLOB_READ_MIN_BYTES = 1024 * 1024;
export const REALESRGAN_NATIVE_MAX_FRAME_DIM = 4096;
const MAX_DIM = REALESRGAN_NATIVE_MAX_FRAME_DIM;

interface HttpEndpointInfo {
  ok: true;
  port: number;
  token: string;
}

interface NativeFrameBase {
  endpoint: HttpEndpointInfo;
  id: string;
  frame: WeakRef<RealEsrganFrameResult>;
}

async function readFrameBody(response: Response): Promise<ArrayBuffer> {
  if (Number(response.headers.get('Content-Length')) >= BLOB_READ_MIN_BYTES) {
    const blob = await response.blob();
    return blob.arrayBuffer();
  }
  return response.arrayBuffer();
}

function decodeFrame(
  buffer: ArrayBuffer,
  width: number,
  height: number,
  patch: string | null,
  baseId: string | undefined,
  base: RealEsrganFrameResult | undefined,
): RealEsrganFrameResult {
  const bytes = new Uint8Array(buffer);
  const expected = width * height * 4;
  if (patch === null) {
    if (!width || !height || bytes.length !== expected) {
      throw new Error(`native host returned ${bytes.length} bytes; expected ${expected}`);
    }
    return { data: bytes, width, height };
  }
  const [id, ...region] = patch.split(',');
  const [x = -1, y = -1, w = 0, h = 0] = region.map(Number);
  if (!base || id !== baseId || base.width !== width || base.height !== height || base.data.length !== expected
      || region.length !== 4 || !region.every(n => /^\d+$/.test(n))
      || x + w > width || y + h > height || !w || !h || bytes.length !== w * h * 4) {
    throw new Error('native host returned an invalid frame patch');
  }
  const data = base.data.slice();
  const stride = w * 4;
  for (let row = 0; row < h; ++row) {
    data.set(bytes.subarray(row * stride, (row + 1) * stride), ((y + row) * width + x) * 4);
  }
  return {
    data, width, height,
    patch: { base: new WeakRef(base), data: bytes, x, y, width: w, height: h },
  };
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

type NativeInferenceStage = 'upload' | 'tile' | 'submit';

const NATIVE_INFERENCE_STAGES = ['upload', 'tile', 'submit'] as const;

function nativeInferenceStageFromDetail(detail: string): NativeInferenceStage | null {
  const match = /upscale failed \(([^)]+)\)/.exec(detail);
  const stage = match?.[1];
  return stage !== undefined && (NATIVE_INFERENCE_STAGES as readonly string[]).includes(stage)
    ? (stage as NativeInferenceStage)
    : null;
}

interface FetchLike {
  (input: string, init?: RequestInit): Promise<Response>;
}

interface RealEsrganNativeVulkanClientOptions {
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
  log.info('[RealESRGAN] querying native transport endpoint from background...');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = (await Promise.race([
      chrome.runtime.sendMessage({ type: 'REALESRGAN_HTTP_INFO' }),
      new Promise(resolve => { timeout = setTimeout(() => resolve('timeout'), CAP_TIMEOUT_MS); }),
    ])) as HttpEndpointInfo | HttpEndpointFailure | 'timeout' | null;
    if (reply === 'timeout') {
      log.warn(`[RealESRGAN] native transport endpoint query timed out after ${CAP_TIMEOUT_MS}ms (cold host start?)`);
      return null;
    }
    if (reply && reply.ok) {
      const clean: HttpEndpointInfo = { ok: true, port: Number(reply.port), token: String(reply.token) };
      log.info(`[RealESRGAN] native transport endpoint ready on 127.0.0.1:${clean.port}`);
      return clean;
    }
    if (reply) {
      log.info('[RealESRGAN] native Vulkan HTTP transport unavailable:', (reply).message);
    } else {
      log.info('[RealESRGAN] native transport query returned no reply (background unreachable or not wired)');
    }
    return null;
  } catch (error) {
    log.info('[RealESRGAN] native Vulkan HTTP transport query failed', error);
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
  private base: NativeFrameBase | null = null;
  private endpointPromise: Promise<HttpEndpointInfo | null> | null = null;
  public readonly kind = 'native' as const;
  public precision?: 'fp16' | 'fp32';
  public onFramePath: ((path: string) => void) | null = null;
  private loggedPath = false;
  private frameCount = 0;
  private inFlight = 0;
  public readonly maxInFlight = 3;
  private readonly waiters: Array<() => void> = [];
  public readonly maxFrameDim = REALESRGAN_NATIVE_MAX_FRAME_DIM;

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
    while (this.inFlight >= this.maxInFlight) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    this.inFlight += 1;
    try {
      return await task();
    } finally {
      this.inFlight -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  async runFrame(
    width: number,
    height: number,
    data: Float32Array,
    targetWidth = 0,
    targetHeight = 0,
  ): Promise<RealEsrganFrameResult> {
    const rgba = planarToRgba(data, width, height);
    try {
      return await this.withSlot(() => this.runFrameInner(width, height, new Blob([rgba]), targetWidth, targetHeight));
    } catch (error) {
      throw tagNativeTransient(error);
    }
  }

  async runFrameRgba(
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
        const view = data.buffer instanceof ArrayBuffer
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        return this.runFrameInner(width, height, new Blob([view]), targetWidth, targetHeight);
      });
    } catch (error) {
      throw tagNativeTransient(error);
    }
  }

  private async runFrameInner(
    width: number,
    height: number,
    rgba: Blob,
    targetWidth: number,
    targetHeight: number,
  ): Promise<RealEsrganFrameResult> {
    if (width > MAX_DIM || height > MAX_DIM) {
      throw new Error(`frame ${width}x${height} exceeds the host's ${MAX_DIM}px limit`);
    }
    let runStage = 'endpoint';
    let endpoint;
    try {
      endpoint = await this.ensureEndpoint();
    } catch (error) {
      log.info(formatRealEsrganError(REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
        `native frame failed at run stage=${runStage} err=${shortError(error)}`));
      throw error;
    }
    if (!endpoint) throw new Error('native host HTTP endpoint unavailable');
    try {
      runStage = 'fetch';
      let query = `w=${width}&h=${height}`;
      if (targetWidth > 0 && targetHeight > 0) {
        query += `&tw=${targetWidth}&th=${targetHeight}`;
      }
      if (this.engine === 'srvgg') query += '&engine=srvgg';
      const url = `http://127.0.0.1:${endpoint.port}/upscale?${query}`;
      const t0 = performance.now();
      const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(FRAME_TIMEOUT_MS) : undefined;
      const previous = this.base?.endpoint === endpoint ? this.base : null;
      const base = previous?.frame.deref();
      const headers: Record<string, string> = { 'Content-Type': 'text/plain', 'X-AniWebScale-Token': endpoint.token };
      if (base && previous) headers['X-Frame-Base'] = previous.id;
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: rgba,
        ...(signal ? { signal } : {}),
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
            readFrameBody(response),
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
          const frame = decodeFrame(buffer, outW, outH, response.headers.get('X-Frame-Patch'), previous?.id, base);
          const storage = response.headers.get('X-Frame-Storage');
          if (storage === 'fp16' || storage === 'fp32') this.precision = storage;
          const id = response.headers.get('X-Frame-Id');
          if (id && /^[1-9]\d{0,19}$/.test(id) && this.endpoint === endpoint) {
            this.base = { endpoint, id, frame: new WeakRef(frame) };
          }
          runStage = 'done';
          const ms = performance.now() - t0;
          const engineLabel = this.engine === 'srvgg' ? 'native-srvgg' : 'native-vulkan-gpu';
          const firePath = (label: string): void => {
            try {
              this.onFramePath?.(label);
            } catch (error) {
              log.warn('[RealESRGAN] onFramePath hook threw; frame already served', error);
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
          return frame;
        } finally {
          if (bodyTimeout !== undefined) clearTimeout(bodyTimeout);
        }
      } catch (error) {
        log.info(formatRealEsrganError(REALESRGAN_ERROR_CODES.NATIVE_FRAME_FAILED,
          `native frame failed at run stage=${runStage} err=${shortError(error)}`));
        throw error;
      }
  }
}
