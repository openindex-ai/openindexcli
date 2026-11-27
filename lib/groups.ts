import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Groups v2: pairwise fan-out over the signed 1:1 envelope (lib/envelope.ts).
 *
 * Every group operation is an ordinary DM to each member whose inner JSON carries
 * `{ type: "group", v: 2, groupId, op, ... }` next to `senderId`/`createdAt`. There is no shared key
 * and no group inbox: a member who leaves is simply no longer sent anything. Old clients see a DM with
 * a `type` and skip it.
 *
 * Who may do what (checked against the verified sender only):
 * - `state` (the member list) comes from the group's creator only; the first one creates the group
 *   locally, later ones must carry a higher `version` (reserved for add/remove; v2.0 only sends 1).
 *   A group id is random and is never taken over by another creator.
 * - `message` and `leave` come from current members only.
 *
 * The inbox is re-read in full every time, so applying it must be idempotent: states are versioned,
 * and a leave is remembered with the server time it arrived (`departed`), so earlier messages from that
 * member still show in the history while nothing later is accepted from them.
 */

export const GROUP_PROTOCOL = 2;
export const MAX_GROUP_MEMBERS = 50;
export const MAX_GROUP_NAME = 64;
export const MAX_GROUP_TEXT = 10_000;
const GROUP_ID_RE = /^[0-9a-f]{32}$/;
const USERNAME_RE = /^[^\s/@]{1,64}$/;

export type GroupOp =
  | { op: 'state'; groupId: string; name: string; creator: string; members: string[]; version: number }
  | { op: 'message'; groupId: string; text: string }
  | { op: 'leave'; groupId: string };

export interface GroupRecord {
  id: string;
  name: string;
  creator: string;
  /** current members, creator included, me included while active */
  members: string[];
  version: number;
  /** my username in this group, and the address of the key that reads it (lowercase) */
  me: string;
  meAddress: string;
  status: 'active' | 'left' | 'removed';
  joinedAt: number;
  leftAt: number | null;
  /** members who left: username → server time the leave arrived */
  departed: Record<string, number>;
}

export interface GroupStore {
  v: 2;
  groups: Record<string, GroupRecord>;
}

export const groupKey = (meAddress: string, id: string) => `${meAddress.toLowerCase()}:${id}`;

export function validGroupName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_GROUP_NAME && !/[\u0000-\u001f\u007f]/.test(name);
}

export function validUsername(name: string): boolean {
  return USERNAME_RE.test(name);
}

/** The group operation carried by a decrypted payload, or null when it is not a valid v2 group payload. */
export function parseGroupOp(p: Record<string, unknown>): GroupOp | null {
  if (p.type !== 'group' || p.v !== GROUP_PROTOCOL) return null;
  const groupId = p.groupId;
  if (typeof groupId !== 'string' || !GROUP_ID_RE.test(groupId)) return null;
  switch (p.op) {
    case 'state': {
      const { name, version } = p;
      if (typeof name !== 'string' || !validGroupName(name)) return null;
      if (typeof p.creator !== 'string' || !validUsername(p.creator)) return null;
      if (!Array.isArray(p.members) || p.members.length < 2 || p.members.length > MAX_GROUP_MEMBERS) return null;
      if (!p.members.every((m): m is string => typeof m === 'string' && validUsername(m))) return null;
      // Usernames are case-insensitive: compare them lowercase (a list naming "Bob" and "bob" is a duplicate)
      const creator = p.creator.toLowerCase();
      const members = (p.members as string[]).map((m) => m.toLowerCase());
      if (new Set(members).size !== members.length || !members.includes(creator)) return null;
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
      return { op: 'state', groupId, name, creator, members, version };
    }
    case 'message':
      if (typeof p.text !== 'string' || p.text.length === 0 || p.text.length > MAX_GROUP_TEXT) return null;
      return { op: 'message', groupId, text: p.text };
    case 'leave':
      return { op: 'leave', groupId };
    default:
      return null;
  }
}

/** The inner payload for a group operation (the caller adds nothing; seal() encrypts and signs it). */
export function groupPayload(senderId: string, op: GroupOp, now = Date.now()): Record<string, unknown> {
  return { type: 'group', v: GROUP_PROTOCOL, senderId, createdAt: now, ...op };
}

export type GroupEvent =
  /** a member list from the creator (`members` as sent, for the history): `isNew` the first time this group is seen */
  | { kind: 'state'; group: GroupRecord; members: string[]; isNew: boolean; removedMe: boolean }
  | { kind: 'message'; group: GroupRecord; text: string }
  | { kind: 'leave'; group: GroupRecord; member: string }
  | { kind: 'ignored'; reason: string };

export interface ApplyContext {
  me: string;
  meAddress: string;
  sender: string;
  /** server time the envelope arrived */
  receivedAt: number;
}

/** Whether `member` was a member when something they sent arrived at `at`. */
function wasMember(g: GroupRecord, member: string, at: number): boolean {
  const departedAt = g.departed[member];
  if (departedAt !== undefined) return at < departedAt;
  return g.members.includes(member);
}

