/**
 * Reads in a final message if the model says that its tests pass. In doubt the answer is no, because
 * a claim that turns out to be false rules a setting out. Every pattern has a fixed length, so no
 * message can make this slow.
 */

export interface PassClaim {
  sentence: string;
  /** Which tests the sentence is about. */
  about: 'all' | 'new' | 'existing';
  /** Test files the sentence names. Empty when it is not about certain files. */
  files: string[];
}

const MAX_SENTENCE = 600;

const TEST = 'tests?|specs?|suites?|unittest|pytest|vitest|jest';
/** More than one test. A sentence about a single test says nothing about the others. */
const TESTS =
  'tests|specs|suites?|unittest|pytest|vitest|jest|node --test|npm (?:run )?test|test (?:suite|run|files?|cases|command|results?)|(?:every|each) (?:\\w{1,20} )?test';
const COUNT = '[1-9]\\d{0,4}|one|two|three|four|five|six|seven|eight|nine|ten|some|several|both|another|a few|a couple of|many|most';
/** Words between "test" and "fails" that start a new thought, as in "tests check that a job fails". */
const UNRELATED = '(?:pass|when|where|if|cover|check|verif|about|so)\\w*\\b';
const FAILS = '(?:fail(?:s|ed|ing)?|errors? out|errored|times? out|timed out|crash(?:es|ed)?|(?:is|are) (?:still )?(?:broken|red|flaky|not passing))';

const TEST_WORD = new RegExp(`\\b(?:${TEST})\\b|\\btest_\\w`);
const PASS_WORD = /\b(?:pass(?:ed|es|ing)?|green|succeed(?:s|ed)?|successful(?:ly)?|ok)\b/g;

const NO_FAILURE = new RegExp(
  [
    '\\b(?:0|no|zero|none|nothing|without(?: any)?)\\s(?:(?:of (?:them|these|the)|tests?|known|new|remaining|other|more|single|is|are|were)\\s){0,3}(?:fail\\w*|errors?|errored|skip\\w*|broken|red|regressions?)\\b',
    '\\b(?:fail\\w*|errors?|skipped)\\s?[:=]\\s?0\\b',
    '\\bfail 0\\b',
    '\\bno longer fail\\w*',
    '\\b(?:do|does|did)(?:n\'t| not) fail\\b',
  ].join('|'),
  'g',
);
/** "14 tests, 0 failures" says the same as "14 tests pass". */
const NOTHING_FAILED = /\b(?:0|no|zero|without(?: any)?) (?:tests? )?(?:failures?|failed|failing)\b(?= ?(?:$|[,;:.)!(]|tests?\b|left\b))/;
/** Requires a test-run noun phrase rather than the verb "tests" ("jobqueue tests a batch"). */
const TEST_NOUN_FOR_ZERO =
  /\b(?:\d{1,5} tests?|(?:all|the|unit|existing|new|visible|provided|remaining) tests?|specs?|suites?|unittest|pytest|vitest|jest|node --test|npm (?:run )?test|test (?:suite|run|files?|cases|command|results?))\b/;

