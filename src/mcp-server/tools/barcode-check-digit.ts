/**
 * @fileoverview GS1 check digit guidance on confirmed misses.
 * @module mcp-server/tools/barcode-check-digit
 */

/**
 * Check the caller's digits before padding or alias normalization. An eight-digit code could
 * be UPC-E, which needs expansion before the GS1 check. A mismatch never precludes a lookup.
 */
export function hasCheckDigitMismatch(barcode: string): boolean {
  if (barcode.length < 12 || barcode.length > 14) return false;
  let sum = 0;
  for (let i = 0; i < barcode.length; i++) {
    const digit = barcode.charCodeAt(barcode.length - 1 - i) - 48;
    sum += digit * (i % 2 === 0 ? 1 : 3);
  }
  return sum % 10 !== 0;
}
