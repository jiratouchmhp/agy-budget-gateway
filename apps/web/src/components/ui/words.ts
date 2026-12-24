import { createContext, useContext } from 'react';

/**
 * The few words that charts and cards add themselves. The console is in English; a page that also speaks another
 * language puts its own words in `UiWords.Provider`.
 */
export interface UiWordList {
  seeNumbers: string;
  seeChart: string;
  nothingToShow: string;
  /** Follows a chart's name for people who use a screen reader. */
  arrowKeys: string;
  asTable: string;
  chart: string;
  total: string;
  now: string;
  mark: string;
  about: (title: string) => string;
  aboutCard: string;
  notLoaded: (what: string) => string;
  tryAgain: string;
  close: string;
  /** How to write an amount or a percentage when a chart is not given its own format. */
  money?: (usd: number) => string;
  percent?: (value: number) => string;
}

export const ENGLISH_WORDS: UiWordList = {
  seeNumbers: 'See the numbers',
  seeChart: 'See the chart',
  nothingToShow: 'Nothing to show for this period',
  arrowKeys: 'Use the arrow keys to read each value.',
  asTable: 'as a table',
  chart: 'chart',
  total: 'Total',
  now: 'Now',
  mark: 'Mark',
  about: (title) => `About ${title}`,
  aboutCard: 'About this card',
  notLoaded: (what) => `${what} could not be loaded`,
  tryAgain: 'Try again',
  close: 'Close',
};

export const UiWords = createContext<UiWordList>(ENGLISH_WORDS);

export const useUiWords = () => useContext(UiWords);
