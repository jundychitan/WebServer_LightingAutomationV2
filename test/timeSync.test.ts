import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isoWithOffset, TimeBroadcaster } from '../src/timeSync.js';
import { silentLogger } from '../src/log.js';
import { FakePublisher } from './helpers.js';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;

describe('isoWithOffset', () => {
  const tz = process.env.TZ;
  afterEach(() => { process.env.TZ = tz; });

  it('formats local time with the UTC offset, in the firmware-documented form', () => {
    process.env.TZ = 'Asia/Manila';
    expect(isoWithOffset(new Date('2026-12-20T08:31:18Z'))).toBe('2026-12-20T16:31:18+08:00');
    process.env.TZ = 'America/St_Johns'; // -03:30 in December
    expect(isoWithOffset(new Date('2026-12-20T08:31:18Z'))).toBe('2026-12-20T05:01:18-03:30');
    process.env.TZ = 'UTC';
    expect(isoWithOffset(new Date('2026-01-02T03:04:05.678Z'))).toBe('2026-01-02T03:04:05+00:00');
  });

  it('round-trips to the same instant in any timezone', () => {
    for (const zone of ['Asia/Kolkata', 'Pacific/Chatham', 'America/Los_Angeles', 'Europe/Berlin']) {
      process.env.TZ = zone;
      const d = new Date('2026-07-01T23:59:59Z');
      const s = isoWithOffset(d);
      expect(s, zone).toMatch(ISO_RE);
      expect(Date.parse(s), zone).toBe(d.getTime());
    }
  });
});

describe('TimeBroadcaster', () => {
  let pub: FakePublisher;
  beforeEach(() => { vi.useFakeTimers(); pub = new FakePublisher(); });
  afterEach(() => { vi.useRealTimers(); });

  const make = (topic = 'server_data/timeSync') =>
    new TimeBroadcaster(pub, topic, 300_000, silentLogger, () => new Date(), 2000);

  it('publishes {"time": ...} not retained, on connect and on the interval', async () => {
    const b = make();
    b.start();
    b.onBrokerConnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(pub.sent).toHaveLength(1);
    expect(pub.sent[0]!.topic).toBe('server_data/timeSync');
    expect(pub.sent[0]!.retain).toBe(false);
    expect(JSON.parse(pub.sent[0]!.payload).time).toMatch(ISO_RE);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(pub.sent).toHaveLength(2);
    b.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(pub.sent).toHaveLength(2);
  });

  it('sends shortly after a device comes online (live LWT), once per burst', async () => {
    const b = make();
    b.onMessage('tele/relay-1/LWT', 'Online', false);
    b.onMessage('tele/relay-2/LWT', 'Online', false);
    b.onMessage('tele/relay-3/LWT', 'Online', true); // retained replay: ignored
    b.onMessage('tele/relay-4/LWT', 'Offline', false);
    b.onMessage('tele/relay-5/heartbeat', '{"relays":0}', false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(pub.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(pub.sent).toHaveLength(1);
  });

  it('does nothing when disabled or disconnected', async () => {
    const off = make('');
    off.start();
    off.onBrokerConnected();
    off.onMessage('tele/relay-1/LWT', 'Online', false);
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(pub.sent).toHaveLength(0);
    pub.connected = false;
    expect(await make().send()).toBe(false);
  });

  it('survives a publish failure', async () => {
    pub.fail = true;
    expect(await make().send()).toBe(false);
  });
});
