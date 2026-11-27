#!/usr/bin/env node
import { ethers } from "ethers";
import { randomBytes } from 'crypto';
import EthCrypto from 'eth-crypto';
import { Command } from "commander";
import * as dotenv from "dotenv";
import tokenRegistryData from './tokens.json' with { type: 'json' };
import { CHAIN_CONFIGS, API_BASE_URL } from './lib/constants.js';
import { fetchInbox, lookupUser, openEnvelope, post, seal } from './lib/envelope.js';
import {
  MAX_GROUP_MEMBERS, MAX_GROUP_NAME, MAX_GROUP_TEXT, applyGroupOp, findGroups, groupKey, groupPayload,
  loadGroupStore, parseGroupOp, resolveActiveGroup, saveGroupStore, validGroupName, validUsername,
  type GroupEvent, type GroupRecord,
} from './lib/groups.js';

dotenv.config();

type ChainKey = keyof typeof CHAIN_CONFIGS;

// Token registry - imported from tokens.json
const TOKEN_REGISTRY: Record<ChainKey, Record<string, string>> = tokenRegistryData as Record<ChainKey, Record<string, string>>;

// Function to resolve token symbol to address
function resolveTokenAddress(tokenInput: string, chain: ChainKey): string {
  // If it's already an address (starts with 0x), return it
  if (tokenInput.startsWith("0x")) {
    return tokenInput;
  }

  // Try to resolve as a symbol
  const upperSymbol = tokenInput.toUpperCase();
  const address = TOKEN_REGISTRY[chain]?.[upperSymbol];
  
  if (!address) {
    throw new Error(
      `Token "${tokenInput}" not found in ${chain.toUpperCase()} registry. ` +
      `Use full contract address or one of: ${Object.keys(TOKEN_REGISTRY[chain] || {}).join(", ")}`
    );
  }

  return address;
}

// Usernames are case-insensitive (the inbox id hashes the lowercase name, and the server stores names
// lowercase): drop a leading @ and lowercase, so group membership and sender checks compare equal
function normalizeUsername(username: string): string {
  return (username.startsWith('@') ? username.slice(1) : username).toLowerCase();
}

// Function to resolve username to Ethereum address
async function resolveUsernameToAddress(recipient: string): Promise<string> {
  // If it's already an address (starts with 0x), return it
  if (recipient.startsWith("0x")) {
    return recipient;
  }

  // Normalize username (remove @ if present)
  const username = normalizeUsername(recipient);

  try {
    console.log(`🔍 Looking up username: ${username}`);
    const response = await fetch(`${API_BASE_URL}/cli/user/${username}`);
    
    if (!response.ok) {
      throw new Error(`Username "${username}" not found. Register first with: register ${username} -k YOUR_KEY`);
    }

    const data = await response.json();
    
    if (!data.address) {
      throw new Error(`Username "${username}" exists but has no address registered`);
    }

    console.log(`✅ Resolved @${username} → ${data.address}`);
    return data.address;
  } catch (error: any) {
    throw new Error(`Failed to resolve username "${username}": ${error.message}`);
  }
}

// Function to get provider for a specific chain
function getProvider(chain: ChainKey = "eth"): ethers.JsonRpcProvider {
  const config = CHAIN_CONFIGS[chain];
  if (!config) {
    throw new Error(`Unsupported chain: ${chain}. Use: eth, base, or bsc`);
  }
  return new ethers.JsonRpcProvider(config.rpcUrl);
}

// Helper to get private key from options or environment variable
function getPrivateKey(options: { key?: string }): string {
  const key = options.key || process.env.OPENINDEX_PRIVATE_KEY;
  if (!key) {
    throw new Error("Private key required. Use --key option or set OPENINDEX_PRIVATE_KEY environment variable.");
  }
  return key;
}


const program = new Command();

program
  .name("openindexcli")
  .description("OpenIndex CLI for end-to-end encrypted messaging and crypto transfers")
  .version("1.2.1")
  .option("--chain <chain>", "Blockchain to use (eth, base, bsc)", "eth");

