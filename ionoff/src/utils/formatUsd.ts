/** Dollars and cents with the minus sign before the dollar sign: -$0.23. `signed` also marks gains: +$0.23. */
export const formatUsd = (amount: number, signed = false): string => {
  const digits = Math.abs(amount).toFixed(2);
  const sign = digits === '0.00' ? '' : amount < 0 ? '-' : signed ? '+' : '';
  return `${sign}$${digits}`;
};
