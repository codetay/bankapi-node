import { MalformedResponseError } from '../errors.js';

/**
 * Lenient coercion helpers. Every mapper reads only the fields it knows and
 * ignores the rest, so a server that adds a field never breaks a consumer.
 * Money is the exception: `minorUnits` and `currencyCode` throw, never default.
 */

export function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

export function num(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return 0;
}

export function bool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

export function optStr(value: unknown): string | null {
  return value === undefined || value === null ? null : str(value);
}

export function optNum(value: unknown): number | null {
  return value === undefined || value === null ? null : num(value);
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function recordList(value: unknown): Record<string, unknown>[] {
  return list(value).map(record);
}

export function strList(value: unknown): string[] {
  return list(value).map(str);
}

export function numRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(record(value))) out[key] = num(raw);
  return out;
}

const CURRENCY = /^[A-Z]{3}$/;

export function isCurrencyCode(value: unknown): value is string {
  return typeof value === 'string' && CURRENCY.test(value);
}

/**
 * Makes a read of a money field removed in 3.0.0-rc.2 throw. It would read `undefined`
 * otherwise, and `undefined < total` is false: an underpaid order would pass for paid.
 * The getters are not enumerable, so spread, JSON, logs and deep-equal never meet them.
 */
export function withRemovedMoney<T extends object>(target: T, removed: Record<string, string>): T {
  for (const [old, now] of Object.entries(removed)) {
    Object.defineProperty(target, old, {
      enumerable: false,
      get() {
        throw new Error(
          `\`${old}\` was removed in @codetay/bankapi-node 3.0.0: read \`${now}\` and \`currency\`, and compare both`,
        );
      },
    });
  }
  return target;
}

/** An amount in minor units of the currency beside it, and one JSON.parse has not rounded. */
export function minorUnits(raw: Record<string, unknown>, key: string): number {
  const value = raw[key];
  if (!Number.isSafeInteger(value)) {
    throw new MalformedResponseError(200, `response has no safe integer \`${key}\``);
  }
  return value as number;
}

export function currencyCode(raw: Record<string, unknown>): string {
  if (!isCurrencyCode(raw.currency)) {
    throw new MalformedResponseError(200, 'response has no ISO 4217 `currency`');
  }
  return raw.currency;
}
