// All money maths is done in integer paise, so 0.1 + 0.2 problems can't happen.

export function toPaise(value: string | number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error('Invalid amount');
  return Math.round(n * 100);
}

export function fromPaise(paise: number): string {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** qty (up to 3 decimals) × rate (2 decimals) → amount in paise, rounded half-up. */
export function lineAmountPaise(qty: number, rate: number): number {
  const qtyMilli = Math.round(qty * 1000);
  const ratePaise = Math.round(rate * 100);
  return Math.round((qtyMilli * ratePaise) / 1000);
}
