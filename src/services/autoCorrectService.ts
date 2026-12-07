import nspell, { type NSpellInstance } from 'nspell';

/**
 * Browser-grade English spellcheck engine powered by Hunspell (nspell + dictionary-en).
 * Runs 100% locally in the browser with lazy singleton initialization and offline PWA caching.
 */

let spellInstance: NSpellInstance | null = null;
let initPromise: Promise<NSpellInstance | null> | null = null;

// Session-scoped set of words dismissed by clicking × on a suggestion badge
const dismissedWords = new Set<string>();

// High-confidence fast-path for ultra-common keyboard transpositions where
// raw dictionary edit distance has multiple equally close neighbors (e.g. teh -> ten vs the)
const COMMON_TYPOS: Record<string, string> = {
  teh: 'the',
  adn: 'and',
  nad: 'and',
  waht: 'what',
  taht: 'that',
  thier: 'their',
  wiht: 'with',
  cna: 'can',
  fro: 'for',
  thsi: 'this',
  htis: 'this',
  jsut: 'just',
  becuase: 'because',
  becasue: 'because',
  becouse: 'because',
  definately: 'definitely',
  definitly: 'definitely',
  seperate: 'separate',
  neccessary: 'necessary',
  necesary: 'necessary',
  untill: 'until',
  recive: 'receive',
  recieve: 'receive',
  acheive: 'achieve',
  alot: 'a lot',
  srted: 'sorted',
  wrold: 'world',
  beleive: 'believe',
  belive: 'believe',
  occured: 'occurred',
  tommorow: 'tomorrow',
  tomorow: 'tomorrow',
  goverment: 'government',
  enviroment: 'environment',
  basicly: 'basically',
  completly: 'completely',
  truely: 'truly',
  wierd: 'weird',
  writting: 'writing',
  begining: 'beginning',
  remeber: 'remember',
  freind: 'friend',
  peice: 'piece',
  wich: 'which',
  wether: 'whether',
};

/**
 * Lazily loads the English Hunspell .aff and .dic assets once per session.
 * Safe to call multiple times concurrently; returns the cached singleton.
 */
export async function initSpellChecker(): Promise<NSpellInstance | null> {
  if (spellInstance) return spellInstance;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const base = import.meta.env?.BASE_URL || '/';
      const normalizedBase = base.endsWith('/') ? base : `${base}/`;

      const [affRes, dicRes] = await Promise.all([
        fetch(`${normalizedBase}dictionaries/en.aff`),
        fetch(`${normalizedBase}dictionaries/en.dic`),
      ]);

      if (!affRes.ok || !dicRes.ok) {
        throw new Error(`Failed to fetch dictionary assets (${affRes.status}/${dicRes.status})`);
      }

      const [affText, dicText] = await Promise.all([affRes.text(), dicRes.text()]);
      spellInstance = nspell(affText, dicText);
      return spellInstance;
    } catch (err) {
      console.warn('Spellcheck dictionary failed to load:', err);
      initPromise = null;
      return null;
    }
  })();

  return initPromise;
}

export function isSpellCheckerReady(): boolean {
  return spellInstance !== null;
}

/**
 * Remembers a word dismissed via the × button so it will not show badges again this session.
 */
export function dismissWordForSession(word: string): void {
  const cleaned = word.trim().toLowerCase();
  if (cleaned) {
    dismissedWords.add(cleaned);
  }
}

export function isWordDismissed(word: string): boolean {
  return dismissedWords.has(word.trim().toLowerCase());
}

/**
 * Checks if 'sub' is an ordered subsequence of 'str' (e.g., 'srted' in 'sorted').
 */
function isSubsequence(sub: string, str: string): boolean {
  let i = 0;
  let j = 0;
  while (i < sub.length && j < str.length) {
    if (sub[i] === str[j]) i++;
    j++;
  }
  return i === sub.length;
}

function sortedSignature(word: string): string {
  return word.split('').sort().join('');
}

/**
 * Calculates Damerau-Levenshtein distance between two strings
 * (insertions, deletions, substitutions, and adjacent transpositions).
 */