// --- COMMAND: List Chains ---
program
  .command("chains")
  .description("List supported blockchain networks")
  .action(() => {
    console.log("🔗 Supported Blockchains:\n");
    Object.entries(CHAIN_CONFIGS).forEach(([key, config]) => {
      console.log(`  ${key.toUpperCase().padEnd(6)} - ${config.name}`);
      console.log(`         RPC: ${config.rpcUrl}`);
      console.log(`         Chain ID: ${config.chainId}\n`);
    });
    console.log("💡 Use --chain <key> to specify which blockchain to use");
    console.log("   Example: npx ts-node index.ts --chain base balance 0x...");
  });

// --- COMMAND: List Tokens ---
program
  .command("tokens")
  .description("List supported token symbols for each chain")
  .action(() => {
    const opts = program.opts();
    const selectedChain = opts.chain as ChainKey;
    
    if (selectedChain && selectedChain !== "eth") {
      // Show tokens for specific chain
      const tokens = TOKEN_REGISTRY[selectedChain];
      console.log(`\n🪙 Supported Tokens on ${CHAIN_CONFIGS[selectedChain].name}:\n`);
      Object.entries(tokens).forEach(([symbol, address]) => {
        console.log(`  ${symbol.padEnd(6)} - ${address}`);
      });
      console.log(`\n💡 Use token symbols instead of addresses:`);
      console.log(`   npx ts-node index.ts --chain ${selectedChain} token-balance ${Object.keys(tokens)[0]} 0x...`);
    } else {
      // Show all chains
      console.log("🪙 Supported Token Symbols by Chain:\n");
      Object.entries(TOKEN_REGISTRY).forEach(([chain, tokens]) => {
        console.log(`${CHAIN_CONFIGS[chain as ChainKey].name} (${chain.toUpperCase()}):`);
        console.log(`  ${Object.keys(tokens).join(", ")}\n`);
      });
      console.log("💡 Use token symbols instead of addresses:");
      console.log("   npx ts-node index.ts --chain base token-balance USDC 0x...");
      console.log("   npx ts-node index.ts --chain eth send-token USDT 0xRecipient 100 -k KEY");
    }
  });

// --- COMMAND: Create Wallet ---
program
  .command("create [mnemonic...]")
  .description("Generate a new random Ethereum wallet or restore from mnemonic")
  .action((mnemonicWords) => {
    try {
      let wallet: ethers.HDNodeWallet;
      
      if (mnemonicWords && mnemonicWords.length > 0) {
        // Restore wallet from provided mnemonic
        const mnemonicPhrase = mnemonicWords.join(" ");
        
        // Validate mnemonic (should be 12, 15, 18, 21, or 24 words)
        const wordCount = mnemonicWords.length;
        if (![12, 15, 18, 21, 24].includes(wordCount)) {
          console.error(`❌ Invalid mnemonic: Expected 12, 15, 18, 21, or 24 words, got ${wordCount}`);
          return;
        }
        
        wallet = ethers.Wallet.fromPhrase(mnemonicPhrase);
        console.log("✅ Wallet Restored from Mnemonic:");
      } else {
        // Generate new random wallet
        wallet = ethers.Wallet.createRandom();
        console.log("✅ New Wallet Generated:");
      }
      
      console.log(`Address:     ${wallet.address}`);
      console.log(`Mnemonic:    ${wallet.mnemonic?.phrase}`);
      console.log(`Private Key: ${wallet.privateKey}`);
      console.log(`\n💡 Run this to set your key in the current shell:`);
      console.log(`   export OPENINDEX_PRIVATE_KEY=${wallet.privateKey}`);
      console.log("\n⚠️  SAVE YOUR MNEMONIC! If you lose it, you lose your funds.");
    } catch (error: any) {
      console.error("❌ Error creating wallet:", error.message);
      console.log("\n💡 Usage:");
      console.log("  Create new wallet:    npx ts-node index.ts create");
      console.log("  Restore from mnemonic: npx ts-node index.ts create word1 word2 word3 ...");
    }
  });

