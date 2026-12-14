#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = resolve(root, '.env');
const outPath = resolve(root, 'extension/config.json');

if (!existsSync(envPath)) {
  console.error('Missing .env file. Copy .env.example to .env and fill in your values.');
  process.exit(1);
}

const env = {};
for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  const key = line.slice(0, eq).trim();
  let val = line.slice(eq + 1).trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1);
  }
  env[key] = val;
}

const config = {
  geminiApiKey: env.GEMINI_API_KEY || '',
  geminiModel: env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  localEndpoint: env.LOCAL_ENDPOINT || 'http://localhost:11434/api/chat',
  localModel: env.LOCAL_MODEL || 'qwen3.5:4b',
  localApiKey: env.LOCAL_API_KEY || ''
};

writeFileSync(outPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
console.log(`Wrote ${outPath}`);
