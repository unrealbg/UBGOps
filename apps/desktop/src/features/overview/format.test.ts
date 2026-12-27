import { describe, expect, it } from 'vitest';
import { bytes, bytesPerSecond, percentage, uptime } from './format';

describe('discovery formatting', () => {
  it('keeps missing measurements distinct from real zeroes', () => {
    expect(bytes(null)).toBe('Unavailable');
    expect(bytes(undefined)).toBe('Unavailable');
    expect(bytes(0)).toBe('0 B');
    expect(bytes(0.5)).toBe('<1 B');
    expect(bytes(1)).toBe('1 B');
    expect(bytes(1023)).toBe('1,023 B');
    expect(bytes(1024)).toBe('1 KiB');
    expect(bytes(1024 ** 3)).toBe('1 GiB');
    expect(bytes(Math.round(1.5 * 1024 ** 3))).toBe('1.5 GiB');
    expect(bytes(Math.round(67.1 * 1024))).toBe('67.1 KiB');
    expect(uptime(null)).toBe('Unavailable');
    expect(uptime(0)).toBe('0m');
    expect(percentage(null, 100)).toBeNull();
    expect(percentage(0, 100)).toBe(0);
  });
  it('formats sub-1 B/s and boundary transfer rates without undefined units', () => {
    expect(bytesPerSecond(0)).toBe('0 B/s');
    expect(bytesPerSecond(0.5)).toBe('<1 B/s');
    expect(bytesPerSecond(1)).toBe('1 B/s');
    expect(bytesPerSecond(1023)).toBe('1,023 B/s');
    expect(bytesPerSecond(1024)).toBe('1 KiB/s');
    expect(bytesPerSecond(null)).toBe('Unavailable');
    expect(bytesPerSecond(undefined)).toBe('Unavailable');
    expect(bytesPerSecond(NaN)).toBe('Unavailable');
    expect(bytesPerSecond(-1)).toBe('Unavailable');
  });
  it('handles invalid totals and bounds meter values', () => {
    expect(percentage(20, 0)).toBeNull();
    expect(percentage(200, 100)).toBe(100);
    expect(percentage(-2, 100)).toBeNull();
    expect(bytes(NaN)).toBe('Unavailable');
    expect(bytes(-1)).toBe('Unavailable');
    expect(uptime(90000)).toBe('1d 1h');
  });
});
