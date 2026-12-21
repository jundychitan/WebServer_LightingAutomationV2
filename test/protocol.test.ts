import { describe, expect, it } from 'vitest';
import {
  installedRelays, maskBit, parseEvent, parseHeartbeat, parseLwt, parseRelayState, parseTopic,
} from '../src/protocol.js';

describe('parseTopic', () => {
  it('recognises the documented device topics', () => {
    expect(parseTopic('tele/relay-a1/heartbeat')).toEqual({ kind: 'heartbeat', deviceId: 'relay-a1' });
    expect(parseTopic('tele/relay-a1/LWT')).toEqual({ kind: 'lwt', deviceId: 'relay-a1' });
    expect(parseTopic('stat/relay-a1/event')).toEqual({ kind: 'event', deviceId: 'relay-a1' });
    expect(parseTopic('stat/relay-a1/relay/32')).toEqual({ kind: 'relay', deviceId: 'relay-a1', relayNo: 32 });
  });
  it('rejects other topics and out-of-range relays', () => {
    for (const t of ['stat/x/relay/0', 'stat/x/relay/33', 'stat/x/relay/a', 'stat/x/time', 'cmnd/x/relay/1',
      'tele/x/heartbeat/extra', 'tele//heartbeat', 'stat/x/names', 'tele/lwt/LWTx']) {
      expect(parseTopic(t), t).toBeNull();
    }
  });
});

describe('payload parsing', () => {
  it('relay state accepts only ON/OFF', () => {
    expect(parseRelayState('ON')).toBe(true);
    expect(parseRelayState(' off ')).toBe(false);
    expect(parseRelayState('')).toBeNull();
    expect(parseRelayState('TOGGLE')).toBeNull();
  });
  it('LWT', () => {
    expect(parseLwt('Online')).toBe('Online');
    expect(parseLwt('Offline')).toBe('Offline');
    expect(parseLwt('online')).toBeNull();
  });
  it('heartbeat requires a numeric relays mask and tolerates bad optional fields', () => {
    expect(parseHeartbeat('{"relays": 5}')?.relays).toBe(5);
    expect(parseHeartbeat('{"relays": 4294967295}')?.relays).toBe(4294967295);
    expect(parseHeartbeat('{"name": "x"}')).toBeNull();
    expect(parseHeartbeat('{"relays": -1}')).toBeNull();
    expect(parseHeartbeat('not json')).toBeNull();
    const hb = parseHeartbeat('{"relays": 1, "rssi": "bad", "modEn": [true, "x"]}');
    expect(hb).toMatchObject({ relays: 1, rssi: undefined, modEn: undefined });
  });
  it('event', () => {
    expect(parseEvent('{"relay":5,"name":"Pump","state":"ON","source":"schedule","time":"t"}'))
      .toEqual({ relay: 5, name: 'Pump', state: 'ON', source: 'schedule', time: 't' });
    expect(parseEvent('{"relay":0,"state":"ON"}')).toBeNull();
    expect(parseEvent('{"relay":1,"state":"on"}')).toBeNull();
  });
});

describe('relay helpers', () => {
  it('maskBit: bit 0 = relay 1, works for relay 32', () => {
    expect(maskBit(1, 1)).toBe(true);
    expect(maskBit(1, 2)).toBe(false);
    expect(maskBit(0x80000000, 32)).toBe(true);
  });
  it('installedRelays follows modEn', () => {
    expect(installedRelays([true, false, true, false])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 17, 18, 19, 20, 21, 22, 23, 24]);
    expect(installedRelays(undefined)).toHaveLength(32);
  });
});
