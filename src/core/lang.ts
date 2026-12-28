// Guesses the main language of a text, to suggest the document language (WCAG 3.1.1). Scripts
// decide most languages outright; Latin-script ones are told apart by their commonest short words.
// A guess is only a suggestion: the Fix tab shows it and the person confirms.

const SCRIPTS: Array<[RegExp, string]> = [
  [/[぀-ヿ]/g, 'ja'],
  [/[가-힯]/g, 'ko'],
  [/[一-鿿]/g, 'zh'],
  [/[ऀ-ॿ]/g, 'hi'],
  [/[஀-௿]/g, 'ta'],
  [/[ఀ-౿]/g, 'te'],
  [/[ಀ-೿]/g, 'kn'],
  [/[ഀ-ൿ]/g, 'ml'],
  [/[ঀ-৿]/g, 'bn'],
  [/[઀-૿]/g, 'gu'],
  [/[਀-੿]/g, 'pa'],
  [/[؀-ۿ]/g, 'ar'],
  [/[֐-׿]/g, 'he'],
  [/[฀-๿]/g, 'th'],
  [/[Ͱ-Ͽ]/g, 'el'],
  [/[Ѐ-ӿ]/g, 'ru'],
];

const WORDS: Record<string, string[]> = {
  en: ['the', 'and', 'of', 'to', 'in', 'is', 'that', 'for', 'with', 'this', 'are', 'on', 'be', 'by', 'as', 'it', 'was', 'or', 'from', 'which'],
  es: ['el', 'la', 'de', 'que', 'y', 'en', 'los', 'las', 'del', 'por', 'con', 'una', 'para', 'es', 'se', 'su', 'al', 'como', 'más', 'pero'],
  fr: ['le', 'la', 'les', 'de', 'des', 'et', 'est', 'en', 'du', 'que', 'une', 'pour', 'dans', 'qui', 'sur', 'pas', 'au', 'avec', 'ce', 'sont'],
  de: ['der', 'die', 'und', 'das', 'ist', 'in', 'den', 'von', 'zu', 'mit', 'sich', 'des', 'auf', 'für', 'nicht', 'eine', 'dem', 'ein', 'auch', 'werden'],
  it: ['il', 'di', 'che', 'e', 'la', 'per', 'un', 'in', 'del', 'non', 'una', 'della', 'sono', 'gli', 'con', 'le', 'si', 'da', 'alla', 'anche'],
  pt: ['de', 'que', 'o', 'a', 'e', 'do', 'da', 'em', 'um', 'para', 'é', 'com', 'não', 'uma', 'os', 'no', 'se', 'na', 'por', 'mais'],
  nl: ['de', 'het', 'en', 'van', 'een', 'in', 'is', 'dat', 'op', 'te', 'zijn', 'voor', 'met', 'die', 'niet', 'aan', 'er', 'ook', 'als', 'worden'],
  sv: ['och', 'att', 'det', 'som', 'en', 'är', 'av', 'för', 'på', 'med', 'till', 'den', 'har', 'inte', 'om', 'ett', 'var', 'jag', 'men', 'de'],
  da: ['og', 'at', 'det', 'er', 'en', 'til', 'på', 'af', 'for', 'med', 'den', 'som', 'ikke', 'de', 'har', 'et', 'vi', 'kan', 'om', 'var'],
  no: ['og', 'det', 'er', 'som', 'en', 'til', 'på', 'av', 'for', 'med', 'ikke', 'den', 'har', 'de', 'et', 'vi', 'kan', 'om', 'var', 'jeg'],
  pl: ['i', 'w', 'na', 'się', 'z', 'do', 'nie', 'że', 'jest', 'to', 'o', 'jak', 'po', 'od', 'dla', 'ale', 'przez', 'są', 'oraz', 'tak'],
  tr: ['ve', 'bir', 'bu', 'için', 'ile', 'da', 'de', 'olarak', 'olan', 'daha', 'çok', 'gibi', 'en', 'kadar', 'ama', 'veya', 'her', 'ne', 'mi', 'sonra'],
  id: [
    'yang',
    'dan',
    'di',
    'ini',
    'dengan',
    'untuk',
    'dari',
    'dalam',
    'tidak',
    'akan',
    'pada',
    'itu',
    'ke',
    'adalah',
    'juga',
    'atau',
    'oleh',
    'ada',
    'bisa',
    'kami',
  ],
  vi: ['và', 'của', 'là', 'có', 'không', 'được', 'các', 'cho', 'một', 'những', 'trong', 'với', 'này', 'người', 'đã', 'khi', 'để', 'từ', 'theo', 'cũng'],
  cs: ['a', 'se', 'na', 'je', 'v', 'že', 'to', 'do', 'pro', 'jako', 'jsou', 'by', 'ale', 'od', 'tak', 'jak', 'po', 'také', 'který', 'jsem'],
  ro: ['și', 'de', 'în', 'la', 'cu', 'pe', 'care', 'nu', 'este', 'un', 'o', 'din', 'mai', 'pentru', 'să', 'ce', 'sunt', 'fost', 'dar', 'au'],
  fi: ['ja', 'on', 'ei', 'että', 'se', 'oli', 'hän', 'kun', 'mutta', 'myös', 'tai', 'joka', 'ovat', 'niin', 'kuin', 'sen', 'jos', 'nyt', 'vain', 'kanssa'],
};

