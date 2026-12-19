/**
 * Streaming / CDN delivery adapter layer.
 *
 * - `mux`        : Mux Live Streams -> LL-HLS through Mux's global CDN, with
 *                  optional signed playback JWTs (short-lived).
 * - `cloudflare` : Cloudflare Stream Live -> HLS through Cloudflare's CDN.
 * - `relay`      : built-in development relay. The owner's browser publishes
 *                  MediaRecorder chunks to the API, which fans them out to
 *                  viewers from a single instance. Fine for development and
 *                  demos; NOT the architecture for 10M concurrent viewers.
 *
 * Production delivery uses provider CDNs so the API never proxies video bytes.
 */
import crypto from 'node:crypto';
import { env } from '../config/env';
import { signPayload, verifyPayload, randomToken, hmacBase64Url, sha256 } from '../security/crypto';
import { ApiError } from '../middleware/errors';

export type PlaybackKind = 'hls' | 'relay';

export interface StreamProvision {
  provider: string;
  ingestUrl: string | null;
  streamKey: string | null;
  playbackId: string | null;
  playbackUrl: string | null;
  meta: Record<string, unknown>;
}

export interface PlaybackAuth {
  kind: PlaybackKind;
  url: string;
  expiresAt: number;
  qualities: string[];
}

export interface StreamingAdapter {
  name: string;
  isConfigured(): boolean;
  provision(event: { id: string; slug: string }): Promise<StreamProvision>;
  release(event: { streamProvider: string; playbackId: string | null; streamKey: string | null; id: string }): Promise<void>;
  authorizePlayback(
    event: { id: string; slug: string; streamProvider: string; playbackId: string | null },
    viewerKey: string,
    ttlSeconds: number,
  ): Promise<PlaybackAuth | null>;
}

/** Built-in development relay (single instance). */
class RelayAdapter implements StreamingAdapter {
  name = 'relay';

  isConfigured(): boolean {
    return true;
  }

  async provision(event: { id: string; slug: string }): Promise<StreamProvision> {
    return {
      provider: 'relay',
      ingestUrl: `/api/admin/broadcast/${event.id}/chunk`,
      streamKey: null,
      playbackId: null,
      playbackUrl: `/api/public/stream/${event.slug}`,
      meta: { epoch: randomToken(8) },
    };
  }

  async release(): Promise<void> {
    /* Relay resources are local files; cleanup is handled by program service. */
  }

  async authorizePlayback(
    event: { id: string; slug: string },
    viewerKey: string,
    ttlSeconds: number,
  ): Promise<PlaybackAuth> {
    const token = signPayload({ e: event.id, v: viewerKey, k: 'relay' }, ttlSeconds);
    return {
      kind: 'relay',
      url: `/api/public/stream/${event.slug}?token=${encodeURIComponent(token)}`,
      expiresAt: Date.now() + ttlSeconds * 1000,
      qualities: [],
    };
  }
}

function muxJwt(playbackId: string, ttlSeconds: number): string | null {
  if (!env.mux.signingConfigured) return null;
  const header = { alg: 'RS256', typ: 'JWT', kid: env.mux.signingKeyId };
  const payload = {
    sub: playbackId,
    aud: 'v',
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    kid: env.mux.signingKeyId,
  };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  try {
    const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), env.mux.signingKeyPrivate);
    return `${signingInput}.${signature.toString('base64url')}`;
  } catch {
    return null;
  }
}

class MuxAdapter implements StreamingAdapter {
  name = 'mux';

  isConfigured(): boolean {
    return env.mux.configured;
  }

  async provision(_event: { id: string; slug: string }): Promise<StreamProvision> {
    if (!this.isConfigured()) {
      throw new ApiError(503, 'Mux is not configured (MUX_TOKEN_ID / MUX_TOKEN_SECRET).', 'stream_unconfigured');
    }
    const policy = env.mux.signingConfigured ? 'signed' : 'public';
    const response = await fetch('https://api.mux.com/video/v1/live-streams', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.mux.tokenId}:${env.mux.tokenSecret}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        playback_policy: [policy],
        latency_mode: 'low',
        new_asset_settings: { playback_policy: [policy] },
      }),
    });
    const payload: any = await response.json().catch(() => ({}));
    const data = payload?.data;
    if (!response.ok || !data?.stream_key) {
      throw new ApiError(502, `Mux live stream creation failed: ${payload?.error?.messages?.[0] ?? response.status}`, 'stream_error');
    }
    const playbackId = data?.playback_ids?.[0]?.id ?? null;
    return {
      provider: 'mux',
      ingestUrl: 'rtmps://global-live.mux.com:443/app',
      streamKey: String(data.stream_key),
      playbackId,
      playbackUrl: playbackId ? `https://stream.mux.com/${playbackId}.m3u8` : null,
      meta: { providerStreamId: data.id, policy },
    };
  }

  async release(event: { playbackId: string | null; streamKey: string | null }): Promise<void> {
    if (!this.isConfigured()) return;
    const response = await fetch('https://api.mux.com/video/v1/live-streams', {
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.mux.tokenId}:${env.mux.tokenSecret}`).toString('base64')}`,
      },
    }).catch(() => null);
    if (!response) return;
    const payload: any = await response.json().catch(() => ({}));
    const match = (payload?.data ?? []).find((item: any) => item?.stream_key === event.streamKey);
    if (!match?.id) return;
    await fetch(`https://api.mux.com/video/v1/live-streams/${match.id}/complete`, {
      method: 'PUT',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.mux.tokenId}:${env.mux.tokenSecret}`).toString('base64')}`,
      },
    }).catch(() => undefined);
  }

  async authorizePlayback(
    event: { playbackId: string | null },
    _viewerKey: string,
    ttlSeconds: number,
  ): Promise<PlaybackAuth | null> {
    if (!event.playbackId) return null;
    const token = muxJwt(event.playbackId, ttlSeconds);
    if (env.mux.signingConfigured && !token) return null;
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    return {
      kind: 'hls',
      url: `https://stream.mux.com/${event.playbackId}.m3u8${query}`,
      expiresAt: Date.now() + ttlSeconds * 1000,
      qualities: ['auto'],
    };
  }
}