// --- COMMAND: Check Balance ---
program
  .command("balance <address>")
  .description("Check the native token balance of an address")
  .action(async (address) => {
    try {
      const opts = program.opts();
      const chain = opts.chain as ChainKey;
      const chainProvider = getProvider(chain);
      
      const balance = await chainProvider.getBalance(address);
      const chainName = CHAIN_CONFIGS[chain].name;
      console.log(`[${chainName}] Balance: ${ethers.formatEther(balance)} ${chain.toUpperCase()}`);
    } catch (error: any) {
      console.error("❌ Error:", error.message);
    }
  });

// Minimal ERC-20 ABI for token operations
const ERC20_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
];

// --- COMMAND: Check Token Balance ---
program
  .command("token-balance <token> <address>")
  .description("Check the ERC-20 token balance of an address (use symbol or address)")
  .action(async (token, address) => {
    try {
      const opts = program.opts();
      const chain = opts.chain as ChainKey;
      const chainProvider = getProvider(chain);
      const chainName = CHAIN_CONFIGS[chain].name;
      
      // Resolve token symbol to address if needed
      const tokenAddress = resolveTokenAddress(token, chain);
      console.log(`🔍 Token: ${tokenAddress}`);
      
      const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, chainProvider) as any;
      
      // Get token info and balance
      const [balance, symbol, decimals, name] = await Promise.all([
        tokenContract.balanceOf(address),
        tokenContract.symbol(),
        tokenContract.decimals(),
        tokenContract.name(),
      ]);

      const formattedBalance = ethers.formatUnits(balance, decimals);
      console.log(`[${chainName}] Token: ${name} (${symbol})`);
      console.log(`Balance: ${formattedBalance} ${symbol}`);
    } catch (error: any) {
      console.error("❌ Error:", error.message);
    }
  });

// --- COMMAND: Send Native Token ---
program
  .command("send-eth <to> <amount>")
  .description("Send native token (ETH/BNB/etc.) to address or @username")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (to, amount, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const opts = program.opts();
      const chain = opts.chain as ChainKey;
      const chainProvider = getProvider(chain);
      const chainName = CHAIN_CONFIGS[chain].name;

      // Resolve username to address if needed
      const recipientAddress = await resolveUsernameToAddress(to);

      const wallet = new ethers.Wallet(privateKey, chainProvider);
      console.log(`🚀 [${chainName}] Sending ${amount} to ${recipientAddress}...`);
      
      const tx = await wallet.sendTransaction({
        to: recipientAddress,
        value: ethers.parseEther(amount),
      });

      console.log(`🔗 Transaction Sent! Hash: ${tx.hash}`);
      await tx.wait();
      console.log("✅ Transaction Confirmed!");
    } catch (error: any) {
      console.error("❌ Transfer Failed:", error.message);
    }
  });

// --- COMMAND: Send ERC-20 Token ---
program
  .command("send-token <token> <to> <amount>")
  .description("Send ERC-20 tokens to address or @username (use token symbol or address)")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (token, to, amount, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const opts = program.opts();
      const chain = opts.chain as ChainKey;
      const chainProvider = getProvider(chain);
      const chainName = CHAIN_CONFIGS[chain].name;

      // Resolve token symbol to address if needed
      const tokenAddress = resolveTokenAddress(token, chain);
      console.log(`🔍 Token: ${tokenAddress}`);

      // Resolve username to address if needed
      const recipientAddress = await resolveUsernameToAddress(to);

      const wallet = new ethers.Wallet(privateKey, chainProvider);
      const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, wallet) as any;

      // Get token info for display
      const [symbol, decimals] = await Promise.all([
        tokenContract.symbol(),
        tokenContract.decimals(),
      ]);

      console.log(`🪙 [${chainName}] Sending ${amount} ${symbol} to ${recipientAddress}...`);

      // Parse amount according to token decimals
      const amountInWei = ethers.parseUnits(amount, decimals);

      // Send the transaction
      const tx = await tokenContract.transfer(recipientAddress, amountInWei);

      console.log(`🔗 Transaction Sent! Hash: ${tx.hash}`);
      await tx.wait();
      console.log("✅ Token Transfer Confirmed!");
    } catch (error: any) {
      console.error("❌ Token Transfer Failed:", error.message);
    }
  });

