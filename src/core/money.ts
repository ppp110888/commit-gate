export type Currency = 'CNY' | 'USD';

/** 金额一律用整数「分」存储，避免浮点误差进入承诺金额。 */
export type Money = number;

export function yuan(value: number): Money {
  return Math.round(value * 100);
}

export function formatMoney(amount: Money, currency: Currency): string {
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const major = Math.floor(abs / 100);
  const minor = abs % 100;
  const symbol = currency === 'CNY' ? '¥' : '$';
  return minor === 0
    ? `${sign}${symbol}${major}`
    : `${sign}${symbol}${major}.${String(minor).padStart(2, '0')}`;
}

export function sumMoney(values: readonly Money[]): Money {
  return values.reduce((total, value) => total + value, 0);
}

export function hoursBetween(fromIso: string, toIso: string): number {
  const ms = new Date(toIso).getTime() - new Date(fromIso).getTime();
  return ms / 3_600_000;
}

export function addHours(iso: string, hours: number): string {
  return new Date(new Date(iso).getTime() + hours * 3_600_000).toISOString();
}
