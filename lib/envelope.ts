import EthCrypto from 'eth-crypto';
import { ethers } from 'ethers';
import { API_BASE_URL } from './constants.js';
import { hashUsername } from './helpers.js';

/**
 * The 1:1 envelope every message travels in (DMs and, since groups v2, group traffic):
 * the inner JSON (which carries `senderId`) is ECIES-encrypted to the recipient's registered public key,
 * the ciphertext string is signed with the sender's wallet (`signMessage`), and the result is posted to
 * the recipient's inbox `sha256(lowercase(username))`. The server stores `{recipientHash, message,
 * signature}` and nothing else, so the sender is only known after decrypting, and only trusted after the
 * signature recovers the address of `senderId`'s registered public key.
 */

export interface RegisteredUser {
  username: string;
  publicKey: string;
  /** derived from the public key, lowercase: what a valid signature must recover */
  address: string;
}

const users = new Map<string, Promise<RegisteredUser | null>>();

/** Registered user by exact username (no leading @), cached for this run; null when not registered. */
export function lookupUser(name: string): Promise<RegisteredUser | null> {
  const username = name.toLowerCase(); // names are case-insensitive; the server stores them lowercase
  let user = users.get(username);
  if (!user) {
    user = (async () => {
      const res = await fetch(`${API_BASE_URL}/cli/user/${encodeURIComponent(username)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Looking up @${username} failed: HTTP ${res.status}`);
      const data = (await res.json()) as { publicKey?: unknown };
      if (typeof data.publicKey !== 'string' || !data.publicKey) return null;
      return { username, publicKey: data.publicKey, address: EthCrypto.publicKey.toAddress(data.publicKey).toLowerCase() };
    })();
    users.set(username, user);
  }
  return user;
}

export interface Envelope {
  recipientHash: string;
  message: string;
  signature: string;
}

export async function seal(privateKey: string, recipient: RegisteredUser, payload: object): Promise<Envelope> {
  const encrypted = await EthCrypto.encryptWithPublicKey(recipient.publicKey, JSON.stringify(payload));
  const message = EthCrypto.cipher.stringify(encrypted);
  const signature = await new ethers.Wallet(privateKey).signMessage(message);
  return { recipientHash: hashUsername(recipient.username), message, signature };
}

export async function post(envelope: Envelope): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/cli/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export interface InboxMessage {
  id: string;
  message?: unknown;
  signature?: unknown;
  createdAt?: unknown;
}

export async function fetchInbox(username: string): Promise<InboxMessage[]> {
  const res = await fetch(`${API_BASE_URL}/cli/messages/${hashUsername(username)}`);
  if (!res.ok) throw new Error(`Fetching the inbox failed: HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? (data as InboxMessage[]) : [];
}

export type Opened =
  /** not encrypted to this key, not JSON, or no sender (v1 group key notes): skipped silently */
  | { kind: 'unreadable'; id: string }
  /** claims a sender but the signature does not match that sender's registered key */
  | { kind: 'forged'; id: string; claimedSender: string }
  | {
      kind: 'ok';
      id: string;
      senderId: string;
      /** server time (ms): trusted for ordering */
      receivedAt: number;
      /** the sender's own clock, for display */
      createdAt: number;
      payload: Record<string, unknown>;
    };

export async function openEnvelope(privateKey: string, msg: InboxMessage): Promise<Opened> {
  const id = String(msg.id);
  if (typeof msg.message !== 'string' || typeof msg.signature !== 'string') return { kind: 'unreadable', id };

  let payload: Record<string, unknown>;
  try {
    const decrypted = await EthCrypto.decryptWithPrivateKey(privateKey, EthCrypto.cipher.parse(msg.message));
    const parsed = JSON.parse(decrypted);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'unreadable', id };
    payload = parsed as Record<string, unknown>;
  } catch {
    return { kind: 'unreadable', id };
  }

  if (typeof payload.senderId !== 'string' || !payload.senderId) return { kind: 'unreadable', id };
  // Older clients sent the name as typed; compare it the way the server stores it
  const senderId = payload.senderId.toLowerCase();

  const sender = await lookupUser(senderId);
  let recovered: string;
  try {
    recovered = ethers.verifyMessage(msg.message, msg.signature).toLowerCase();
  } catch {
    return { kind: 'forged', id, claimedSender: senderId };
  }
  if (!sender || recovered !== sender.address) return { kind: 'forged', id, claimedSender: senderId };

  const receivedAt = typeof msg.createdAt === 'string' || typeof msg.createdAt === 'number' ? new Date(msg.createdAt).getTime() : NaN;
  const createdAt = typeof payload.createdAt === 'number' ? payload.createdAt : NaN;
  return {
    kind: 'ok',
    id,
    senderId,
    receivedAt: Number.isFinite(receivedAt) ? receivedAt : 0,
    createdAt: Number.isFinite(createdAt) ? createdAt : Number.isFinite(receivedAt) ? receivedAt : 0,
    payload,
  };
}