// --- COMMAND: Sign a Message ---
program
  .command("sign <message>")
  .description("Sign a text message using your private key")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (message, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const wallet = new ethers.Wallet(privateKey);
      const signature = await wallet.signMessage(message);
      
      console.log("📝 Message:", message);
      console.log("✍️ Signature:", signature);
      console.log(`👤 Signed by: ${wallet.address}`);
    } catch (error: any) {
      console.error("❌ Error signing:", error.message);
    }
  });

// --- COMMAND: Verify a Signature ---
program
  .command("verify <message> <signature>")
  .description("Verify that a message was signed by a specific address")
  .action((message, signature) => {
    try {
      const recoveredAddress = ethers.verifyMessage(message, signature);
      console.log("✅ Verification Successful!");
      console.log(`🔍 Recovered Address: ${recoveredAddress}`);
    } catch (error: any) {
      console.error("❌ Invalid Signature or Message.");
    }
  });


// --- COMMAND: Get Address ---
program
  .command("get-address")
  .description("Derive the Ethereum address from your Private Key")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action((options) => {
    try {
      const privateKey = getPrivateKey(options);
      const wallet = new ethers.Wallet(privateKey);
      console.log("📍 Your Wallet Address:");
      console.log(wallet.address);
    } catch (error: any) {
      console.error("❌ Error deriving address:", error.message);
    }
  });

// --- COMMAND: Get Public Key ---
// Encryption requires a Public Key, which is different from an Address.
program
  .command("get-pubkey")
  .description("Derive the uncompressed Public Key from your Private Key")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action((options) => {
    const privateKey = getPrivateKey(options);
    const publicKey = EthCrypto.publicKeyByPrivateKey(privateKey);
    console.log("🔑 Your Public Key (Share this to receive secrets):");
    console.log(publicKey);
  });

// --- COMMAND: Encrypt for a Recipient ---
program
  .command("encrypt <recipientPubKey> <message>")
  .description("Encrypt a message so only the owner of the recipientPubKey can read it")
  .action(async (recipientPubKey, message) => {
    try {
      // Encrypting the message
      const encrypted = await EthCrypto.encryptWithPublicKey(
        recipientPubKey,
        message
      );
      
      // Convert to a string for easy transport over HTTP
      const encryptedString = EthCrypto.cipher.stringify(encrypted);
      console.log("🔒 Encrypted Message (Send this to the server):");
      console.log(encryptedString);
    } catch (error: any) {
      console.error("❌ Encryption failed:", error.message);
    }
  });

// --- COMMAND: Decrypt a Message ---
program
  .command("decrypt <encryptedString>")
  .description("Decrypt a message using your private key")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (encryptedString, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const payload = EthCrypto.cipher.parse(encryptedString);
      const message = await EthCrypto.decryptWithPrivateKey(
        privateKey,
        payload
      );
      console.log("🔓 Decrypted Message:");
      console.log(message);
    } catch (error: any) {
      console.error("❌ Decryption failed. Did you use the wrong key?");
    }
  });

// --- COMMAND: Get User Information ---
program
  .command("get-user <username>")
  .description("Retrieve public profile (address and public key) for a username")
  .action(async (username) => {
    try {
      const normalizedUsername = normalizeUsername(username);
      console.log(`🔍 Looking up user: @${normalizedUsername}...`);
      
      const response = await fetch(`${API_BASE_URL}/cli/user/${normalizedUsername}`);
      
      if (!response.ok) {
        if (response.status === 404) {
          throw new Error(`User "@${normalizedUsername}" not found.`);
        }
        throw new Error(`Server returned ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();
      
      console.log(`👤 User Profile: @${normalizedUsername}`);
      if(data.description) {
        console.log(`💬 Description: ${data.description}`);
      }
      if(data.avatarUrl) {
        console.log(`🖼️  Avatar:     ${data.avatarUrl}`);
      }
      console.log(`📍 Address:    ${data.address || 'N/A'}`);
      console.log(`🔑 Public Key: ${data.publicKey || 'N/A'}`);
    } catch (error: any) {
      console.error("❌ Error fetching user:", error.message);
    }
  });

// --- COMMAND: Set User Profile ---
program
  .command("set-user <username> <description>")
  .description("Update your profile description (requires signature for authorization)")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (username, description, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const normalizedUsername = normalizeUsername(username);
      const wallet = new ethers.Wallet(privateKey);

      // Create a message to sign for authorization
      const timestamp = Date.now();
      const message = `set-user:${normalizedUsername}:${description}:${timestamp}`;
      const signature = await wallet.signMessage(message);

      console.log(`📝 Updating profile for @${normalizedUsername}...`);

      const response = await fetch(`${API_BASE_URL}/cli/user/${normalizedUsername}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          description: description,
          timestamp: timestamp,
          signature: signature,
        }),
      });

      const result = await response.json();

      if (response.ok) {
        console.log("✅ Profile Updated!");
        console.log(`   Username:    @${normalizedUsername}`);
        console.log(`   Description: ${description}`);
      } else {
        console.error(`❌ Update Failed (${response.status}):`, result.error || result);
      }
    } catch (error: any) {
      console.error("❌ Error:", error.message);
    }
  });