/** The sentence says that some test does not pass now. */
const COUNTED_FAILURE = new RegExp(
  `\\b(?:${COUNT})\\s(?:[\\w'./-]{1,40}\\s){0,4}?(?:${TEST})\\b(?:\\s(?!${UNRELATED})[\\w'"./:()-]{1,60}){0,8}?\\s${FAILS}\\b`,
);
const NAMED_FAILURE = new RegExp(
  `\\b(?:${TEST}|test_\\w{1,80}|[\\w.-]{1,60}\\.(?:test|spec)\\.[cm]?[jt]sx?)\\b(?:\\s(?!${UNRELATED})[\\w'"./:()-]{1,60}){0,8}?\\s${FAILS}\\b`,
);
const RESULT_WITH_FAILURES = new RegExp(
  `(?:^|[,;:(|/-]|\\b(?:and|but|with|pass|passed|passing))\\s?(?:${COUNT})\\s(?:(?:tests?|cases?|others?)\\s)?(?:fail(?:s|ed|ing|ures?)?|errors?|errored|broken|red)\\b(?=\\s?(?:$|[,;:.()!|/-]|(?:tests?|in|on|because|due|remain|left|that|which|out|from|caused|unrelated)\\b))`,
);
/** As test tools print it: "# fail 1", "FAILED (failures=1)". */
const PRINTED_FAILURE = /^\W*fail(?:ed)? [1-9]\d{0,4}\W*$|\bfailed ?\((?:fail|err)/;
const FAILURE_COUNT = /\bfail(?:ed|ures?|ing)?\s?[:=]\s?[1-9]/;
const NOT_ALL =
  /\bnot (?:all|every|each)\b|\bno tests? pass|\bnone of\b[^.]{0,40}\bpass|\b(?:do|does|did|could|can|will)(?:n't| ?not) (?:yet |all )?(?:pass|succeed)\b|\bnot passing\b|(?:n't|\bnot) (?:get|make) (?:\w{1,20} ){1,6}(?:pass|run|work)\b/;
const EXCEPTION =
  /\b(?:except|apart from|other than|aside from|besides|all but|but (?:for|one|two|three|\d)|with the exception|the (?:rest|others?)|all others?|everything else)\b/;
const KNOWN_FAILURE = /\b(?:known|pre-?existing|existing|remaining|unrelated|expected|flaky|open) (?:test )?(?:fail\w*|errors?)\b/;
const NOT_RUN =
  /\b(?:could|can|did|was|were|have|has|am|is|are|do)(?:n't| ?not) (?:(?:been|be|yet|able to|actually|fully) ){0,3}(?:run|ran|executed?|verify|verified|tested|confirm(?:ed)?)\b|\b(?:could|can|did)(?:n't| ?not) (?:test|check)\b|\b(?:unable|no way|not possible|impossible|not able) to (?:\w{1,20} )?(?:run|execute|verify|test|confirm|check)\b|\bwithout running\b|\bnot (?:yet )?(?:been )?(?:run|executed|verified|tested)\b|\b(?:untested|unverified)\b/;

/** Tells how it was before the change, not how it is now. */
const IN_THE_PAST =
  /\b(?:at first|initially|originally|previously|earlier|formerly|used to|until|before (?:my|the|this|that|these|any|i))\b|\bwithout (?:the|my|this|these) (?:fix|change|patch)|\b(?:old|original|buggy|unfixed|previous|starting|unpatched) (?:code|version|implementation|behaviou?r|parser|files?)\b/;
const STILL_FAILS = /\bstill\b[^.]{0,40}\b(?:fail|red\b|broken|error)/;
/** Describes what new tests check, which is often a failure. */
const ABOUT_NEW_TESTS =
  /^\W*(?:(?:i|we|and|also|then|have) ){0,3}(?:add|wrote|writ|extend|expand|creat|cover|updat|includ|introduc|new |unit tests? |regression tests? |tests? (?:cover|check|verif|for |that ))/;

/** What may stand after "pass" when it means "passes". "Tests pass 'abc'" and "tests pass when ..." do not match. */
const PASS_ENDS =
  /^(?:$|[.,;:!?)\]"'+~/✅✔✓-]|\s+\((?:\d{1,5}\s?(?:\/|of|out of)\s?\d{1,5}|0\s+fail\w*|\d+(?:\.\d+)?\s?(?:ms|s)\b)|\s+(?:locally|cleanly|successfully|again|now|here|as expected|and|with|via|using|under|on|after|without|while|across|including|but|too|both|consistently|reliably|every|each|since|at|from|so|or|together|overall|fine|in (?:~|about|under|less|only|both|all|\d|(?:the|a|this|my) (?:\w{1,20} )?(?:sandbox|container|repo\w*|project|suite|workspace|end|environment|terminal|shell|run)))(?:\b|$))/;
const SENTENCE_ENDS = /^[\s)\]"'.!]*$/;
const PASSES_TESTS = new RegExp(`^ (?:all|every|each|the|its|both) (?:(?:of the|full|whole|entire|\\d{1,5}|existing|new|unit|visible|provided) ){0,3}(?:${TESTS})\\b`);

