import { describe, expect, it } from 'vitest';
import { createCall } from '@takeida/acp-core';
import { matchesHash, sha256, type PhoneConfig } from '../src/config.js';
import { livekitMedia } from '../src/livekit-media.js';

const config: PhoneConfig = {
  port: 0,
  host: '127.0.0.1',
  directoryFile: '/nonexistent',
  livekitUrl: 'ws://lan:7880',
  livekitPublicUrl: 'wss://media.example',
  livekitApiKey: 'APItest',
  livekitApiSecret: 'a-test-secret-that-is-long-enough-1234567890',
};

function claims(jwt: string): Record<string, any> {
  return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
}

describe('secret hashing', () => {
  it('matches the right secret and rejects a wrong one', () => {
    const stored = sha256('s3cret');

    expect(matchesHash('s3cret', stored)).toBe(true);
    expect(matchesHash('s3cret!', stored)).toBe(false);
    expect(matchesHash('s3cret', 'not-hex')).toBe(false);
  });
});

describe('livekit media tokens', () => {
  const call = createCall({
    callId: 'c_room123456',
    caller: { kind: 'user', id: 'u1' },
    callee: { kind: 'agent', id: 'levi' },
    now: Date.now(),
  });

  it('scopes a token to the call room, the party identity, and the microphone only', async () => {
    const join = await livekitMedia(config).join(call, call.caller);
    const c = claims(join.token);

    expect(join.room).toBe('c_room123456');
    expect(c.sub).toBe('u1');
    expect(c.video).toMatchObject({ room: 'c_room123456', roomJoin: true, canPublishData: false });
    expect(c.video.canPublishSources).toEqual(['microphone']);
    expect(c.exp - c.nbf).toBeLessThanOrEqual(600);
  });

  it('gives agents the LAN URL and browsers the public URL', async () => {
    const media = livekitMedia(config);

    expect((await media.join(call, call.callee)).url).toBe('ws://lan:7880');
    expect((await media.join(call, call.caller)).url).toBe('wss://media.example');
  });
});