// --- COMMAND: Set Avatar ---
program
  .command("set-avatar <username> <url>")
  .description("Set your profile picture to an https image URL (requires signature for authorization)")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (username, url, options) => {
    try {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`"${url}" is not a valid URL.`);
      }
      if (parsed.protocol !== "https:") throw new Error("The avatar URL must start with https://");

      const privateKey = getPrivateKey(options);
      const normalizedUsername = normalizeUsername(username);
      const wallet = new ethers.Wallet(privateKey);

      // Signed like set-user; the server checks it against the registered address
      const timestamp = Date.now();
      const message = `set-avatar:${normalizedUsername}:${url}:${timestamp}`;
      const signature = await wallet.signMessage(message);

      console.log(`🖼️  Updating avatar for @${normalizedUsername}...`);

      const response = await fetch(`${API_BASE_URL}/cli/update-avatar`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          username: normalizedUsername,
          avatarUrl: url,
          timestamp: timestamp,
          signature: signature,
        }),
      });

      const result = await response.json().catch(() => ({}));

      if (response.ok) {
        console.log("✅ Avatar Updated!");
        console.log(`   Username: @${normalizedUsername}`);
        console.log(`   Avatar:   ${url}`);
      } else {
        console.error(`❌ Update Failed (${response.status}):`, result.error || result);
      }
    } catch (error: any) {
      console.error("❌ Error:", error.message);
    }
  });

// --- COMMAND: Search Users ---
program
  .command("search <query>")
  .description("Search for users by username or description (hybrid BM25 + semantic search)")
  .option("-l, --limit <number>", "Maximum number of results", "10")
  .action(async (query, options) => {
    try {
      const limit = parseInt(options.limit, 10);
      console.log(`🔍 Searching for "${query}"...`);

      const response = await fetch(`${API_BASE_URL}/cli/search?q=${encodeURIComponent(query)}&limit=${limit}`);

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || `Server returned ${response.status}`);
      }

      const results = await response.json();

      if (results.length === 0) {
        console.log("😕 No users found matching your query.");
        return;
      }

      console.log(`\n✨ Found ${results.length} user(s):\n`);

      for (const user of results) {
        console.log(`👤 @${user.username}`);
        if (user.description) {
          console.log(`   ${user.description}`);
        }
        console.log(`   📍 Address: ${user.address}`);
        console.log(`   🔑 Public Key: ${user.publicKey}`);
        console.log(`   📊 Score: ${(user.score * 100).toFixed(1)}%`);
        console.log();
      }

      console.log(`💬 Start a chat: npx @openindex/openindexcli send-message <your_username> <username> "Hello!" -k <key>`);
    } catch (error: any) {
      console.error("❌ Error:", error.message);
    }
  });