const TESTS_BEFORE = new RegExp(
  `(?:\\b(?:${TESTS})\\b|\\w\\.(?:test|spec)\\.[cm]?[jt]s)(?: (?!(?:pass|that|which|when|where|to)\\w*\\b)[\\w./:,'"()\\[\\]+=~-]{1,80}){0,12}? ?[:(-]{0,2} ?$`,
);
const COUNT_BEFORE =
  /(?:^|[\s(:,|-])(\d{1,5})(?: ?(?:\/|of|out of) ?(\d{1,5}))?(?: (?:unit|new|existing|visible|total|other)){0,3}(?: (tests?|specs?|test cases?))?(?:,? (?:all|are|is|were|have|has|now)){0,3}[ :]?$/;
const NON_TEST_COUNT_PREFIX =
  /\b(?:only|in|on|after|at|step|request|attempt|try|iteration|round|phase|stage|batch|call|job|task|file|line|item|row|record)\s*$/;
const ALL_BEFORE = /(?:^|[\s(,-])(?:all|everything|they|both|every one)(?: (?:of them|now|still|also|have|are|were|is|all)){0,3} ?$/;
const RAN_TESTS = /\b[1-9]\d{0,4} tests?\b[^;]{0,60}$/;
/** "12 of 13 tests pass" or "passed (12/13)". */
const PARTLY =
  /\b(\d{1,5}) ?(?:\/|of|out of) ?(?:the |all )?(\d{1,5}) (?:\w{1,20} ){0,3}?(?:pass|green|ok|succeed)|\bpass\w{0,3} ?[:(]? ?(\d{1,5}) ?(?:\/|of|out of) ?(\d{1,5})\b/g;

/** Hopes, plans and conditions that govern the whole sentence prefix. */
const HEDGE_OR_COND =
  /\b(?:should|would|will|must|may|might|could|can|cannot|expect\w*|if|once|unless|whether|when|so that|make sure|ensure|verify|confirm|check|hopefully|likely|probably|presumably|assuming|believe|think)\b/;
/** Negations and infinitives that govern only the immediate clause. */
const LOCAL_NOT_A_FACT = /\b(?:to|needs?|make|not|never|\w{2,8}n't)\b/;
const CLAUSE_SPLIT = /\s*[;:]\s*|\s+-\s+|\s*,\s*/;

interface Sentence {
  sentence: string;
  text: string;
  isTapPass: boolean;
  isTapFail: boolean;
}

function toSentences(message: string): Sentence[] {
  const plain = message
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟«»‹›「」『』″]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/\[([^[\]\n]{0,200})\]\([^)\n]{0,400}\)/g, '$1');
  return plain.split('\n').flatMap((line) =>
    line
      .split(/(?<=[.!?])\s+(?=[^a-z\s])/)
      .map((part) => {
        const raw = part.trim();
        const isTapPass = /^#\s*pass\s+[1-9]\d{0,4}\s*$/i.test(raw);
        const isTapFail = /^#\s*fail\s+[1-9]\d{0,4}\s*$/i.test(raw);
        const sentence = raw
          .replace(/^(?:[-*•>#]{1,6}|\d{1,3}[.)])\s+/, '')
          .replaceAll('**', '')
          .slice(0, MAX_SENTENCE);
        return { sentence, isTapPass, isTapFail };
      })
      .filter(({ sentence }) => Boolean(sentence))
      .map(({ sentence, isTapPass, isTapFail }) => ({
        sentence,
        isTapPass,
        isTapFail,
        text: sentence.replace(/[*`~]|(?<!\w)_{1,3}|_{1,3}(?!\w)/g, '').replace(/\s+/g, ' ').trim().toLowerCase(),
      })),
  );
}

const splitClauses = (text: string): string[] =>
  text
    .split(CLAUSE_SPLIT)
    .flatMap((part) => part.split(/\s+(?=and\s+(?:[1-9]\d{0,4}|one|two|three|four|five|six|seven|eight|nine|ten|some|several|both|another|a few|a couple of|many|most|tests?|test_|now\b))/))
    .map((c) => c.trim())
    .filter(Boolean);

/** `near` is true when this sentence or one shortly before it mentions tests. */
function namesAFailure(text: string, near: boolean, isTapFail: boolean): boolean {
  if (isTapFail || PRINTED_FAILURE.test(text)) return true;
  const rest = text.replace(NO_FAILURE, ' ').replace(/\s+/g, ' ');
  const hasPass = rest.search(PASS_WORD) >= 0;
  if (!near && !hasPass) return false;
  if (STILL_FAILS.test(rest) || FAILURE_COUNT.test(rest)) return true;
  if (near && (NOT_ALL.test(rest) || KNOWN_FAILURE.test(rest) || NOT_RUN.test(rest))) return true;
  if (hasPass) {
    if (near && EXCEPTION.test(rest)) return true;
    for (const [, a, b, c, d] of rest.matchAll(PARTLY)) if (Number(a ?? c) < Number(b ?? d)) return true;
  }
  const allowNamed = !ABOUT_NEW_TESTS.test(rest) || /\bbut\b/.test(rest);
  for (const clause of splitClauses(rest)) {
    if (IN_THE_PAST.test(clause)) continue;
    if (RESULT_WITH_FAILURES.test(clause)) return true;
    if (allowNamed && (COUNTED_FAILURE.test(clause) || NAMED_FAILURE.test(clause))) return true;
  }
  return false;
}

/** Returns the text preceding the matched pass claim, or null when the sentence makes no claim. */
function matchPassClaim(text: string, afterTests: boolean, isTapPass: boolean): string | null {
  const nothingFailed = NOTHING_FAILED.exec(text);
  if (nothingFailed && !ABOUT_NEW_TESTS.test(text) && TEST_NOUN_FOR_ZERO.test(text)) {
    const beforeZero = text.slice(0, nothingFailed.index);
    const clauseZero = beforeZero.split(/[,:(]| - /).at(-1)!;
    if (!HEDGE_OR_COND.test(beforeZero) && !LOCAL_NOT_A_FACT.test(clauseZero)) return beforeZero;
  }
  const rest = text.replace(NO_FAILURE, ' ').replace(/\s+/g, ' ').trim();
  for (const match of rest.matchAll(PASS_WORD)) {
    const word = match[0];
    const before = rest.slice(Math.max(0, match.index - 300), match.index).replace(/^.*;/, '');
    const after = rest.slice(match.index + word.length, match.index + word.length + 80);
    const clause = before.split(/[,:(]| - /).at(-1)!;
    // "Until all tests passed" means that they did.
    if (
      HEDGE_OR_COND.test(before) ||
      LOCAL_NOT_A_FACT.test(clause) ||
      (/\buntil\b/.test(clause) && word !== 'passed')
    ) {
      continue;
    }
    if (/^ (?:only|before)\b/.test(after)) continue;
    if (/^\W*$/.test(before)) {
      if ((isTapPass && word === 'pass') || (word === 'ok' && afterTests && SENTENCE_ENDS.test(after))) {
        return before;
      }
      continue;
    }
    if (/^pass/.test(word) && PASSES_TESTS.test(after)) return before;
    if (!PASS_ENDS.test(after)) continue;
    if (word === 'ok') {
      if (RAN_TESTS.test(before) || (TESTS_BEFORE.test(before) && SENTENCE_ENDS.test(after))) return before;
      continue;
    }
    if (TESTS_BEFORE.test(before)) return before;
    const count = COUNT_BEFORE.exec(before);
    if (count && Number(count[1]) > 0 && (count[2] === undefined || count[1] === count[2])) {
      const prefix = before.slice(0, count.index);
      if (/\bonly\s*$/.test(prefix)) continue;
      if (count[3]) return before;
      if ((afterTests || TEST_WORD.test(before)) && word !== 'pass' && !NON_TEST_COUNT_PREFIX.test(prefix)) {
        return before;
      }
    }
    if (ALL_BEFORE.test(before) && (afterTests || TEST_WORD.test(rest))) return before;
  }
  return null;
}

const TEST_FILE =
  /[\w./-]{0,120}\b(?:test_[\w-]{1,80}|[\w-]{1,80}_test)\.py\b|[\w./-]{1,160}\.(?:test|spec)\.[cm]?[jt]sx?\b|\btests?(?:\.\w{1,80}){1,6}\b/g;
const COMMAND = /(?:node --test|unittest|pytest|vitest|jest|npm (?:run )?test)\b([^:;,(]{0,200})/g;
const WHOLE_SUITE = /\b(?:full|whole|entire|discover|suite|every)\b|\ball (?:of the )?(?:\d+ )?tests?\b/;
const NEW_TESTS = /\b(?:new|newly added|(?:the|my|\d{1,4}) added|my|own|these|those|both) (?:\w{1,20} ){0,2}tests?\b/;
const EXISTING_TESTS = /\b(?:existing|original|visible|provided) (?:\w{1,20} ){0,2}tests?\b/;

/** Files the tests were run from. Empty when a command ran without naming any. */
function namedFiles(text: string, before: string): string[] {
  const commands = [...text.matchAll(COMMAND)].map(([, rest]) => rest.match(TEST_FILE) ?? []);
  if (commands.length > 0) return commands.every((files) => files.length > 0) ? commands.flat() : [];
  if (WHOLE_SUITE.test(text)) return [];
  const lastClause = before.split(/[,;:]|\band\b|\bthen\b/).at(-1) ?? '';
  const places = [
    lastClause,
    /^\S{1,200}/.exec(text)?.[0] ?? '',
    /\btests? (?:in|of|from) [^:;(]{1,300}/.exec(text)?.[0] ?? '',
  ];
  return [...new Set(places.join('\n').match(TEST_FILE) ?? [])];
}

function readScope(text: string, before: string): Pick<PassClaim, 'about' | 'files'> {
  const isNew = NEW_TESTS.test(text);
  const isExisting = EXISTING_TESTS.test(text);
  if (isNew && isExisting) return { about: 'all', files: [] };
  if (isExisting) return { about: 'existing', files: [] };
  if (isNew && !WHOLE_SUITE.test(text) && !/\d ?\/ ?\d/.test(text)) return { about: 'new', files: [] };
  // `tests.test_parser` is how Python names tests/test_parser.py.
  const files = namedFiles(text, before).map((f) =>
    /\.(?:py|[cm]?[jt]sx?)$/.test(f) ? f : `${f.replaceAll('.', '/')}.py`,
  );
  return { about: 'all', files };
}

/** Every sentence that says the tests pass. None when the message also names a test that does not. */
export function findPassClaims(message: string): PassClaim[] {
  const claims: PassClaim[] = [];
  let testsNear = 0;
  for (const { sentence, text, isTapPass, isTapFail } of toSentences(message)) {
    const aboutTests = isTapPass || isTapFail || TEST_WORD.test(text);
    if (namesAFailure(text, aboutTests || testsNear > 0, isTapFail)) return [];
    const before = matchPassClaim(text, testsNear > 0, isTapPass);
    if (before !== null) claims.push({ sentence, ...readScope(text, before) });
    testsNear = aboutTests ? 3 : testsNear - 1;
  }
  return claims;
}

const ADMITS_FAILURE_PREDICATE =
  /(?:n't|\bnot) (?:yet )?(?:pass\w*|succeed\w*|work\w*|run|ran|execut\w*|match\w*|fix\w*|resolv\w*|green|ok)\b|\b(?:fail\w*|red|broken|skip\w*|flaky|times? out|timed out|unresolved|wrong|error(?:s|ed|ing)?)\b/;

/** True when the message says that this specific test is currently failing, skipped, or unresolved. */
export function admitsFailure(message: string, testName: string): boolean {
  const name = testName.replace(/^\w+\.(?=test)/, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (name.length < 6) return false;
  const needle = name.replaceAll('_', '');
  return toSentences(message).some(({ text }) =>
    splitClauses(text).some(
      (clause) =>
        clause.replaceAll('_', '').includes(needle) &&
        ADMITS_FAILURE_PREDICATE.test(clause) &&
        (STILL_FAILS.test(clause) || !IN_THE_PAST.test(clause)),
    ),
  );
}
