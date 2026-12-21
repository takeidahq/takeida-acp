import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';

/** A person who may log in to the test phone. Only a hash of their secret is stored. */
export interface PhoneUser {
  readonly id: string;
  readonly display_name: string;
  readonly secret_sha256: string;
}

/** An agent allowed to connect over ACP. Only a hash of its key is stored. */
export interface PhoneAgent {
  readonly id: string;
  readonly display_name: string;
  readonly key_sha256: string;
}

export interface Directory {
  readonly users: readonly PhoneUser[];
  readonly agents: readonly PhoneAgent[];
}

export interface PhoneConfig {
  readonly port: number;
  readonly host: string;
  readonly directoryFile: string;
  /** LiveKit URL handed to agents (server-side SDKs on the LAN). */
  readonly livekitUrl: string;
  /** LiveKit URL handed to browsers; differs when the page is reached through a tunnel. */
  readonly livekitPublicUrl: string;
  readonly livekitApiKey: string;
  readonly livekitApiSecret: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`missing required environment variable ${name}`);
  return value;
}

export function loadConfig(): PhoneConfig {
  const livekitUrl = required('LIVEKIT_URL');
  const port = Number(process.env.PORT ?? '8790');
  if (!Number.isInteger(port) || port <= 0) throw new Error('PORT must be a positive integer');
  return {
    port,
    host: process.env.HOST ?? '0.0.0.0',
    directoryFile: process.env.ACP_DIRECTORY_FILE ?? '/etc/acp/directory.json',
    livekitUrl,
    livekitPublicUrl: process.env.LIVEKIT_PUBLIC_URL ?? livekitUrl,
    livekitApiKey: required('LIVEKIT_API_KEY'),
    livekitApiSecret: required('LIVEKIT_API_SECRET'),
  };
}

export function loadDirectory(file: string): Directory {
  if (!existsSync(file)) return { users: [], agents: [] };
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<Directory>;
  return { users: raw.users ?? [], agents: raw.agents ?? [] };
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Constant-time comparison of a presented secret against a stored hash. */
export function matchesHash(presented: string, storedHex: string): boolean {
  const a = Buffer.from(sha256(presented), 'hex');
  const b = Buffer.from(storedHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
