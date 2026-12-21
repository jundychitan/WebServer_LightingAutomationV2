import mqtt, { type MqttClient } from 'mqtt';
import type { Publisher } from './commands.js';
import type { Logger } from './log.js';
import { SUBSCRIPTIONS } from './protocol.js';

export interface MqttOptions {
  url: string;
  username?: string;
  password?: string;
  clientId: string;
}

/** Broker connection: subscribes to the device topics and forwards every message to `onMessage`. */
export class MqttService implements Publisher {
  private client: MqttClient | null = null;
  private connected = false;

  constructor(
    private opts: MqttOptions,
    private onMessage: (topic: string, payload: Buffer, retained: boolean) => void,
    private log: Logger,
    private onStatus: (connected: boolean) => void = () => {},
  ) {}

  start(): void {
    const c = mqtt.connect(this.opts.url, {
      clientId: this.opts.clientId,
      username: this.opts.username,
      password: this.opts.password,
      clean: true,
      reconnectPeriod: 5000,
      connectTimeout: 10_000,
    });
    this.client = c;
    c.on('connect', () => {
      this.connected = true;
      this.log.info({ url: this.opts.url }, 'MQTT connected');
      // QoS 1 matches what the firmware subscribes/publishes with for commands and LWT.
      c.subscribe([...SUBSCRIPTIONS], { qos: 1 }, (err) => {
        if (err) this.log.error({ err }, 'MQTT subscribe failed');
      });
      this.onStatus(true);
    });
    c.on('close', () => {
      if (this.connected) this.log.warn('MQTT connection closed; reconnecting');
      this.connected = false;
      this.onStatus(false);
    });
    c.on('error', (err) => this.log.error({ err: err.message }, 'MQTT error'));
    c.on('message', (topic, payload, packet) => this.onMessage(topic, payload, packet.retain === true));
  }

  isConnected(): boolean {
    return this.connected;
  }

  publish(topic: string, payload: string, opts: { qos: 0 | 1; retain: boolean }): Promise<void> {
    const c = this.client;
    if (!c || !this.connected) return Promise.reject(new Error('MQTT not connected'));
    return new Promise((resolve, reject) => {
      c.publish(topic, payload, opts, (err) => (err ? reject(err) : resolve()));
    });
  }

  async stop(): Promise<void> {
    if (this.client) await this.client.endAsync();
    this.connected = false;
  }
}
