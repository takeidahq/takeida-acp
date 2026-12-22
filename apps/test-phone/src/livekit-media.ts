import { AccessToken, TrackSource, WebhookReceiver, type WebhookEvent } from 'livekit-server-sdk';
import type { CallSnapshot, MediaJoin, MediaProvider, Party } from '@takeida/acp-core';
import type { PhoneConfig } from './config.js';

/** How long a minted token may be used to join (spec §5.4). */
const JOIN_WINDOW_SECONDS = 10 * 60;

/**
 * Mints one LiveKit token per participant: room = call id, identity = party id,
 * microphone publish only (no camera, no screen share in v0.1).
 */
export function livekitMedia(config: PhoneConfig): MediaProvider {
  return {
    transport: 'livekit',
    async join(call: CallSnapshot, party: Party): Promise<MediaJoin> {
      const token = new AccessToken(config.livekitApiKey, config.livekitApiSecret, {
        identity: party.id,
        name: party.display_name ?? party.id,
        ttl: JOIN_WINDOW_SECONDS,
      });
      token.addGrant({
        room: call.callId,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
        canPublishSources: [TrackSource.MICROPHONE],
      });
      return {
        url: party.kind === 'agent' ? config.livekitUrl : config.livekitPublicUrl,
        room: call.callId,
        token: await token.toJwt(),
        expires_at: Date.now() + JOIN_WINDOW_SECONDS * 1000,
      };
    },
  };
}

/** Verifies LiveKit's signed webhooks; returns null for anything forged or malformed. */
export function livekitWebhooks(config: PhoneConfig): (body: string, auth: string | undefined) => Promise<WebhookEvent | null> {
  const receiver = new WebhookReceiver(config.livekitApiKey, config.livekitApiSecret);
  return async (body, auth) => {
    if (auth === undefined) return null;
    try {
      return await receiver.receive(body, auth);
    } catch {
      return null;
    }
  };
}
