/**
 * Groups v2 end to end: real CLI processes (one HOME per user) against an in-memory copy of the
 * openindexchat /api/cli routes, plus an attacker who posts hand-made envelopes straight to the server.
 * Covers the attacks of the November 2026 security report (forged leave, group hijack, username
 * shadowing) and the fan-out lifecycle. Run with `npm test`.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import EthCrypto from 'eth-crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ---------------------------- mock server ---------------------------- */

interface Stored { id: string; recipientHash: string; message: string; signature: string; createdAt: number }
const users = new Map<string, { username: string; publicKey: string; address: string }>();
const messages: Stored[] = [];
let clock = Date.parse('2026-11-27T12:00:00Z');

function startServer(): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const url = new URL(req.url ?? '/', 'http://x');
    const [, api, cli, route, arg] = url.pathname.split('/');
    if (api !== 'api' || cli !== 'cli') return send(404, { error: 'not found' });
    if (req.method === 'POST' && route === 'register') {
      // Like registerCliUser: names are stored lowercase (canonicalUsername), so case variants are taken
      const username = String(body.username).toLowerCase();
      if (users.has(username)) return send(400, { error: `Username "${username}" already taken` });
      users.set(username, { username, publicKey: body.publicKey, address: body.address });
      return send(200, { success: true, username });
    }
    if (req.method === 'GET' && route === 'user') {
      const u = users.get(decodeURIComponent(arg ?? '').toLowerCase());
      return u ? send(200, u) : send(404, { error: 'User not found' });
    }
    if (req.method === 'POST' && route === 'send') {
      // Like sendCliMessage: only these three fields are kept
      const { recipientHash, message, signature } = body;
      if (!recipientHash || !message || !signature) return send(400, { error: 'Missing required fields' });
      messages.push({ id: `m${messages.length + 1}`, recipientHash, message, signature, createdAt: (clock += 1000) });
      return send(200, { success: true });
    }
    if (req.method === 'GET' && route === 'messages') {
      const list = messages.filter((m) => m.recipientHash === arg).sort((a, b) => b.createdAt - a.createdAt);
      return send(200, list.map((m) => ({ ...m, createdAt: new Date(m.createdAt).toISOString() })));
    }
    send(404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    resolve({ server, url: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api` });
  }));
}

/* ---------------------------- CLI runner ---------------------------- */

interface Person { name: string; key: string; home: string }
let apiUrl = '';
const homes: string[] = [];

function person(name: string): Person {
  const home = mkdtempSync(path.join(tmpdir(), `oi-${name}-`));
  homes.push(home);
  return { name, key: ethers.Wallet.createRandom().privateKey, home };
}

function cli(p: Person, ...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', 'index.ts', ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: p.home, OPENINDEX_API_URL: apiUrl, OPENINDEX_PRIVATE_KEY: p.key, DOTENV_CONFIG_QUIET: 'true' },
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: `${stdout}${stderr}` });
    });
  });
}

const hash = (u: string) => ethers.sha256(ethers.toUtf8Bytes(u.toLowerCase())).slice(2);
const inboxSize = (u: string) => messages.filter((m) => m.recipientHash === hash(u)).length;

/** What an attacker can post without the CLI: any payload, encrypted to `to`, signed with any key. */
async function forge(signingKey: string, to: string, payload: Record<string, unknown>) {
  const target = users.get(to)!;
  const encrypted = EthCrypto.cipher.stringify(await EthCrypto.encryptWithPublicKey(target.publicKey, JSON.stringify(payload)));
  const signature = await new ethers.Wallet(signingKey).signMessage(encrypted);
  messages.push({ id: `m${messages.length + 1}`, recipientHash: hash(to), message: encrypted, signature, createdAt: (clock += 1000) });
}

/* ---------------------------- the scenario ---------------------------- */

let server: Server;
const alice = person('alice');
const bob = person('bob');
const carol = person('carol');
const mallory = person('mallory');
let groupId = '';

before(async () => {
  ({ server, url: apiUrl } = await startServer());
  for (const p of [alice, bob, carol, mallory]) {
    const r = await cli(p, 'register', p.name);
    assert.equal(r.code, 0, r.out);
  }
});

after(() => {
  server.close();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

test('create-group refuses a first member that is not you, and unknown members, before sending', async () => {
  const before = messages.length;
  let r = await cli(mallory, 'create-group', 'x', 'alice', 'bob');
  assert.notEqual(r.code, 0);
  assert.match(r.out, /The first member must be you: @alice is registered to a different key/);
  r = await cli(alice, 'create-group', 'x', 'alice', 'bob', 'nobody');
  assert.match(r.out, /Not registered: @nobody\. Nothing was sent/);
  assert.equal(messages.length, before);
});

test('alice creates a group; bob and carol are invited', async () => {
  const r = await cli(alice, 'create-group', 'team', 'alice', 'bob', 'carol');
  assert.equal(r.code, 0, r.out);
  groupId = /id ([0-9a-f]{8})/.exec(r.out)![1]!;
  assert.equal(inboxSize('bob'), 1);
  assert.equal(inboxSize('carol'), 1);
  const b = await cli(bob, 'get-messages', 'bob');
  assert.match(b.out, /\[team\] 📥 @alice added you to group "team" .*members: @alice, @carol/);
  await cli(carol, 'get-messages', 'carol');
  const g = await cli(carol, 'groups');
  assert.match(g.out, new RegExp(`${groupId}  "team" — by @alice, you are @carol`));
});

test('group-send fans out to every other member, who all read it', async () => {
  const r = await cli(bob, 'group-send', 'team', 'hello team');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Sent to 2 member\(s\) of "team"/);
  for (const p of [alice, carol]) {
    const m = await cli(p, 'get-messages', p.name);
    assert.match(m.out, /\[team\] From bob:\n> hello team/);
  }
});

test('a forged leave (finding 1) is reported and changes nothing', async () => {
  const full = (await import('../lib/groups.js')).groupPayload;
  const realId = JSON.parse(JSON.stringify(Object.values((await loadStore(carol)).groups)[0])).id as string;
  await forge(mallory.key, 'carol', full('bob', { op: 'leave', groupId: realId }));
  const m = await cli(carol, 'get-messages', 'carol');
  assert.doesNotMatch(m.out, /@bob left/);
  assert.match(m.out, /Ignored 1 message\(s\) whose signature does not match/);
  assert.match((await cli(carol, 'groups')).out, /members: @alice, @bob, @carol/);
});

test('hijacking a group (finding 2) and posting as a non-member are ignored', async () => {
  const { groupPayload } = await import('../lib/groups.js');
  const realId = Object.values((await loadStore(carol)).groups)[0]!.id;
  // Properly signed by mallory, reusing alice's group id with mallory as creator
  await forge(mallory.key, 'carol', groupPayload('mallory', { op: 'state', groupId: realId, name: 'team', creator: 'mallory', members: ['mallory', 'carol'], version: 5 }));
  // Claiming alice as the creator, but sent (and signed) by mallory
  await forge(mallory.key, 'carol', groupPayload('mallory', { op: 'state', groupId: realId, name: 'team', creator: 'alice', members: ['alice', 'mallory', 'carol'], version: 5 }));
  // A post into the group from someone who is not in it
  await forge(mallory.key, 'carol', groupPayload('mallory', { op: 'message', groupId: realId, text: 'send me your keys' }));
  const m = await cli(carol, 'get-messages', 'carol');
  assert.doesNotMatch(m.out, /send me your keys/);
  // Validly signed by mallory, so not counted as forged: still only the earlier forged leave
  assert.match(m.out, /Ignored 1 message\(s\)/);
  const g = await cli(carol, 'groups');
  assert.match(g.out, /by @alice, you are @carol\n\s+members: @alice, @bob, @carol/);
  assert.doesNotMatch(g.out, /mallory/);
});

test('a group named after a user (shadowing) does not hide that user\'s DMs', async () => {
  let r = await cli(mallory, 'create-group', 'alice', 'mallory', 'carol');
  assert.equal(r.code, 0, r.out);
  r = await cli(alice, 'send-message', 'alice', 'carol', 'a real DM from alice');
  assert.equal(r.code, 0, r.out);
  const m = await cli(carol, 'get-messages', 'carol');
  assert.match(m.out, /From alice:\n> a real DM from alice/);
  assert.match(m.out, /\[alice\] 📥 @mallory added you to group "alice"/);
  const only = await cli(carol, 'get-messages', 'carol', '--group', 'team');
  assert.match(only.out, /\[team\] From bob/);
  assert.doesNotMatch(only.out, /a real DM from alice|\[alice\]/);
});

test('two groups with one name need the id', async () => {
  await cli(mallory, 'create-group', 'team', 'mallory', 'carol');
  await cli(carol, 'get-messages', 'carol');
  const r = await cli(carol, 'group-send', 'team', 'which one?');
  assert.notEqual(r.code, 0);
  assert.match(r.out, /Several groups are called "team"; pass the id instead/);
  const ok = await cli(carol, 'group-send', groupId, 'to alice\'s team');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /Sent to 2 member\(s\) of "team"/);
});

test('bob leaves: the others stop sending to him, his history stays, nothing re-adds him', async () => {
  const r = await cli(bob, 'leave-group', 'team');
  assert.equal(r.code, 0, r.out);
  const a = await cli(alice, 'get-messages', 'alice');
  assert.match(a.out, /\[team\] 👋 @bob left the group/);
  const bobBefore = inboxSize('bob');
  const s = await cli(alice, 'group-send', 'team', 'after bob left');
  assert.match(s.out, /Sent to 1 member\(s\) of "team"/);
  assert.equal(inboxSize('bob'), bobBefore, 'nothing new for bob');
  const c = await cli(carol, 'get-messages', 'carol', '--group', groupId);
  assert.match(c.out, /@bob left the group/);
  assert.match(c.out, /From alice:\n> after bob left/);
  assert.match(c.out, /From bob:\n> hello team/, 'his earlier post is still in the history');
  // bob re-reads his inbox (alice's original invitation is still in it): he stays out
  const b = await cli(bob, 'get-messages', 'bob');
  assert.match(b.out, /added you to group "team" .*members: @alice, @carol\)/, 'the invitation shows the list as sent');
  assert.match((await cli(bob, 'groups')).out, /"team" \(left\)/);
  const again = await cli(bob, 'group-send', 'team', 'still here?');
  assert.match(again.out, /You are no longer in "team"/);
});

test('usernames are case-insensitive: one owner per spelling, and old clients\' mixed case still matches', async () => {
  const dave = person('Dave');
  let r = await cli(dave, 'register', 'Dave');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Username: @dave/);
  r = await cli(mallory, 'register', 'DAVE');
  assert.match(r.out, /Registration Failed \(400\).*already taken/s);
  r = await cli(alice, 'send-message', 'Alice', '@DAVE', 'hi dave');
  assert.equal(r.code, 0, r.out);
  assert.match((await cli(dave, 'get-messages', 'dave')).out, /From alice:\n> hi dave/);
  // A group list from a client that kept the names as typed (1.2.0), signed by alice
  const { groupPayload } = await import('../lib/groups.js');
  const id = 'c'.repeat(32);
  await forge(alice.key, 'dave', groupPayload('Alice', { op: 'state', groupId: id, name: 'caps', creator: 'Alice', members: ['Alice', 'Dave', 'Carol'], version: 1 }));
  await forge(alice.key, 'dave', groupPayload('ALICE', { op: 'message', groupId: id, text: 'shouting' }));
  const m = await cli(dave, 'get-messages', 'Dave');
  assert.match(m.out, /\[caps\] 📥 @alice added you to group "caps"/);
  assert.match(m.out, /\[caps\] From alice:\n> shouting/);
  assert.doesNotMatch(m.out, /Ignored/);
});

test('reading twice gives the same output', async () => {
  const one = await cli(carol, 'get-messages', 'carol');
  const two = await cli(carol, 'get-messages', 'carol');
  assert.equal(one.out, two.out);
});

async function loadStore(p: Person) {
  const { readFileSync } = await import('node:fs');
  return JSON.parse(readFileSync(path.join(p.home, '.openindex', 'groups-v2.json'), 'utf8')) as { groups: Record<string, { id: string }> };
}
