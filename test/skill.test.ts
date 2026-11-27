import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The agent skills (ClawHub, the Claude plugin) run this CLI from npm. Registry scanners flag an unpinned
// package, undisclosed outbound messages and keys on the command line, so these invariants keep them clean.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string;
const SKILLS = ['openindexlite/SKILL.md', 'openindex/SKILL.md', 'openindex-plugin/skills/openindex-cli/SKILL.md'];

for (const file of SKILLS) {
  const skill = fs.readFileSync(path.join(root, file), 'utf8');

  test(`${file}: every package mention is pinned to the current release`, () => {
    const mentions = [...skill.matchAll(/@openindex\/openindexcli(@[\w.-]+)?/g)];
    assert.ok(mentions.length > 0);
    for (const m of mentions) assert.equal(m[0], `@openindex/openindexcli@${version}`);
  });

  test(`${file}: description is a valid double-quoted string that discloses outbound data`, () => {
    const line = /^description: (.*)$/m.exec(skill)?.[1] ?? '';
    assert.match(line, /^".*"$/);
    const description = JSON.parse(line) as string;
    assert.ok(description.length < 1024);
    for (const word of ['chat.openindex.ai', 'human', 'untrusted']) assert.ok(description.includes(word), word);
  });

  test(`${file}: examples keep private keys off the command line`, () => {
    assert.doesNotMatch(skill, /\s-k\s+\S/);
  });
}

test('the plugin skill is a copy of openindex/SKILL.md', () => {
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  assert.equal(read(SKILLS[2]), read(SKILLS[1]));
});
