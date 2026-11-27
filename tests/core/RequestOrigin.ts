import { describe, it, expect } from 'vitest';
import { NexxusRequestOrigin } from '@mayhem93/nexxus-core-lib';

describe('NexxusRequestOrigin', () => {
  it('writes requestId|deviceId|connectionId', () => {
    expect(new NexxusRequestOrigin('r1', 'd1', 'c1').toString()).toBe('r1|d1|c1');
  });

  it('leaves a missing device or connection empty', () => {
    expect(new NexxusRequestOrigin('r1', 'd1').toString()).toBe('r1|d1|');
    expect(new NexxusRequestOrigin('r1').toString()).toBe('r1||');
  });

  it('counts an empty device or connection id as none', () => {
    expect(new NexxusRequestOrigin('r1', '', '')).toMatchObject({ deviceId: null, connectionId: null });
  });

  it('reads back what it writes', () => {
    const origin = NexxusRequestOrigin.parse('r1|d1|c1');

    expect(origin).toMatchObject({ requestId: 'r1', deviceId: 'd1', connectionId: 'c1' });
    expect(String(origin)).toBe('r1|d1|c1');
  });

  it('reads empty parts as none', () => {
    expect(NexxusRequestOrigin.parse('r1|d1|')).toMatchObject({ requestId: 'r1', deviceId: 'd1', connectionId: null });
    expect(NexxusRequestOrigin.parse('r1||')).toMatchObject({ requestId: 'r1', deviceId: null, connectionId: null });
  });

  it('returns null for a missing origin, or one without three parts and a request id', () => {
    expect(NexxusRequestOrigin.parse(undefined)).toBeNull();

    for (const malformed of [ '', 'r1', 'r1|d1', 'r1|d1|c1|x', '|d1|c1', '||' ]) {
      expect(NexxusRequestOrigin.parse(malformed)).toBeNull();
    }
  });

  it('names the connection to tell only when it has both a device and a connection', () => {
    expect(new NexxusRequestOrigin('r1', 'd1', 'c1').connection).toEqual({ deviceId: 'd1', connectionId: 'c1' });
    expect(new NexxusRequestOrigin('r1', 'd1').connection).toBeNull();
    expect(new NexxusRequestOrigin('r1', null, 'c1').connection).toBeNull();
  });
});
