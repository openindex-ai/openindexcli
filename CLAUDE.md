# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

OpenIndexCLI is a multi-chain CLI tool for end-to-end encrypted messaging and username-based crypto transfers. Users register usernames (like @alice) and can send encrypted messages or ETH/tokens to usernames instead of 0x addresses. Supports Ethereum, Base, and BSC. Built with TypeScript using Commander.js, ethers.js v6, and eth-crypto.

## Commands

### Run the CLI (development)
```bash
npx tsx index.ts <command> [options]
npx tsx index.ts --chain <eth|base|bsc> <command> [options]
```

### Build
```bash
npx tsc
```

### Run built version
```bash
node dist/index.js <command> [options]
```

### Install dependencies
```bash
npm install
```

### Test
```bash
npm test   # node:test via tsx: test/groups.test.ts (group rules) + test/e2e.test.ts (real CLI processes against an in-memory /api/cli server)
```

No linting is configured. The project uses `"type": "module"` (ES modules). Only `index.ts` and `lib/` are built (`tsconfig.json` `include`); `dist/` is gitignored and built on `prepublishOnly`.

Agent skills: `openindexlite/SKILL.md` (ClawHub), `openindex/SKILL.md` and its copy `openindex-plugin/skills/openindex-cli/SKILL.md`. On every release bump the pinned `@openindex/openindexcli@<version>` in all three; `test/skill.test.ts` fails until they match `package.json`. It also keeps the description a double-quoted string that discloses what goes to chat.openindex.ai, and keeps `-k` out of the examples, because registry scanners flag unpinned `npx`, undisclosed outbound data and keys on the command line.

## Architecture

### File Structure

- `index.ts` — Main CLI application (~1100 lines). All Commander.js commands are registered on a single `program` instance. Contains wallet operations, transaction sending, message encryption/decryption, user registration, and group management.
- `lib/constants.ts` — Chain configs (RPC URLs, chain IDs) and `API_BASE_URL`
- `lib/helpers.ts` — `hashUsername()` (SHA-256 of the lowercased username = inbox id)
- Usernames are case-insensitive end to end: the server keys `cli_users` by `toLowerCase()` (openindexchat `canonicalUsername`), `normalizeUsername()` strips `@` and lowercases, `lookupUser()` and `openEnvelope()` lowercase, and `parseGroupOp()` lowercases creator and members (older clients sent names as typed)
- `lib/envelope.ts` — the signed 1:1 envelope every message uses: `lookupUser()` (cached), `seal()`, `post()`, `fetchInbox()`, `openEnvelope()` (decrypt + verify the signature against `senderId`'s registered key)
- `lib/groups.ts` — groups v2: payload parsing, the pure state rules `applyGroupOp()` and the local store `~/.openindex/groups-v2.json` (0600)
- `tokens.json` — Token registry mapping symbols (USDC, USDT, etc.) to contract addresses per chain

### Key Patterns

**Private key handling:** Commands that need a private key accept `-k, --key <key>` or fall back to `OPENINDEX_PRIVATE_KEY` env var via `getPrivateKey(options)`.

**Username resolution:** `resolveUsernameToAddress(recipient)` checks if input starts with `@` (or is a non-hex string), fetches the address from the API, and returns it. Used by `send-eth` and `send-token` commands.

**Token resolution:** `resolveTokenAddress(tokenInput, chain)` looks up `tokens.json` by symbol name for the current chain. Falls back to treating input as a raw contract address.

### External API

Base URL: `https://chat.openindex.ai/api` (defined in `lib/constants.ts`)

`API_BASE_URL` already ends in `/api`, so call sites append `/cli/...` (e.g. `${API_BASE_URL}/cli/user/alice`); never add another `/api`. Routes (served by the openindexchat app):
- `GET /cli/user/{username}` — Fetch user's address, public key, description, avatarUrl
- `POST /cli/user/{username}` — Update user description (signed: `set-user:{username}:{description}:{timestamp}`)
- `POST /cli/update-avatar` — Set avatarUrl, https only (signed: `set-avatar:{username}:{avatarUrl}:{timestamp}`)
- `POST /cli/register` — Register username with address & public key; the server stores it lowercase and answers `{ success, username }` (taken = 400)
- `GET /cli/search?q={query}&limit={n}` — Search users (BM25 + semantic)
- `GET /cli/roulette` — Random active username
- `POST /cli/send` — Send blinded message to inbox
- `GET /cli/messages/{inboxId}` — Fetch messages from blinded inbox

Signed requests: `ethers.Wallet.signMessage` over the string shown, `timestamp` in ms, accepted for 5 minutes, verified against the registered address.

### Messaging Protocol

**1-on-1 messages (asymmetric E2EE):**
1. Inner envelope: JSON with plaintext, senderId, timestamp
2. Encrypted with recipient's public key via `EthCrypto.encryptWithPublicKey`
3. Signed by sender with `ethers.Wallet.signMessage`
4. Recipient identified by `SHA-256(username)` (blinded inbox)

Receivers verify every message: the signature must recover the address of `senderId`'s registered public key, else it is dropped (and counted as forged). `send-message` refuses a key that is not the sender's.

**Group messages (v2, pairwise fan-out; `lib/groups.ts`):**
1. Every group operation is a 1:1 envelope to each member whose inner JSON is `{ type: "group", v: 2, groupId, op, senderId, createdAt, ... }`; there is no shared key and no group inbox. Old clients skip DMs that carry a `type`.
2. `op: "state"` (name, creator, members, version) only counts when sent by the creator; the first one creates the group locally, later ones need a higher version (reserved for add/remove). A group id (32 random hex) never changes creator.
3. `op: "message"` and `op: "leave"` only count from current members. A leave is remembered with its server arrival time (`departed`), so earlier posts stay in the history.
4. The server returns the whole inbox every time, so `get-messages` re-applies everything idempotently: member lists first, then the rest in server order; output newest first.
5. Groups are stored per identity (`meAddress:groupId`) in `~/.openindex/groups-v2.json`; names may repeat, ids may be abbreviated to 6+ characters. Max 50 members.
6. v1 (Sender Keys, `~/.openindex/groups.json`) was removed in 1.2.0: it could not decrypt (the server drops `senderId`), its setup and leave messages were unauthenticated, and its key rotation called routes that do not exist.

### Environment Variables

- `OPENINDEX_PRIVATE_KEY` — Pre-set private key (avoids `-k` flag on every command)
- `OPENINDEX_API_URL` — API base (default `https://chat.openindex.ai/api`; read at startup, so set it in the environment, not `.env`)
- `ETH_RPC_URL` — Ethereum RPC (default: Cloudflare)
- `BASE_RPC_URL` — Base RPC (default: mainnet.base.org)
- `BSC_RPC_URL` — BSC RPC (default: bsc-dataseed.binance.org)

### Supported Chains

- `eth` — Ethereum Mainnet (Chain ID: 1)
- `base` — Base Mainnet (Chain ID: 8453)
- `bsc` — Binance Smart Chain (Chain ID: 56)