// --- COMMAND: Chat Roulette ---
program
  .command("roulette")
  .description("Get a random username to chat with")
  .action(async () => {
    try {
      console.log("🎲 Spinning the wheel...");
      const response = await fetch(`${API_BASE_URL}/cli/roulette`);

      if (!response.ok) {
         throw new Error(`Server returned ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();

      if (data.username) {
        console.log(`✨ You matched with: @${data.username}`);
        console.log(`💬 Say hello: npx @openindex/openindexcli send-message <your_username> ${data.username} "Hello!" -k <key>`);
      } else {
        console.log("😕 No active users found to chat with right now.");
      }
    } catch (error: any) {
      console.error("❌ Error playing roulette:", error.message);
    }
  });

// --- COMMAND: Register User ---
program
  .command("register <username>")
  .description("Register your username, public key, and address with the server")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (username, options) => {
    try {
      const privateKey = getPrivateKey(options);
      // Normalize username (remove @ if present)
      const normalizedUsername = normalizeUsername(username);

      // Derive the public key and address from the private key
      const wallet = new ethers.Wallet(privateKey);
      const publicKey = EthCrypto.publicKeyByPrivateKey(privateKey);
      const address = wallet.address;

      console.log(`📡 Registering @${normalizedUsername} at ${API_BASE_URL}...`);
      console.log(`   Address: ${address}`);

      // POST to /cli/register
      const response = await fetch(`${API_BASE_URL}/cli/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          username: normalizedUsername,
          publicKey: publicKey,
          address: address,
        }),
      });

      const result = await response.json();

      if (response.ok) {
        const registered = typeof result.username === "string" ? result.username : normalizedUsername;
        console.log("✅ Registration Successful!");
        console.log(`   Username: @${registered}`);
        console.log(`   Address: ${address}`);
        console.log("\n💡 Now you can receive crypto and messages using @" + registered);
      } else {
        console.error(`❌ Registration Failed (${response.status}):`, result);
      }
    } catch (error: any) {
      console.error("❌ Network Error:", error.message);
    }
  });


// --- Messaging helpers ---

/** The registered user, or an error naming the username. */
async function requireUser(username: string) {
  const user = await lookupUser(username);
  if (!user) throw new Error(`User "@${username}" not found.`);
  return user;
}

/** Fails unless `privateKey` is the key registered for `username` (else recipients reject what it signs). */
async function assertOwnKey(privateKey: string, username: string) {
  const user = await requireUser(username);
  const address = new ethers.Wallet(privateKey).address.toLowerCase();
  if (user.address !== address) {
    throw new Error(`@${username} is registered to a different key than the one you are using.`);
  }
  return user;
}

/** Seal and post one payload to each recipient; returns the usernames it could not be delivered to. */
async function fanOut(privateKey: string, recipients: string[], payload: Record<string, unknown>) {
  const failed: string[] = [];
  for (const username of recipients) {
    try {
      await post(await seal(privateKey, await requireUser(username), payload));
    } catch (error: any) {
      failed.push(`@${username} (${error.message})`);
    }
  }
  return failed;
}

function fail(error: any) {
  console.error("❌ Error:", error.message);
  process.exitCode = 1;
}

// --- COMMAND: Send Signed & Encrypted Message ---
program
  .command("send-message <senderUsername> <toUsername> <message>")
  .description("Send a double-enveloped, blinded message")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (senderUsername, toUsername, message, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const from = normalizeUsername(senderUsername);
      const to = normalizeUsername(toUsername);
      await assertOwnKey(privateKey, from);
      const recipient = await requireUser(to);

      // Inner envelope: text + sender, encrypted to the recipient, ciphertext signed by the sender
      const envelope = await seal(privateKey, recipient, { text: message, senderId: from, createdAt: Date.now() });
      await post(envelope);

      console.log(`✅ Message sent to inbox ${envelope.recipientHash.slice(0, 8)}...`);
    } catch (error: any) {
      fail(error);
    }
  });

