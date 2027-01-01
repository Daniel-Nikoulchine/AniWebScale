import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import {
  RealEsrganNativeVulkanClient,
  rehomeResponseBuffer,
} from '../src/core/realesrgan-native-vulkan-client';

interface CapturedRequest {
  url: string;
  body: Uint8Array;
  tokenHeader: string | string[] | undefined;
}

let server: Server;
let port = 0;
let lastRequest: CapturedRequest | null = null;
let respondStatus = 200;
let respondWidth = 0;
let respondHeight = 0;
let respondBody: Uint8Array | null = null;

function readBody(request: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    request.on('data', (chunk: Uint8Array) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

beforeAll(async () => {
  server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const body = await readBody(request);
    lastRequest = { url: request.url ?? '', body: new Uint8Array(body), tokenHeader: request.headers['x-aniwebscale-token'] };
    const width = respondWidth;
    const height = respondHeight;
    const payload = respondBody ?? new Uint8Array(width * height * 4).fill(7);
    response.statusCode = respondStatus;
    if (respondStatus === 200) {
      response.setHeader('X-Frame-Width', String(width));
      response.setHeader('X-Frame-Height', String(height));
    }
    response.end(payload);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
});

beforeEach(() => {
  lastRequest = null;
  respondStatus = 200;
  respondWidth = 0;
  respondHeight = 0;
  respondBody = null;
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function createClient(options?: { engine?: 'ncnn' | 'srvgg' }) {
  const client = await RealEsrganNativeVulkanClient.create({
    resolveEndpoint: () => Promise.resolve({ ok: true as const, port, token: 'test-token' }),
    ...(options?.engine ? { engine: options.engine } : {}),
  });
  if (!client) throw new Error('client creation failed with a live test server');
  return client;
}

function checkRgba(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = i % 256;
    rgba[i * 4 + 1] = (i * 91) % 256;
    rgba[i * 4 + 2] = (i * 53) % 256;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function planarFromRgba(rgba: Uint8Array, width: number, height: number): Float32Array {
  const pixels = width * height;
  const planar = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i += 1) {
    planar[i] = rgba[i * 4] / 255;
    planar[pixels + i] = rgba[i * 4 + 1] / 255;
    planar[2 * pixels + i] = rgba[i * 4 + 2] / 255;
  }
  return planar;
}

describe('native client RGBA fast path', () => {
  it('returns all RGBA bytes of a multi-megabyte response with an odd width', async () => {
    respondWidth = 1025;
    respondHeight = 513;
    respondBody = checkRgba(respondWidth, respondHeight);
    const client = await createClient();
    const result = await client.runFrameRgba(320, 180, checkRgba(320, 180), respondWidth, respondHeight);
    expect(result.width).toBe(respondWidth);
    expect(result.height).toBe(respondHeight);
    expect(Buffer.from(result.data).equals(respondBody)).toBe(true);
  });

  it('reports the storage precision returned by the host', async () => {
    const client = await RealEsrganNativeVulkanClient.create({
      resolveEndpoint: async () => ({ ok: true, port, token: 'test-token' }),
      fetchImpl: async () => new Response(new Uint8Array(64), { headers: { 'X-Frame-Storage': 'fp16' } }),
    });
    await client!.runFrameRgba(1, 1, new Uint8Array(4));
    expect(client!.precision).toBe('fp16');
  });

  it('applies a patch to its exact base without changing an earlier result', async () => {
    const bases: Array<string | null> = [];
    const client = await RealEsrganNativeVulkanClient.create({
      resolveEndpoint: async () => ({ ok: true, port, token: 'test-token' }),
      fetchImpl: async (_, init) => {
        const base = new Headers(init?.headers).get('X-Frame-Base');
        bases.push(base);
        const headers = new Headers({ 'X-Frame-Id': base ? '43' : '42' });
        if (base) headers.set('X-Frame-Patch', '42,1,2,2,2');
        return new Response(base ? new Uint8Array(16).fill(17) : new Uint8Array(64), { headers });
      },
    });
    const run = () => client!.runFrameRgba(1, 1, new Uint8Array(4));
    const first = await run();
    const next = await run();
    expect(bases).toEqual([null, '42']);
    expect(first.data).toEqual(new Uint8Array(64));
    expect(next.data).toEqual(new Uint8Array(64).fill(17, 36, 44).fill(17, 52, 60));
  });

  it('composes a long run of unread patches without accumulating frames', async () => {
    const side = 512;
    const bytes = side * side * 4;
    const read = vi.spyOn(Uint8Array.prototype, 'slice');
    let id = 0;
    const client = await RealEsrganNativeVulkanClient.create({
      resolveEndpoint: async () => ({ ok: true, port, token: 'test-token' }),
      fetchImpl: async (_, init) => {
        const base = new Headers(init?.headers).get('X-Frame-Base');
        const headers = new Headers({
          'X-Frame-Id': String(++id), 'X-Frame-Width': String(side), 'X-Frame-Height': String(side),
        });
        if (base) headers.set('X-Frame-Patch', `${base},${id},0,1,1`);
        return new Response(base ? new Uint8Array(4).fill(id) : new Uint8Array(bytes), { headers });
      },
    });
    let last = await client!.runFrameRgba(1, 1, new Uint8Array(4), side, side);
    for (let frame = 0; frame < 45; frame += 1) {
      last = await client!.runFrameRgba(1, 1, new Uint8Array(4), side, side);
      expect(last.patch).toBeDefined();
    }
    expect(read.mock.contexts.filter(source => (source as Uint8Array).length === bytes)).toHaveLength(5);
    read.mockRestore();
    const expected = new Uint8Array(bytes);
    for (let patch = 2; patch <= id; patch += 1) expected.fill(patch, patch * 4, patch * 4 + 4);
    expect(Buffer.from(last.data).equals(Buffer.from(expected))).toBe(true);
    expect(last.data).toBe(last.data);
  });

  it.each(['7,1,1,1,1', '8,4,1,1,1', '8,0,0,2,1', '8,1,1,1,-1', '8,1,1,1,1,0'])(
    'rejects invalid frame patch %s', async patch => {
      let first = true;
      const client = await RealEsrganNativeVulkanClient.create({
        resolveEndpoint: async () => ({ ok: true, port, token: 'test-token' }),
        fetchImpl: async () => {
          if (!first) return new Response(new Uint8Array(4), { headers: { 'X-Frame-Id': '9', 'X-Frame-Patch': patch } });
          first = false;
          return new Response(new Uint8Array(64), { headers: { 'X-Frame-Id': '8' } });
        },
      });
      const run = () => client!.runFrameRgba(1, 1, new Uint8Array(4));
      const original = await run();
      await expect(run()).rejects.toThrow('invalid frame patch');
      expect(original.data).toEqual(new Uint8Array(64));
    },
  );

  it('runFrameRgba POSTs the exact input bytes', async () => {
    const width = 16;
    const height = 16;
    respondWidth = width * 4;
    respondHeight = height * 4;
    const client = await createClient();
    const rgba = checkRgba(width, height);
    const result = await client.runFrameRgba(width, height, rgba);
    expect(result.width).toBe(width * 4);
    expect(result.height).toBe(height * 4);
    expect(result.data.length).toBe(width * 4 * (height * 4) * 4);
    expect(lastRequest).not.toBeNull();
    expect(lastRequest!.url).toContain(`w=${width}&h=${height}`);
    expect(lastRequest!.url).not.toContain('token=');
    expect(lastRequest!.tokenHeader).toBe('test-token');
    expect(lastRequest!.url).not.toContain('engine=');
    expect(lastRequest!.body).toEqual(rgba);
  });

  it('Hebel E4: engine srvgg sends &engine=srvgg and labels native-srvgg', async () => {
    const width = 16;
    const height = 16;
    respondWidth = width * 4;
    respondHeight = height * 4;
    const client = await createClient({ engine: 'srvgg' });
    const paths: string[] = [];
    client.onFramePath = path => { paths.push(path); };
    const result = await client.runFrameRgba(width, height, checkRgba(width, height));
    expect(result.width).toBe(width * 4);
    expect(lastRequest).not.toBeNull();
    expect(lastRequest!.url).toContain('engine=srvgg');
    expect(paths.some(path => path.startsWith('native-srvgg '))).toBe(true);
  });

  it('planar runFrame sends byte-identical bodies to runFrameRgba', async () => {
    const width = 16;
    const height = 16;
    respondWidth = width * 4;
    respondHeight = height * 4;
    const client = await createClient();
    const rgba = checkRgba(width, height);
    await client.runFrameRgba(width, height, rgba);
    const viaRgba = lastRequest!.body;
    await client.runFrame(width, height, planarFromRgba(rgba, width, height));
    const viaPlanar = lastRequest!.body;
    expect(viaPlanar).toEqual(viaRgba);
    expect(viaPlanar).toEqual(rgba);
  });

  it('rejects a wrongly sized RGBA buffer without touching the network', async () => {
    const client = await createClient();
    await expect(client.runFrameRgba(4, 4, new Uint8Array(10))).rejects.toThrow(/holds|expected/);
    expect(lastRequest).toBeNull();
  });

  it('rejects short host replies', async () => {
    respondWidth = 8;
    respondHeight = 8;
    respondBody = new Uint8Array(10);
    const client = await createClient();
    await expect(client.runFrameRgba(2, 2, new Uint8Array(2 * 2 * 4))).rejects.toThrow(/expected/);
  });

  it('surfaces a stale token and re-queries the endpoint', async () => {
    let queries = 0;
    const client = await RealEsrganNativeVulkanClient.create({
      resolveEndpoint: () => {
        queries += 1;
        return Promise.resolve({ ok: true as const, port, token: 'test-token' });
      },
    });
    if (!client) throw new Error('client creation failed');
    respondStatus = 403;
    await expect(client.runFrameRgba(2, 2, new Uint8Array(2 * 2 * 4))).rejects.toThrow(/token/);
    expect(queries).toBeGreaterThanOrEqual(1);
  });
});

describe('native host inference_failed stage', () => {
  it('surfaces upload/tile/submit stages from a 500 inference_failed reply', async () => {
    respondStatus = 500;
    const client = await createClient();
    for (const stage of ['upload', 'tile', 'submit'] as const) {
      respondBody = new TextEncoder().encode(`upscale failed (${stage}): simulated host failure`);
      let caught: unknown;
      try {
        await client.runFrameRgba(2, 2, new Uint8Array(2 * 2 * 4));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { stage?: string }).stage).toBe(stage);
      expect((caught as Error).message).toContain(`stage=${stage}`);
      expect((caught as { code?: string }).code).toBe('native-frame-failed');
    }
  });

  it('leaves a stage-less error unchanged', async () => {
    respondStatus = 500;
    respondBody = new TextEncoder().encode('upscale failed: simulated host failure');
    const client = await createClient();
    let caught: unknown;
    try {
      await client.runFrameRgba(2, 2, new Uint8Array(2 * 2 * 4));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { stage?: string }).stage).toBeUndefined();
    expect((caught as Error).message).toContain('simulated host failure');
    expect((caught as Error).message).not.toContain('stage=');
    expect((caught as { code?: string }).code).toBe('native-frame-failed');
  });
});

describe('rehomeResponseBuffer', () => {
  it('returns healthy buffers without cloning', () => {
    const raw = new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer;
    let clones = 0;
    const original = globalThis.structuredClone;
    vi.stubGlobal('structuredClone', (...args: [unknown]) => {
      clones += 1;
      return (original as (...a: [unknown]) => ArrayBuffer)(...args);
    });
    try {
      expect(rehomeResponseBuffer(raw)).toBe(raw);
      expect(clones).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('clones hostile buffers that refuse views', () => {
    const target = new ArrayBuffer(8);
    const hostile = new Proxy(target, {
      get(t, property, receiver) {
        if (property === 'byteLength') throw new Error('Permission denied to access property constructor');
        return Reflect.get(t, property, receiver);
      },
    }) as ArrayBuffer;
    let clones = 0;
    const original = globalThis.structuredClone;
    vi.stubGlobal('structuredClone', (..._args: [unknown]) => {
      clones += 1;
      return new ArrayBuffer(8);
    });
    try {
      const result = rehomeResponseBuffer(hostile);
      expect(clones).toBe(1);
      expect(result.byteLength).toBe(8);
      void original;
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
