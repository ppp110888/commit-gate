import { Rng } from './rng.js';

let counter = 0;

/** 带前缀的短 id；合成数据用确定性 id，线上用随机 id。 */
export function newId(prefix: string): string {
  counter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36)}${rand}`;
}

export function seededId(rng: Rng, prefix: string): string {
  return `${prefix}_${rng.int(100000, 999999).toString(36)}${rng.int(1000, 9999).toString(36)}`;
}