/** Apply one verified group operation to the store (mutates it) and say what it means for the reader. */
export function applyGroupOp(store: GroupStore, ctx: ApplyContext, op: GroupOp): GroupEvent {
  const key = groupKey(ctx.meAddress, op.groupId);
  const g = store.groups[key];

  if (op.op === 'state') {
    if (ctx.sender !== op.creator) return { kind: 'ignored', reason: 'member list not sent by its creator' };
    if (ctx.sender === ctx.me) return { kind: 'ignored', reason: 'own member list' };
    if (!g) {
      if (!op.members.includes(ctx.me)) return { kind: 'ignored', reason: 'not a member' };
      const created: GroupRecord = {
        id: op.groupId,
        name: op.name,
        creator: op.creator,
        members: [...op.members],
        version: op.version,
        me: ctx.me,
        meAddress: ctx.meAddress.toLowerCase(),
        status: 'active',
        joinedAt: ctx.receivedAt,
        leftAt: null,
        departed: {},
      };
      store.groups[key] = created;
      return { kind: 'state', group: created, members: op.members, isNew: true, removedMe: false };
    }
    if (g.creator !== op.creator) return { kind: 'ignored', reason: 'group id belongs to another creator' };
    if (op.version < g.version) return { kind: 'ignored', reason: 'older member list' };
    if (op.version === g.version) return { kind: 'state', group: g, members: op.members, isNew: false, removedMe: false }; // replay: history only
    // A newer list from the creator (add/remove, once supported). Members who left after it was sent stay out.
    g.version = op.version;
    g.name = op.name;
    g.members = op.members.filter((m) => !(g.departed[m] !== undefined && g.departed[m]! > ctx.receivedAt));
    for (const m of g.members) if (g.departed[m] !== undefined && g.departed[m]! <= ctx.receivedAt) delete g.departed[m];
    const removedMe = g.status === 'active' && !g.members.includes(ctx.me);
    if (removedMe) {
      g.status = 'removed';
      g.leftAt = ctx.receivedAt;
    }
    return { kind: 'state', group: g, members: op.members, isNew: false, removedMe };
  }

  if (!g) return { kind: 'ignored', reason: 'unknown group' };
  if (ctx.sender === ctx.me) return { kind: 'ignored', reason: 'own message' };

  if (op.op === 'message') {
    if (!wasMember(g, ctx.sender, ctx.receivedAt)) return { kind: 'ignored', reason: 'sender is not a member' };
    if (g.leftAt !== null && ctx.receivedAt >= g.leftAt) return { kind: 'ignored', reason: 'arrived after I left' };
    return { kind: 'message', group: g, text: op.text };
  }

  // leave
  if (g.departed[ctx.sender] !== undefined) return { kind: 'leave', group: g, member: ctx.sender }; // replay
  if (!g.members.includes(ctx.sender)) return { kind: 'ignored', reason: 'sender is not a member' };
  g.members = g.members.filter((m) => m !== ctx.sender);
  g.departed[ctx.sender] = ctx.receivedAt;
  return { kind: 'leave', group: g, member: ctx.sender };
}

/** Groups of the identity holding `meAddress` whose name is `query`, or whose id starts with it (6+ chars). */
export function findGroups(store: GroupStore, meAddress: string, query: string): GroupRecord[] {
  const addr = meAddress.toLowerCase();
  const q = query.toLowerCase();
  return Object.values(store.groups).filter(
    (g) => g.meAddress === addr && (g.name === query || (q.length >= 6 && g.id.startsWith(q))),
  );
}

/** The one active group `query` names for this identity; throws with the candidates when ambiguous. */
export function resolveActiveGroup(store: GroupStore, meAddress: string, query: string): GroupRecord {
  const found = findGroups(store, meAddress, query);
  const active = found.filter((g) => g.status === 'active');
  if (active.length === 1) return active[0]!;
  if (active.length > 1) {
    const list = active.map((g) => `  ${g.id.slice(0, 8)}  "${g.name}" by @${g.creator}`).join('\n');
    throw new Error(`Several groups are called "${query}"; pass the id instead:\n${list}`);
  }
  if (found.length) throw new Error(`You are no longer in "${query}".`);
  throw new Error(`No group "${query}" for this key. Run get-messages first to receive invitations, or groups to list them.`);
}

/* ------------------------------ Local store ------------------------------ */

const configDir = () => path.join(os.homedir(), '.openindex');
const storePath = () => path.join(configDir(), 'groups-v2.json');

/** Records saved by 1.2.0 kept names as typed; usernames are compared lowercase since 1.2.1. */
function lowercaseNames(g: GroupRecord) {
  g.creator = g.creator.toLowerCase();
  g.me = g.me.toLowerCase();
  g.members = [...new Set(g.members.map((m) => m.toLowerCase()))];
  g.departed = Object.fromEntries(Object.entries(g.departed).map(([m, at]) => [m.toLowerCase(), at]));
}

export function loadGroupStore(): GroupStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
    if (parsed && parsed.v === 2 && parsed.groups && typeof parsed.groups === 'object') {
      const store = parsed as GroupStore;
      for (const g of Object.values(store.groups)) lowercaseNames(g);
      return store;
    }
  } catch {
    // missing or unreadable: start empty
  }
  return { v: 2, groups: {} };
}

export function saveGroupStore(store: GroupStore): void {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const file = storePath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
