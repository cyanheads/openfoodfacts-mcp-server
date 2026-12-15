/**
 * @fileoverview Barcode inputs checked against Product Opener's `is_valid_code`
 * (`lib/ProductOpener/Products.pm`): strip leading zeros, then require 4–40 digits. Each accepted
 * code below was answered `status: 1` by `/api/v2/product/<code>.json` (2026-09-22), and each
 * rejected digit-only code was answered `status: 0`, "no code or invalid code". Shared by the
 * schema tests of every tool that takes a barcode, so the tools cannot drift apart.
 * @module tests/fixtures/barcode-cases
 */

/** Codes Open Food Facts serves, which a barcode input must accept. */
export const ACCEPTED_BARCODES = [
  '3017620422003', // EAN-13
  '6035215', // 7 digits, stored upstream as 06035215
  '1212', // 4 digits, stored upstream as 00001212
  '356470016977305', // 15 digits
  '5458913599654733609159', // 22 digits
  '00001212', // leading zeros, 4 significant digits
  '1'.repeat(40), // the 40-significant-digit ceiling
  `000${'1'.repeat(40)}`, // leading zeros do not count toward it
] as const;

/**
 * Barcodes typed or pasted with whitespace or invisible characters, each with the digits it is read
 * as: `[what it carries, input, digits]`.
 */
export const SPACED_BARCODES = [
  ['the groups printed under an EAN-13', '3 017620 422003', '3017620422003'],
  ['the groups printed under a UPC-A', '0 30000 01040 2', '030000010402'],
  ['the groups printed under an EAN-8', '2072 4696', '20724696'],
  ['the groups printed under an ITF-14, 14 digits', '1 54 00141 28876 3', '15400141288763'],
  ['14 digits, a leading zero among them', '0 3017620 422003', '03017620422003'],
  ['spaces around it', '  3017620422003  ', '3017620422003'],
  ['a trailing tab', '3017620422003\t', '3017620422003'],
  ['a trailing line break', '3017620422003\r\n', '3017620422003'],
  ['a line break between digits', '3017620\n422003', '3017620422003'],
  ['no-break spaces', '3\u00a0017620\u00a0422003\u00a0', '3017620422003'],
  ['narrow no-break spaces', '3\u202f017620\u202f422003', '3017620422003'],
  ['thin spaces', '3\u2009017620\u2009422003', '3017620422003'],
  ['a byte order mark', '\ufeff3017620422003', '3017620422003'],
  ['a zero-width space', '3017620\u200b422003', '3017620422003'],
  ['a word joiner', '3017620\u2060422003', '3017620422003'],
  ['a soft hyphen', '3017620\u00ad422003', '3017620422003'],
  ['a direction mark', '\u200e3017620422003', '3017620422003'],
  ['direction isolates', '\u20683017620422003\u2069', '3017620422003'],
  ['an invisible character past U+FFFF', '3017620422003\u{e0020}', '3017620422003'],
  ['spaces around 22 digits', ' 5458913599654733609159 ', '5458913599654733609159'],
  ['a direction mark before 40 digits', `\u200e${'1'.repeat(40)}`, '1'.repeat(40)],
] as const;

/** Inputs a barcode input must reject before any request is sent. */
export const REJECTED_BARCODES = [
  '0123', // 3 significant digits
  '0000000000123', // 13 digits, 3 significant
  '00097', // 2 significant digits
  '0000', // no significant digit
  '123', // too short
  '1'.repeat(41), // 41 significant digits
  '3017620422003a', // upstream strips the letter and answers Nutella
  '3017-620422003',
  '3 017620-422003', // spacing comes out, a hyphen does not
  '3 017620 422003 a',
  '3017620422003 7622210449283', // two EAN-13s, never joined into one code
  '3017620422003\n7622210449283',
  '3017620422003\u200b7622210449283',
  '20724696 40345123', // two EAN-8s, 16 digits
  '00001212 00003456', // the same, though 12 digits follow the leading zeros
  '00 3017620422003', // 15 digits, the zeros counted
  '3564700 16977305', // one 15-digit code, which reads the same as two codes
  '1 2 3', // 3 digits once joined
  '',
  ' \t\n',
  '\u200b',
] as const;
