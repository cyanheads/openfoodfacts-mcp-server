/**
 * @fileoverview Name filters adapted from Apache Lucene 9.12.2 (Apache-2.0),
 * analysis/common/{ar,fa,hi,bn,bg,lv,el}. Each language has its own normalization
 * and suffix rules. Shared characters do not imply a shared stemmer.
 * @module services/mirror/script-stemmers
 */

function arabicLetters(word: string): string {
  return word.replace(/[آأإ]/gu, 'ا').replace(/ى/gu, 'ي').replace(/ة/gu, 'ه').replace(/[ـً-ْ]/gu, '');
}

/** ArabicNormalizationFilter followed by ArabicStemmer. */
export function arabic(word: string): string {
  let s = arabicLetters(word);
  if (s.length >= 4) s = s.replace(/^(?:[وبكف]?ال(?=..)|لل|و)/u, '');
  for (const suffix of ['ها', 'ان', 'ات', 'ون', 'ين', 'يه', 'ية', 'ه', 'ة', 'ي']) {
    if (s.length >= suffix.length + 2 && s.endsWith(suffix)) s = s.slice(0, -suffix.length);
  }
  return s;
}

/** Persian uses Arabic and Persian normalization in sequence without Arabic stemming. */
export function persian(word: string): string {
  return arabicLetters(word)
    .replace(/[یے]/gu, 'ي')
    .replace(/ک/gu, 'ك')
    .replace(/[ۀہ]/gu, 'ه')
    .replace(/ٔ/gu, '');
}

/** GreekLowerCaseFilter beyond lowercasing: accents off, the final sigma folded. */
export function greekLetters(word: string): string {
  return word.replace(/ς/gu, 'σ').replace(/[άέήίόύώϊϋΐΰ]/gu, (ch) => ch.normalize('NFD').charAt(0));
}

/** Stemmers try the longest suffixes first, leaving at least two characters. */
const HINDI =
  'ाएंगी ाएंगे ाऊंगी ाऊंगा ाइयाँ ाइयों ाइयां ाएगी ाएगा ाओगी ाओगे एंगी ेंगी एंगे ेंगे ूंगी ूंगा ातीं नाओं नाएं ताओं ताएं ियाँ ियों ियां ाकर ाइए ाईं ाया ेगी ेगा ोगी ोगे ाने ाना ाते ाती ाता तीं ाओं ाएं ुओं ुएं ुआं कर ाओ िए ाई ाए ने नी ना ते ीं ती ता ाँ ां ों ें ो े ू ु ी ि ा'.split(
    ' ',
  );
const BENGALI =
  'িয়াছিলাম িতেছিলাম িতেছিলেন ইতেছিলেন িয়াছিলেন ইয়াছিলেন িতেছিলি িতেছিলে িয়াছিলা িয়াছিলে িতেছিলা িয়াছিলি য়েদেরকে িতেছিস িতেছেন িয়াছিস িয়াছেন েছিলাম েছিলেন েদেরকে িতেছি িতেছা িতেছে ছিলাম ছিলেন িয়াছি িয়াছা িয়াছে েছিলে েছিলা য়েদের দেরকে িলাম িলেন িতাম িতেন িবেন ছিলি ছিলে ছিলা তেছে িতেছ খানা খানি গুলো গুলি য়েরা েদের লাম িলি ইলি িলে ইলে লেন িলা ইলা তাম িতি ইতি িতে ইতে তেন িতা িবা ইবা িবি ইবি বেন িবে ইবে ছেন য়োন য়ের েরা দের িস েন লি লে লা তি তে তা বি বে বা ছি ছা ছে ুন ুক টা টি নি ের রা কে ি ী া ো ে ব ত'.split(
    ' ',
  );

function stripSuffix(word: string, endings: string[]): string {
  for (const suffix of endings) {
    if (word.length >= suffix.length + 2 && word.endsWith(suffix))
      return word.slice(0, -suffix.length);
  }
  return word;
}

/** HindiNormalizer, which maps long to short vowels. */
export function hindiLetters(word: string): string {
  return word
    .normalize('NFD')
    .replace(/न्|ँ/gu, 'ं')
    .replace(/[़्]/gu, '')
    .replace(/[ॅॆै]/gu, 'े')
    .replace(/[ॉॊौ]/gu, 'ो')
    .replace(/[ऍऎऐ]/gu, 'ए')
    .replace(/[ऑऒऔ]/gu, 'ओ')
    .replace(/[ॲआ]/gu, 'अ')
    .replace(/ई/gu, 'इ')
    .replace(/ऊ/gu, 'उ')
    .replace(/ॠ/gu, 'ऋ')
    .replace(/ॡ/gu, 'ऌ')
    .replace(/ी/gu, 'ि')
    .replace(/ू/gu, 'ु')
    .replace(/ॄ/gu, 'ृ')
    .replace(/ॣ/gu, 'ॢ');
}

/** HindiNormalizer before inflectional suffix removal. */
export function hindi(word: string): string {
  return stripSuffix(hindiLetters(word), HINDI);
}