/** The language of a text as a BCP 47 code, or undefined when there is too little to tell. */
export function detectLanguage(text: string): string | undefined {
  const sample = text.slice(0, 60_000);
  const letters = (sample.match(/\p{L}/gu) ?? []).length;
  if (letters < 12) return undefined;
  // A non-Latin script that makes up a good part of the letters decides it, but only when it says at
  // least as much as the Latin text. A mostly Latin document with a minority in another script (a
  // bilingual form, a long quotation, an appendix) is told apart by its words below.
  const latin = (sample.match(/\p{Script=Latin}/gu) ?? []).length;
  const kanji = (sample.match(/\p{Script=Han}/gu) ?? []).length;
  let best: [string, number] | undefined;
  for (const [re, code] of SCRIPTS) {
    let n = (sample.match(re) ?? []).length;
    // Japanese is written in kana and kanji together.
    if (code === 'ja' && n) n += kanji;
    if (n > letters * 0.25 && (!best || n > best[1])) best = [code, n];
  }
  // A Chinese, Japanese or Korean character says at least as much as two Latin letters, so a manual
  // full of product names keeps its own language.
  if (best && best[1] * (/^(ja|zh|ko)$/.test(best[0]) ? 2 : 1) >= latin) {
    // Kanji with kana is Japanese; Cyrillic with Ukrainian letters is Ukrainian.
    if (best[0] === 'zh' && /[぀-ヿ]/.test(sample)) return 'ja';
    if (best[0] === 'ru' && (sample.match(/[їєіґ]/gi) ?? []).length > 5) return 'uk';
    return best[0];
  }
  if (letters < 40) return undefined;
  const words = sample.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < 20) return undefined;
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  const scored = Object.entries(WORDS)
    .map(([code, list]) => [code, list.reduce((s, w) => s + (counts.get(w) ?? 0), 0) / words.length] as const)
    .sort((a, b) => b[1] - a[1]);
  const [top, second] = scored;
  // Enough common words, and clearly more than the next language.
  if (top[1] < 0.08 || top[1] < second[1] * 1.25) return undefined;
  return top[0];
}

/** All the text ClearTag read from a document, joined (for language detection). */
export function allText(index: { pages: Array<{ runs: Array<{ str: string }> }> } | undefined): string {
  if (!index) return '';
  let s = '';
  for (const p of index.pages) {
    for (const r of p.runs) s += `${r.str} `;
    if (s.length > 60_000) break;
  }
  return s;
}
