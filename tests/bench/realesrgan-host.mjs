import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';

export async function startHost(binary = 'native/linux-host/build/aniwebscale-ncnn-host') {
  const sha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
  const host = spawn(binary, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(host, 'spawn');
  const closed = once(host, 'close');
  const close = async () => {
    host.stdin.end();
    await closed;
  };
  const body = Buffer.from(JSON.stringify({ type: 'hello', protocolVersion: 3, requestId: 'benchmark' }));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  host.stdin.write(Buffer.concat([size, body]));
  try {
    let message = Buffer.alloc(0);
    for await (const part of host.stdout.iterator({ destroyOnReturn: false })) {
      message = Buffer.concat([message, part]);
      if (message.length < 4 || message.length < 4 + message.readUInt32LE()) continue;
      const { httpPort, httpToken } = JSON.parse(message.subarray(4, 4 + message.readUInt32LE()).toString());
      if (!httpPort || !httpToken) break;
      return { sha256, endpoint: { ok: true, port: httpPort, token: httpToken }, close };
    }
    throw new Error('Native host did not return a transport endpoint');
  } catch (error) {
    await close();
    throw error;
  }
}