/** BengaliNormalizer folds spelling variants including the conjunct consonants. */
export function bengaliLetters(word: string): string {
  const s = word
    .replace(/ঁ/gu, '')
    .replace(/ী/gu, 'ি')
    .replace(/ূ/gu, 'ু')
    .replace(/^ক্ি/u, 'খ')
    .replace(/ক্ি/gu, 'কখ')
    .replace(/ঙ/gu, 'ং')
    .replace(/^(.)্যা?/u, '$1ে')
    .replace(/্য/gu, '')
    .replace(/^(.)্ব/u, '$1')
    .replace(/(?<=্.)্ব/gu, '')
    .replace(/(.)্ব/gu, '$1$1')
    .replace(/ঃ(?=.)/gu, (_, i: number, text: string) => text.charAt(i + 1))
    .replace(/[শষ]/gu, 'স')
    .replace(/ণ/gu, 'ন')
    .replace(/[ড়ঢ়]/gu, 'র')
    .replace(/ৎ/gu, 'ত');
  return s.replace(/ঃ$/u, s.length <= 3 ? 'হ' : '');
}

/** BengaliNormalizer before inflectional suffix removal. */
export function bengali(word: string): string {
  return stripSuffix(bengaliLetters(word), BENGALI);
}

function bulgarianPlural(s: string): string {
  if (s.length > 6) {
    if (s.endsWith('овци') || s.endsWith('ове')) return s.slice(0, -3);
    if (s.endsWith('еве')) return `${s.slice(0, -3)}й`;
  }
  if (s.length > 5) {
    if (s.endsWith('ища')) return s.slice(0, -3);
    if (s.endsWith('та')) return s.slice(0, -2);
    if (s.endsWith('ци')) return `${s.slice(0, -2)}к`;
    if (s.endsWith('зи')) return `${s.slice(0, -2)}г`;
    if (/е.и$/u.test(s)) return s.replace(/е(.)и$/u, 'я$1');
  }
  return s.length > 4 ? s.replace(/си$/u, 'х').replace(/и$/u, '') : s;
}

/** Bulgarian handles the definite article before plural and gender endings. */
export function bulgarian(word: string): string {
  if (word.length < 4) return word;
  if (word.length > 5 && word.endsWith('ища')) return word.slice(0, -3);
  let s = word;
  if (s.length > 6 && s.endsWith('ият')) s = s.slice(0, -3);
  else if (s.length > 5) s = s.replace(/(?:ът|то|те|та|ия|ят)$/u, '');
  else if (s.length > 4) s = s.replace(/ят$/u, '');
  s = bulgarianPlural(s);
  if (s.length > 3) s = s.replace(/я$/u, '').replace(/[аое]$/u, '');
  if (s.length > 4) s = s.replace(/ен$/u, 'н');
  return s.length > 5 ? s.replace(/ъ(.)$/u, '$1') : s;
}

const LATVIAN = [
  ['ajiem', 3, false],
  ['ajai', 3, false],
  ['ajam', 2, false],
  ['ajām', 2, false],
  ['ajos', 2, false],
  ['ajās', 2, false],
  ['iem', 2, true],
  ['ajā', 2, false],
  ['ais', 2, false],
  ['ai', 2, false],
  ['ei', 2, false],
  ['ām', 1, false],
  ['am', 1, false],
  ['ēm', 1, false],
  ['īm', 1, false],
  ['im', 1, false],
  ['um', 1, false],
  ['us', 1, true],
  ['as', 1, false],
  ['ās', 1, false],
  ['es', 1, false],
  ['os', 1, true],
  ['ij', 1, false],
  ['īs', 1, false],
  ['ēs', 1, false],
  ['is', 1, false],
  ['ie', 1, false],
  ['u', 1, true],
  ['a', 1, true],
  ['i', 1, true],
  ['e', 1, false],
  ['ā', 1, false],
  ['ē', 1, false],
  ['ī', 1, false],
  ['ū', 1, false],
  ['o', 1, false],
  ['s', 0, false],
  ['š', 0, false],
] as const;

/** Latvian strips an inflection only when the stem still contains a vowel. */
export function latvian(word: string): string {
  const vowels = word.match(/[aeiouāīēū]/gu)?.length ?? 0;
  for (const [suffix, count, palatal] of LATVIAN) {
    if (vowels <= count || word.length < suffix.length + 3 || !word.endsWith(suffix)) continue;
    const s = word.slice(0, -suffix.length);
    if (!palatal) return s;
    if (suffix.startsWith('u') && /(?:kš|ņņ)$/u.test(s))
      return s.replace(/kš$/u, 'kst').replace(/ņņ$/u, 'nn');
    return s
      .replace(/([pbmv])j$/u, '$1')
      .replace(/š(?=[ņļ]$)/u, 's')
      .replace(/ž(?=[ņļ]$)/u, 'z')
      .replace(/ļ(?=[ņļ]$)/u, 'l')
      .replace(/č$/u, 'c')
      .replace(/ļ$/u, 'l')
      .replace(/ņ$/u, 'n');
  }
  return word;
}
