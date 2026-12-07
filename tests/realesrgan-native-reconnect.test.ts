import { expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { RealEsrganNativeVulkanClient } from '../src/core/realesrgan-native-vulkan-client';

it('refreshes the endpoint after the native host restarts on a new port', async () => {
  let hostPort = 17001;
  const requests: string[] = [];
  const client = await RealEsrganNativeVulkanClient.create({
    resolveEndpoint: async () => ({ ok: true, port: hostPort, token: 'test-token' }),
    fetchImpl: async url => {
      requests.push(url);
      if (new URL(url).port !== String(hostPort)) throw new TypeError('Failed to fetch');
      return new Response(new Uint8Array(64).fill(255), { status: 200, headers: { 'X-Frame-Width': '4', 'X-Frame-Height': '4' } });
    },
  });
  expect(await client!.runFrameRgba('model', 1, 1, new Uint8Array(4))).toMatchObject({ width: 4, height: 4 });
  hostPort = 17002;
  await expect(client!.runFrameRgba('model', 1, 1, new Uint8Array(4))).rejects.toThrow('Failed to fetch');
  const retry = await client!.runFrameRgba('model', 1, 1, new Uint8Array(4))
    .then(frame => ({ ok: true, width: frame.width, height: frame.height }), error => ({ ok: false, error: error.message }));
  client!.dispose();
  expect(retry).toEqual({ ok: true, width: 4, height: 4 });
  expect(requests.map(url => new URL(url).port)).toEqual(['17001', '17001', '17002']);
});

async function frameServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Frame-Width': '4', 'X-Frame-Height': '4' });
    response.end(new Uint8Array(64).fill(255));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return { server, port: address.port };
}
async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

it('reconnects using real HTTP sockets after port rotation', async () => {
  const oldHost = await frameServer();
  const newHost = await frameServer();
  let endpointPort = oldHost.port;
  const client = await RealEsrganNativeVulkanClient.create({
    resolveEndpoint: async () => ({ ok: true, port: endpointPort, token: 'test-token' }),
  });
  try {
    const before = await client!.runFrameRgba('model', 1, 1, new Uint8Array(4));
    expect(Array.from(before.data)).toEqual(Array(64).fill(255));
    await closeServer(oldHost.server);
    endpointPort = newHost.port;
    await expect(client!.runFrameRgba('model', 1, 1, new Uint8Array(4))).rejects.toThrow('fetch failed');
    const after = await client!.runFrameRgba('model', 1, 1, new Uint8Array(4))
      .then(frame => ({ ok: true, width: frame.width }), error => ({ ok: false, error: error.message }));
    expect(after).toEqual({ ok: true, width: 4 });
  } finally {
    client!.dispose();
    await closeServer(oldHost.server);
    await closeServer(newHost.server);
  }
});

it('does not discard a fresh endpoint when an older in-flight request fails late', async () => {
  let rejectFirst!: (error: Error) => void;
  let rejectSecond!: (error: Error) => void;
  const frameResponse = () => new Response(new Uint8Array(64).fill(255), {
    headers: { 'X-Frame-Width': '4', 'X-Frame-Height': '4' },
  });
  const fetchImpl = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>((_, reject) => { rejectFirst = reject; }))
    .mockImplementationOnce(() => new Promise<Response>((_, reject) => { rejectSecond = reject; }))
    .mockImplementation(async () => frameResponse());
  const resolveEndpoint = vi.fn()
    .mockResolvedValueOnce({ ok: true, port: 17001, token: 'old' })
    .mockResolvedValueOnce({ ok: true, port: 17002, token: 'new' })
    .mockRejectedValue(new Error('Fresh endpoint must remain cached'));
  const client = await RealEsrganNativeVulkanClient.create({ resolveEndpoint, fetchImpl });
  if (!client) throw new Error('Expected a native client');
  try {
    const first = client.runFrameRgba('model', 1, 1, new Uint8Array(4)).catch(error => error);
    const second = client.runFrameRgba('model', 1, 1, new Uint8Array(4)).catch(error => error);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    rejectFirst(new TypeError('Connection refused'));
    expect(await first).toMatchObject({ code: 'native-frame-failed' });
    await expect(client.runFrameRgba('model', 1, 1, new Uint8Array(4))).resolves.toMatchObject({ width: 4 });
    rejectSecond(new TypeError('Old connection failed late'));
    expect(await second).toMatchObject({ code: 'native-frame-failed' });
    await expect(client.runFrameRgba('model', 1, 1, new Uint8Array(4))).resolves.toMatchObject({ width: 4 });
    expect(resolveEndpoint).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[3][0]).toContain(':17002/');
  } finally {
    client.dispose();
  }
});
