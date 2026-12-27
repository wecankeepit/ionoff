import { formatUsd } from './formatUsd';

test('puts the minus sign before the dollar sign', () => {
  expect(formatUsd(-0.23)).toBe('-$0.23');
  expect(formatUsd(-0.23, true)).toBe('-$0.23');
});

test('marks a gain only when asked, and never a zero', () => {
  expect(formatUsd(12.5)).toBe('$12.50');
  expect(formatUsd(12.5, true)).toBe('+$12.50');
  expect(formatUsd(-0.001, true)).toBe('$0.00');
});