class CloudflareStreamAdapter implements StreamingAdapter {
  name = 'cloudflare';

  isConfigured(): boolean {
    return env.cloudflare.configured;
  }

  private apiBase(): string {
    return `https://api.cloudflare.com/client/v4/accounts/${env.cloudflare.accountId}/stream`;
  }

  async provision(): Promise<StreamProvision> {
    if (!this.isConfigured()) {
      throw new ApiError(
        503,
        'Cloudflare Stream is not configured (CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_STREAM_TOKEN).',
        'stream_unconfigured',
      );
    }
    const response = await fetch(`${this.apiBase()}/live_inputs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.cloudflare.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ meta: { app: 'private-live' } }),
    });
    const payload: any = await response.json().catch(() => ({}));
    if (!response.ok || !payload?.success || !payload?.result?.uid) {
      throw new ApiError(502, `Cloudflare live input creation failed: ${response.status}`, 'stream_error');
    }
    const uid = String(payload.result.uid);
    const customerCode = process.env.CLOUDFLARE_STREAM_CUSTOMER_CODE || '';
    const playbackHost = customerCode ? `customer-${customerCode}.cloudflarestream.com` : 'videodelivery.net';
    return {
      provider: 'cloudflare',
      ingestUrl: payload.result?.rtmps?.url ? String(payload.result.rtmps.url) : null,
      streamKey: payload.result?.rtmps?.streamKey ? String(payload.result.rtmps.streamKey) : null,
      playbackId: uid,
      playbackUrl: `https://${playbackHost}/${uid}/manifest/video.m3u8`,
      meta: { providerStreamId: uid },
    };
  }

  async release(event: { playbackId: string | null }): Promise<void> {
    if (!this.isConfigured() || !event.playbackId) return;
    await fetch(`${this.apiBase()}/live_inputs/${event.playbackId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${env.cloudflare.apiToken}` },
    }).catch(() => undefined);
  }

  async authorizePlayback(event: { playbackId: string | null }, _viewerKey: string): Promise<PlaybackAuth | null> {
    if (!event.playbackId) return null;
    const customerCode = process.env.CLOUDFLARE_STREAM_CUSTOMER_CODE || '';
    const playbackHost = customerCode ? `customer-${customerCode}.cloudflarestream.com` : 'videodelivery.net';
    return {
      kind: 'hls',
      url: `https://${playbackHost}/${event.playbackId}/manifest/video.m3u8`,
      expiresAt: Date.now() + 60_000,
      qualities: ['auto'],
    };
  }
}

const adapters: Record<string, StreamingAdapter> = {
  relay: new RelayAdapter(),
  mux: new MuxAdapter(),
  cloudflare: new CloudflareStreamAdapter(),
};

export function resolveStreamProvider(preferred?: string): StreamingAdapter {
  const requested = (preferred || env.streamProvider || 'auto').toLowerCase();
  if (requested === 'mux' && adapters.mux.isConfigured()) return adapters.mux;
  if (requested === 'cloudflare' && adapters.cloudflare.isConfigured()) return adapters.cloudflare;
  if (requested === 'relay') return adapters.relay;
  if (requested === 'mux' || requested === 'cloudflare') {
    // Explicitly requested provider lacks credentials -> fail loudly instead of
    // silently downgrading a production event.
    throw new ApiError(503, `${requested} credentials are not configured`, 'stream_unconfigured');
  }
  if (env.mux.configured) return adapters.mux;
  if (env.cloudflare.configured) return adapters.cloudflare;
  return adapters.relay;
}

export function adapterByName(name: string): StreamingAdapter {
  return adapters[name] ?? adapters.relay;
}

export function streamingStatus(): {
  provider: string;
  configuredProviders: string[];
  scaleMode: 'cdn' | 'single-instance-relay';
  message: string;
} {
  const provider = resolveStreamProvider();
  const configured = Object.values(adapters).filter((a) => a.isConfigured()).map((a) => a.name);
  return {
    provider: provider.name,
    configuredProviders: configured,
    scaleMode: provider.name === 'relay' ? 'single-instance-relay' : 'cdn',
    message:
      provider.name === 'relay'
        ? 'Development relay active (single instance). Add Mux or Cloudflare Stream credentials for CDN delivery that can scale to millions of viewers.'
        : `${provider.name} CDN delivery active.`,
  };
}

/** Relay playback token helpers (shared with the stream route). */
export function relayTokenFor(eventId: string, viewerKey: string, ttlSeconds = 60): string {
  return signPayload({ e: eventId, v: viewerKey, k: 'relay' }, ttlSeconds);
}

export function verifyRelayToken(token: string): { e: string; v: string } | null {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const payload = verifyPayload(token) as { k?: string; e?: string; v?: string } | null;
  if (!payload || payload.k !== 'relay' || !payload.e || !payload.v) return null;
  return { e: payload.e, v: payload.v };
}

export function relaySignature(secretPart: string): string {
  return hmacBase64Url(env.appSecret, secretPart);
}

export function hashRelayKey(value: string): string {
  return sha256(value);
}