function damerauLevenshteinDistance(a: string, b: string): number {
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  if (Math.abs(al - bl) > 3) return 99;

  const matrix: number[][] = [];
  for (let i = 0; i <= al; i++) {
    matrix[i] = [i];
  }
  for (let j = 0; j <= bl; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let min = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );

      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        min = Math.min(min, matrix[i - 2][j - 2] + cost);
      }

      matrix[i][j] = min;
    }
  }

  return matrix[al][bl];
}

/**
 * Checks if a token (including hyphenated compounds like 'well-known') is valid English.
 */
function isCorrectEnglishToken(spell: NSpellInstance, token: string): boolean {
  if (spell.correct(token)) return true;

  if (token.includes('-')) {
    const parts = token.split('-').filter(Boolean);
    if (parts.length > 1 && parts.every((part) => spell.correct(part))) {
      return true;
    }
  }

  return false;
}

/**
 * Finds the best correction candidate for a genuinely misspelled word.
 * Returns null if:
 * - Dictionary isn't ready yet
 * - Word is short (< 3 chars), numeric, contains digits, or is a URL/identifier
 * - Word starts with an uppercase letter or is an all-caps acronym (skipped by user preference)
 * - Word was dismissed with × in this session
 * - Word is valid in the Hunspell English dictionary
 */
export function getAutoCorrection(rawWord: string): string | null {
  if (!spellInstance) return null;

  const normalizedInput = rawWord.replace(/\u2019/g, "'");

  // Separate outer punctuation while keeping internal apostrophes/hyphens
  const match = normalizedInput.match(/^([^a-zA-Z0-9]*)([a-zA-Z0-9'-]+)([^a-zA-Z0-9]*)$/);
  if (!match) return null;

  const [, leadingPunct, word, trailingPunct] = match;

  // Skip short words, numbers, words containing digits, or trailing/leading hyphens
  if (word.length < 3 || /\d/.test(word) || word.startsWith('-') || word.endsWith('-')) {
    return null;
  }

  // Automatically skip capitalized proper nouns and all-caps acronyms
  if (/^[A-Z]/.test(word) || (word.length > 1 && word === word.toUpperCase())) {
    return null;
  }

  const lower = word.toLowerCase();

  // Skip words dismissed during this session
  if (dismissedWords.has(lower)) {
    return null;
  }

  // Verify against the 100k+ word Hunspell English dictionary
  if (isCorrectEnglishToken(spellInstance, lower)) {
    return null;
  }

  let bestMatch: string | null = null;

  // 1. Check fast-path common typo table
  if (COMMON_TYPOS[lower]) {
    bestMatch = COMMON_TYPOS[lower];
  } else {
    // 2. Ask Hunspell for top candidates and rank them cleanly
    const suggestions = spellInstance.suggest(lower);
    if (!suggestions || suggestions.length === 0) {
      return null;
    }

    const lowerSig = sortedSignature(lower);
    let bestScore = -999;

    for (let idx = 0; idx < suggestions.length; idx++) {
      const candidate = suggestions[idx];
      const candLower = candidate.toLowerCase();
      const lenDiff = Math.abs(candLower.length - lower.length);
      const dist = damerauLevenshteinDistance(lower, candLower);

      // Guard against overly distant wild guesses
      const maxAllowedDist = lower.length >= 7 ? 3 : 2;
      if (dist > maxAllowedDist) continue;

      let score = 100 - dist * 30 - lenDiff * 8 - idx * 1.5;

      // Strong boost for exact letter transposition (e.g. wrold -> world)
      if (candLower.length === lower.length && sortedSignature(candLower) === lowerSig) {
        score += 45;
      }

      // Strong boost for missing-vowel / dropped-letter subsequence (e.g. srted -> sorted)
      if (isSubsequence(lower, candLower)) {
        score += 45;
      }

      // First and last letter match bonuses
      if (candLower[0] === lower[0]) {
        score += 35;
      }
      if (candLower[candLower.length - 1] === lower[lower.length - 1]) {
        score += 15;
      }

      // Prefer standard lowercase words over capitalized proper noun suggestions
      if (candidate === candLower) {
        score += 10;
      }

      if (score > bestScore) {
        bestScore = score;
        bestMatch = candidate;
      }
    }
  }

  if (!bestMatch || bestMatch.toLowerCase() === lower) {
    return null;
  }

  return `${leadingPunct}${bestMatch}${trailingPunct}`;
}