// --- COMMAND: Read Messages (DMs and groups) ---
program
  .command("get-messages <username>")
  .description("Fetch, verify and decrypt your inbox: direct messages and group messages (newest first)")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .option("-g, --group <group>", "Only show messages of this group (name or id)")
  .action(async (username, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const me = normalizeUsername(username);
      const meAddress = new ethers.Wallet(privateKey).address.toLowerCase();

      const inbox = await fetchInbox(me);
      const opened = [];
      let forged = 0;
      for (const msg of inbox) {
        const o = await openEnvelope(privateKey, msg);
        if (o.kind === "forged") forged++;
        if (o.kind === "ok") opened.push(o);
      }
      // Oldest first, so the state of each group is built up in arrival order
      opened.sort((a, b) => a.receivedAt - b.receivedAt);

      // Member lists first: a post can arrive before the invitation that makes sense of it
      const store = loadGroupStore();
      const events = new Map<string, GroupEvent>();
      for (const pass of ["state", "other"] as const) {
        for (const o of opened) {
          const op = parseGroupOp(o.payload);
          if (!op || (op.op === "state") !== (pass === "state")) continue;
          events.set(o.id, applyGroupOp(store, { me, meAddress, sender: o.senderId, receivedAt: o.receivedAt }, op));
        }
      }
      saveGroupStore(store);

      let only: GroupRecord[] | null = null;
      if (options.group) {
        only = findGroups(store, meAddress, options.group);
        if (!only.length) throw new Error(`No group "${options.group}" for this key.`);
      }

      const lines: string[] = [];
      for (const o of [...opened].reverse()) {
        const date = new Date(o.createdAt).toLocaleString();
        const event = events.get(o.id);
        if (!event) {
          // A direct message; payloads with a type of their own (v1 group notes, future kinds) are skipped
          if (only || o.payload.type !== undefined || typeof o.payload.text !== "string") continue;
          lines.push(`\n${o.id} [${date}] From ${o.senderId}:\n> ${o.payload.text}`);
          continue;
        }
        if (event.kind === "ignored") continue;
        if (only && !only.includes(event.group)) continue;
        const tag = `[${event.group.name}]`;
        if (event.kind === "message") {
          lines.push(`\n${o.id} [${date}] ${tag} From ${o.senderId}:\n> ${event.text}`);
        } else if (event.kind === "leave") {
          lines.push(`\n${o.id} [${date}] ${tag} 👋 @${event.member} left the group`);
        } else if (event.removedMe) {
          lines.push(`\n${o.id} [${date}] ${tag} 🚫 @${o.senderId} removed you from the group`);
        } else {
          const others = event.members.filter((m) => m !== me).map((m) => `@${m}`).join(", ");
          lines.push(`\n${o.id} [${date}] ${tag} 📥 @${o.senderId} added you to group "${event.group.name}" (id ${event.group.id.slice(0, 8)}; members: ${others})`);
        }
      }

      if (lines.length) console.log(lines.join("\n"));
      else console.log("📭 No messages.");
      if (forged) console.log(`\n⚠️  Ignored ${forged} message(s) whose signature does not match the claimed sender.`);
    } catch (error: any) {
      fail(error);
    }
  });

// --- COMMAND: Create Group ---
program
  .command("create-group <groupName> <members...>")
  .description("Create an encrypted group: list yourself first, then the other members")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (groupName, members, options) => {
    try {
      const privateKey = getPrivateKey(options);
      if (!validGroupName(groupName)) throw new Error(`Group names are 1-${MAX_GROUP_NAME} characters.`);
      const all = [...new Set((members as string[]).map(normalizeUsername))];
      const [me, ...others] = all;
      if (!me || others.length === 0) throw new Error("List yourself first, then at least one other member.");
      if (all.length > MAX_GROUP_MEMBERS) throw new Error(`A group has at most ${MAX_GROUP_MEMBERS} members.`);
      const bad = all.filter((m) => !validUsername(m));
      if (bad.length) throw new Error(`Invalid username(s): ${bad.join(", ")}`);

      const myUser = await lookupUser(me);
      const meAddress = new ethers.Wallet(privateKey).address.toLowerCase();
      if (!myUser || myUser.address !== meAddress) {
        throw new Error(`The first member must be you: @${me} ${myUser ? "is registered to a different key" : "is not registered"}.`);
      }
      const missing = [];
      for (const m of others) if (!(await lookupUser(m))) missing.push(`@${m}`);
      if (missing.length) throw new Error(`Not registered: ${missing.join(", ")}. Nothing was sent.`);

      const id = randomBytes(16).toString("hex");
      const state = { op: "state" as const, groupId: id, name: groupName, creator: me, members: all, version: 1 };
      console.log(`Creating group "${groupName}" with ${others.length} other member(s)...`);
      const failed = await fanOut(privateKey, others, groupPayload(me, state));
      if (failed.length === others.length) throw new Error(`Could not invite anyone: ${failed.join(", ")}`);

      const store = loadGroupStore();
      store.groups[groupKey(meAddress, id)] = {
        id, name: groupName, creator: me, members: all, version: 1, me, meAddress,
        status: "active", joinedAt: Date.now(), leftAt: null, departed: {},
      };
      saveGroupStore(store);

      console.log(`✅ Group "${groupName}" created (id ${id.slice(0, 8)}). Members: ${all.map((m) => `@${m}`).join(", ")}`);
      if (failed.length) {
        console.log(`⚠️  Could not invite: ${failed.join(", ")}`);
        process.exitCode = 1;
      }
    } catch (error: any) {
      fail(error);
    }
  });

