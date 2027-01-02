import { describe, expect, it } from 'vitest';
import { isValidColorFormat, normalizeColorToRgb } from '../utils';

describe('isValidColorFormat', () => {
  it('accepts rgb() with whitespace inside the parentheses and around commas', () => {
    expect(isValidColorFormat('rgb( 255, 0, 0 )')).toBe(true);
    expect(isValidColorFormat('rgb(255 , 0 , 0)')).toBe(true);
  });

  it('accepts hsl() with whitespace inside the parentheses and around commas', () => {
    expect(isValidColorFormat('hsl( 120, 50%, 50% )')).toBe(true);
    expect(isValidColorFormat('hsl(120 , 50% , 50%)')).toBe(true);
  });

  it('still rejects out-of-range components', () => {
    expect(isValidColorFormat('rgb( 256, 0, 0 )')).toBe(false);
    expect(isValidColorFormat('hsl( 361, 50%, 50% )')).toBe(false);
    expect(isValidColorFormat('rgb(1, 2)')).toBe(false);
  });
});

describe('normalizeColorToRgb', () => {
  it('strips stray whitespace from rgb() but keeps the usual "rgb(r, g, b)" form', () => {
    expect(normalizeColorToRgb('rgb( 255 , 0 , 0 )')).toBe('rgb(255,0,0)');
    expect(normalizeColorToRgb('rgb(255, 0, 0)')).toBe('rgb(255, 0, 0)');
  });

  it('converts hsl() with extra whitespace the same as without', () => {
    expect(normalizeColorToRgb('hsl( 120 , 100% , 50% )')).toBe(
      normalizeColorToRgb('hsl(120,100%,50%)')
    );
    expect(normalizeColorToRgb('hsl(120,100%,50%)')).toBe('rgb(0,255,0)');
  });
});
