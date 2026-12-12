import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 读取本地 .env：只补齐尚未设置的环境变量，线上以平台注入的为准。 */
export function loadEnvFile(path = '.env'): void {
  const file = resolve(path);
  if (!existsSync(file)) return;

  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 0) continue;
    const name = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^["']|["']$/g, '');
    if (name && process.env[name] === undefined) process.env[name] = value;
  }
}
