import { createHash } from 'crypto';

// Helper to hash the username for the server to use as an "Inbox ID"
export const hashUsername = (name: string) =>
  createHash('sha256').update(name.toLowerCase()).digest('hex');
