/** @fileoverview Runtime API of snowball-stemmers-js used by the mirror's name analyzers. */
declare module 'snowball-stemmers-js' {
  /** Each instance owns its algorithm's mutable buffer. */
  export function newStemmer(algorithm: string): { stemWord(word: string): string };
}
