import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

export interface AccountProfile {
  username: string;
  auth: 'offline' | 'microsoft';
  host: string;
  port: number;
  version?: string;
  commandPrefix?: string;
  autoConnect?: boolean;
  nickname?: string;
}

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_DIR = join(PROJECT_ROOT, 'config');
const ACCOUNTS_FILE = join(CONFIG_DIR, 'accounts.json');

function ensureDir() {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
}

function load(): Record<string, AccountProfile> {
  try {
    return JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function save(accounts: Record<string, AccountProfile>) {
  ensureDir();
  writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
}

export const accountManager = {
  get(name: string): AccountProfile | null {
    return load()[name] ?? null;
  },

  list(): Array<{ name: string } & AccountProfile> {
    const accounts = load();
    return Object.entries(accounts).map(([name, profile]) => ({ name, ...profile }));
  },

  save(name: string, profile: AccountProfile) {
    const accounts = load();
    accounts[name] = profile;
    save(accounts);
  },

  remove(name: string): boolean {
    const accounts = load();
    if (!accounts[name]) return false;
    delete accounts[name];
    save(accounts);
    return true;
  },

  authCacheDir(): string {
    const cacheDir = join(CONFIG_DIR, 'auth-cache');
    if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });
    return cacheDir;
  },
};
