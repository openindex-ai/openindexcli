import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyGroupOp, findGroups, groupKey, groupPayload, parseGroupOp, resolveActiveGroup,
  type GroupOp, type GroupStore,
} from '../lib/groups.js';

const ID = 'a'.repeat(32);
const OTHER_ID = 'b'.repeat(32);
const CAROL = '0xc0c0';

const state = (over: Partial<Extract<GroupOp, { op: 'state' }>> = {}): GroupOp => ({
  op: 'state', groupId: ID, name: 'team', creator: 'alice', members: ['alice', 'bob', 'carol'], version: 1, ...over,
});
const empty = (): GroupStore => ({ v: 2, groups: {} });
const asCarol = (sender: string, receivedAt: number) => ({ me: 'carol', meAddress: CAROL, sender, receivedAt });

test('parseGroupOp accepts the payloads groupPayload builds and rejects malformed ones', () => {
  assert.deepEqual(parseGroupOp(groupPayload('alice', state(), 5)), state());
  assert.deepEqual(parseGroupOp(groupPayload('bob', { op: 'message', groupId: ID, text: 'hi' })), { op: 'message', groupId: ID, text: 'hi' });
  assert.equal(parseGroupOp({ type: 'GROUP_SETUP', groupId: 'team' }), null, 'v1 payloads');
  assert.equal(parseGroupOp({ ...groupPayload('alice', state()), groupId: 'team' }), null, 'ids are random hex');
  assert.equal(parseGroupOp(groupPayload('alice', state({ members: ['alice'] }))), null, 'two members at least');
  assert.equal(parseGroupOp(groupPayload('alice', state({ members: ['bob', 'carol'] }))), null, 'creator is a member');
  assert.equal(parseGroupOp(groupPayload('alice', state({ members: ['alice', 'bob', 'bob'] }))), null, 'no duplicates');
  assert.equal(parseGroupOp(groupPayload('alice', state({ version: 0 }))), null);
  assert.equal(parseGroupOp(groupPayload('bob', { op: 'message', groupId: ID, text: '' })), null);
  assert.equal(parseGroupOp({ ...groupPayload('bob', { op: 'leave', groupId: ID }), op: 'kick' }), null);
});

test('member names are compared lowercase', () => {
  assert.deepEqual(parseGroupOp(groupPayload('Alice', state({ creator: 'Alice', members: ['Alice', 'BOB', 'carol'] }))), state());
  assert.equal(parseGroupOp(groupPayload('alice', state({ members: ['alice', 'Bob', 'bob'] }))), null, 'case variants are duplicates');
});

test('only the creator can create a group, and only for its members', () => {
  const store = empty();
  assert.equal(applyGroupOp(store, asCarol('mallory', 1), state()).kind, 'ignored', 'list claiming alice, sent by mallory');
  assert.equal(applyGroupOp(store, asCarol('mallory', 1), state({ creator: 'mallory', members: ['mallory', 'bob'] })).kind, 'ignored', 'carol not listed');
  const e = applyGroupOp(store, asCarol('alice', 2), state());
  assert.equal(e.kind, 'state');
  assert.equal(e.kind === 'state' && e.isNew, true);
  assert.equal(store.groups[groupKey(CAROL, ID)]?.status, 'active');
});

test('an existing group id cannot be taken over, and replays are history only', () => {
  const store = empty();
  applyGroupOp(store, asCarol('alice', 1), state());
  const hijack = applyGroupOp(store, asCarol('mallory', 2), state({ creator: 'mallory', members: ['mallory', 'carol'], version: 9 }));
  assert.deepEqual(hijack, { kind: 'ignored', reason: 'group id belongs to another creator' });
  const replay = applyGroupOp(store, asCarol('alice', 1), state());
  assert.equal(replay.kind === 'state' && !replay.isNew, true);
  assert.deepEqual(store.groups[groupKey(CAROL, ID)]?.members, ['alice', 'bob', 'carol']);
});

test('messages only from members; a leave keeps earlier history and blocks later posts', () => {
  const store = empty();
  applyGroupOp(store, asCarol('alice', 1), state());
  const msg = (sender: string, at: number) => applyGroupOp(store, asCarol(sender, at), { op: 'message', groupId: ID, text: 'x' }).kind;
  assert.equal(msg('mallory', 2), 'ignored');
  assert.equal(msg('bob', 3), 'message');
  assert.equal(applyGroupOp(store, asCarol('mallory', 4), { op: 'leave', groupId: ID }).kind, 'ignored', 'outsiders cannot leave for anyone');
  assert.equal(applyGroupOp(store, asCarol('bob', 5), { op: 'leave', groupId: ID }).kind, 'leave');
  assert.deepEqual(store.groups[groupKey(CAROL, ID)]?.members, ['alice', 'carol']);
  // The inbox is re-read in full: bob's earlier post still shows, nothing after his leave does
  assert.equal(msg('bob', 3), 'message');
  assert.equal(msg('bob', 6), 'ignored');
  assert.equal(applyGroupOp(store, asCarol('bob', 5), { op: 'leave', groupId: ID }).kind, 'leave', 'replayed leave');
  // Re-reading the creator's original list does not bring bob back
  applyGroupOp(store, asCarol('alice', 1), state());
  assert.deepEqual(store.groups[groupKey(CAROL, ID)]?.members, ['alice', 'carol']);
});

test('after I leave, older history shows and newer posts do not', () => {
  const store = empty();
  applyGroupOp(store, asCarol('alice', 1), state());
  const g = store.groups[groupKey(CAROL, ID)]!;
  g.status = 'left';
  g.leftAt = 10;
  const msg = (at: number) => applyGroupOp(store, asCarol('bob', at), { op: 'message', groupId: ID, text: 'x' }).kind;
  assert.equal(msg(9), 'message');
  assert.equal(msg(11), 'ignored');
  assert.equal(applyGroupOp(store, asCarol('alice', 1), state()).kind, 'state', 'the invite is history; status stays left');
  assert.equal(g.status, 'left');
});

test('a newer member list from the creator applies; dropping me marks the group removed', () => {
  const store = empty();
  applyGroupOp(store, asCarol('alice', 1), state());
  const e = applyGroupOp(store, asCarol('alice', 2), state({ version: 2, members: ['alice', 'bob'] }));
  assert.equal(e.kind === 'state' && e.removedMe, true);
  assert.equal(store.groups[groupKey(CAROL, ID)]?.status, 'removed');
  assert.equal(applyGroupOp(store, asCarol('alice', 1), state()).kind, 'ignored', 'older list after a newer one');
});

test('groups are per identity, and names resolve unambiguously', () => {
  const store = empty();
  applyGroupOp(store, asCarol('alice', 1), state());
  applyGroupOp(store, { me: 'bob', meAddress: '0xb0b0', sender: 'alice', receivedAt: 1 }, state());
  assert.equal(Object.keys(store.groups).length, 2, 'two identities on one machine keep their own record');
  assert.equal(resolveActiveGroup(store, CAROL, 'team').me, 'carol');
  applyGroupOp(store, asCarol('mallory', 2), state({ groupId: OTHER_ID, creator: 'mallory', members: ['mallory', 'carol'] }));
  assert.throws(() => resolveActiveGroup(store, CAROL, 'team'), /Several groups are called "team"/);
  assert.equal(resolveActiveGroup(store, CAROL, OTHER_ID.slice(0, 8)).creator, 'mallory');
  assert.equal(findGroups(store, CAROL, 'aaaaa').length, 0, 'id prefixes need 6 characters');
  assert.throws(() => resolveActiveGroup(store, CAROL, 'nope'), /No group "nope"/);
});
