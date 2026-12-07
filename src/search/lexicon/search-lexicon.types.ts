export const SEARCH_LEXICON_CONFIG_KEY = 'search.lexicon.v1';
export const SEARCH_LEXICON_SCHEMA = 'search.lexicon.v1' as const;

export const SEARCH_LEXICON_LIMITS = Object.freeze({
  maxRows: 10_000,
  maxBytes: 4 * 1024 * 1024,
  formsPerEntry: 40,
  formCharacters: 120,
  formTokens: 3,
  valueCharacters: 120,
  maxAgeMs: 6 * 60 * 60_000,
  reloadMs: 60_000,
});

export const SEARCH_LEXICON_KINDS = [
  'category',
  'type',
  'dimension',
  'tag',
  'brand',
  'color',
  'size',
] as const;
export type SearchLexiconKind = (typeof SEARCH_LEXICON_KINDS)[number];

export interface SearchLexiconEntry {
  readonly kind: SearchLexiconKind;
  readonly value: string;
  readonly label: string;
  readonly forms: readonly string[];
  readonly count: number;
  readonly dimension?: string;
  readonly categoryId?: string;
}

export interface SearchLexiconSynonym {
  readonly term: string;
  readonly canonical: string;
}

export interface SearchLexiconBlob {
  readonly schema: typeof SEARCH_LEXICON_SCHEMA;
  readonly sourceAsOf: string;
  readonly builtAt: string;
  readonly version: string;
  readonly entries: readonly SearchLexiconEntry[];
  readonly synonyms: readonly SearchLexiconSynonym[];
  readonly words: readonly string[];
  readonly price: Readonly<{ p30: number; p80: number; count: number }> | null;
  readonly truncatedWords: boolean;
}
