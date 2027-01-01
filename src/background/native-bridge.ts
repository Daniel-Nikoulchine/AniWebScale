import { hasNativeMessagingPermission, NativeMessagingClient, NativeHostUnavailableError } from '../native/client';
import {
  type NativeCapabilitiesEvent,
  type NativeConfiguration,
  type NativeEvent,
} from '../native/protocol';
import { nativeRequestBase } from '../background-helpers';
import { presetGraphForMode } from '../shared/presets';
import type { PresetGraphId } from '../shared/generated-preset-graph';

export interface NativeHostConfiguration {
  mode: NativeConfiguration['mode'] | PresetGraphId;
  quality: NativeConfiguration['quality'];
}

export class NativeBridge {
  private client: NativeMessagingClient | null = null;
  private capabilities: NativeCapabilitiesEvent | null = null;
  private handshakePromise: Promise<NativeMessagingClient> | null = null;

  async connectAndHandshake(onEvent: (event: NativeEvent, client: NativeMessagingClient) => void): Promise<NativeMessagingClient> {
    if (this.client?.connected && this.capabilities) return this.client;
    if (this.handshakePromise) return this.handshakePromise;

    const handshake = this.openConnection(onEvent);
    this.handshakePromise = handshake;
    try {
      return await handshake;
    } finally {
      if (this.handshakePromise === handshake) this.handshakePromise = null;
    }
  }

  private async openConnection(
    onEvent: (event: NativeEvent, client: NativeMessagingClient) => void,
  ): Promise<NativeMessagingClient> {
    this.client?.disconnect();
    this.client = null;
    this.capabilities = null;
    const client = new NativeMessagingClient();
    this.client = client;
    client.onEvent(event => onEvent(event, client));
    try {
      if (!await hasNativeMessagingPermission()) {
        throw new NativeHostUnavailableError('Native messaging permission has not been granted. Enable the native backend in the options page to grant it.');
      }
      client.connect();

      const ready = await client.request({
        ...nativeRequestBase(),
        type: 'hello',
      }, 5_000);
      if (ready.type !== 'ready') {
        throw new Error('The native host returned an invalid handshake response.');
      }

      const capabilities = await client.request<NativeCapabilitiesEvent>({
        ...nativeRequestBase(),
        type: 'capabilities',
      }, 5_000);
      if (capabilities.type !== 'capabilities' || !capabilities.windowsCapture || !capabilities.d3d11) {
        throw new Error('The native host does not support Windows Graphics Capture and Direct3D 11.');
      }

      if (this.client !== client) throw new Error('The native messaging connection was replaced during handshake.');
      this.capabilities = capabilities;
      return client;
    } catch (error) {
      if (this.client === client) {
        this.client = null;
        this.capabilities = null;
      }
      client.disconnect();
      throw error;
    }
  }

  disconnect(): void {
    const client = this.client;
    this.client = null;
    this.capabilities = null;
    this.handshakePromise = null;
    client?.disconnect();
  }

  get currentClient(): NativeMessagingClient | null {
    return this.client;
  }

  resolveHostConfiguration(configuration: NativeConfiguration): NativeHostConfiguration {
    const capabilities = this.capabilities;
    const graph = presetGraphForMode(configuration.mode);
    const mode = capabilities?.modes.includes(graph) ? graph : configuration.mode;
    if (!capabilities?.modes.includes(mode)) {
      throw new Error(`The installed native renderer does not support ${configuration.mode}.`);
    }
    if (!capabilities.qualities.includes(configuration.quality)) {
      throw new Error(`The installed native renderer does not support quality ${configuration.quality}.`);
    }
    return { mode, quality: configuration.quality };
  }
}
