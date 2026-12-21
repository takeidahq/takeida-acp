#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { loadDirectory, sha256, type Directory } from './config.js';

/**
 * Manages the test phone's directory file (users and agents). Secrets are
 * generated here, printed once, and stored only as SHA-256 hashes.
 *
 *   acp-test-phone-admin add-user  <id> "<display name>"
 *   acp-test-phone-admin add-agent <id> "<display name>"
 *   acp-test-phone-admin list
 */
const file = process.env.ACP_DIRECTORY_FILE ?? '/etc/acp/directory.json';
const [command, id, ...nameParts] = process.argv.slice(2);
const name = nameParts.join(' ') || id;

function save(dir: Directory): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(dir, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function checkId(value: string | undefined): string {
  if (value === undefined || !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(value)) {
    console.error('id must be 2-63 chars of a-z, 0-9, _ or -');
    process.exit(2);
  }
  return value;
}

const dir = loadDirectory(file);
switch (command) {
  case 'add-user': {
    const userId = checkId(id);
    const secret = randomBytes(18).toString('base64url');
    save({ ...dir, users: [...dir.users.filter((u) => u.id !== userId), { id: userId, display_name: name ?? userId, secret_sha256: sha256(secret) }] });
    console.log(`user ${userId} saved. Secret (shown once): ${secret}`);
    break;
  }
  case 'add-agent': {
    const agentId = checkId(id);
    const key = `acp_${randomBytes(24).toString('base64url')}`;
    save({ ...dir, agents: [...dir.agents.filter((a) => a.id !== agentId), { id: agentId, display_name: name ?? agentId, key_sha256: sha256(key) }] });
    console.log(`agent ${agentId} saved. Agent key (shown once): ${key}`);
    break;
  }
  case 'list':
    console.log(JSON.stringify({ users: dir.users.map((u) => u.id), agents: dir.agents.map((a) => a.id) }));
    break;
  default:
    console.error('usage: acp-test-phone-admin add-user|add-agent <id> [display name] | list');
    process.exit(2);
}