// --- COMMAND: Send to Group ---
program
  .command("group-send <group> <message>")
  .description("Send an encrypted message to every member of a group (name or id)")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (groupQuery, message, options) => {
    try {
      const privateKey = getPrivateKey(options);
      if (!message || message.length > MAX_GROUP_TEXT) throw new Error(`Messages are 1-${MAX_GROUP_TEXT} characters.`);
      const meAddress = new ethers.Wallet(privateKey).address.toLowerCase();
      const group = resolveActiveGroup(loadGroupStore(), meAddress, groupQuery);
      await assertOwnKey(privateKey, group.me);

      const recipients = group.members.filter((m) => m !== group.me);
      if (!recipients.length) throw new Error(`Nobody else is left in "${group.name}".`);
      const failed = await fanOut(privateKey, recipients, groupPayload(group.me, { op: "message", groupId: group.id, text: message }));
      if (failed.length === recipients.length) throw new Error(`Could not deliver to anyone: ${failed.join(", ")}`);

      console.log(`✅ Sent to ${recipients.length - failed.length} member(s) of "${group.name}"`);
      if (failed.length) {
        console.log(`⚠️  Not delivered to: ${failed.join(", ")}`);
        process.exitCode = 1;
      }
    } catch (error: any) {
      fail(error);
    }
  });

// --- COMMAND: Leave Group ---
program
  .command("leave-group <group>")
  .description("Leave a group: members stop sending to you once they read their inbox")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action(async (groupQuery, options) => {
    try {
      const privateKey = getPrivateKey(options);
      const meAddress = new ethers.Wallet(privateKey).address.toLowerCase();
      const store = loadGroupStore();
      const group = resolveActiveGroup(store, meAddress, groupQuery);
      await assertOwnKey(privateKey, group.me);

      const recipients = group.members.filter((m) => m !== group.me);
      const failed = await fanOut(privateKey, recipients, groupPayload(group.me, { op: "leave", groupId: group.id }));

      group.status = "left";
      group.leftAt = Date.now();
      saveGroupStore(store);

      console.log(`👋 You have left "${group.name}".`);
      if (failed.length) {
        console.log(`⚠️  Could not notify: ${failed.join(", ")} — they may keep sending you messages, which you will ignore.`);
        process.exitCode = 1;
      }
    } catch (error: any) {
      fail(error);
    }
  });

// --- COMMAND: List Groups ---
program
  .command("groups")
  .description("List the groups on this machine (only those of your key with -k or OPENINDEX_PRIVATE_KEY)")
  .option("-k, --key <privateKey>", "Private key (or set OPENINDEX_PRIVATE_KEY)")
  .action((options) => {
    try {
      const key = options.key || process.env.OPENINDEX_PRIVATE_KEY;
      const meAddress = key ? new ethers.Wallet(key).address.toLowerCase() : null;
      const groups = Object.values(loadGroupStore().groups).filter((g) => !meAddress || g.meAddress === meAddress);
      if (!groups.length) {
        console.log("No groups yet. Create one with create-group, or run get-messages to receive invitations.");
        return;
      }
      for (const g of groups.sort((a, b) => a.name.localeCompare(b.name))) {
        const status = g.status === "active" ? "" : ` (${g.status})`;
        console.log(`${g.id.slice(0, 8)}  "${g.name}"${status} — by @${g.creator}, you are @${g.me}`);
        console.log(`          members: ${g.members.map((m) => `@${m}`).join(", ")}`);
      }
    } catch (error: any) {
      fail(error);
    }
  });

program.parse(process.argv);
