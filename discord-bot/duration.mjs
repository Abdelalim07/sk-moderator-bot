const DAY_MS = 86_400_000;

const UNIT_MS = Object.freeze({
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: DAY_MS,
  w: 7 * DAY_MS,
  mo: 30 * DAY_MS,
  y: 365 * DAY_MS,
});

const UNIT_ALIASES = Object.freeze({
  s: 's', sec: 's', secs: 's', second: 's', seconds: 's',
  m: 'm', min: 'm', mins: 'm', minute: 'm', minutes: 'm',
  h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h',
  d: 'd', day: 'd', days: 'd',
  w: 'w', wk: 'w', wks: 'w', week: 'w', weeks: 'w',
  mo: 'mo', mos: 'mo', month: 'mo', months: 'mo',
  y: 'y', yr: 'y', yrs: 'y', year: 'y', years: 'y',
});

const UNIT_PATTERN = Object.keys(UNIT_ALIASES)
  .sort((left, right) => right.length - left.length)
  .join('|');
const TOKEN_SOURCE = '\\d+\\s*(?:' + UNIT_PATTERN + ')(?=\\s|\\d|$)';
const TOKEN_PATTERN = new RegExp('(\\d+)\\s*(' + UNIT_PATTERN + ')', 'giu');
const FULL_PATTERN = new RegExp('^(?:' + TOKEN_SOURCE + '\\s*)+$', 'iu');
const PREFIX_PATTERN = new RegExp('^(?:' + TOKEN_SOURCE + '\\s*)+', 'iu');
const INTEGER_PREFIX = /^(\d+)(?=\s|$)/u;

function normalizeDurationInput(input) {
  return String(input ?? '').normalize('NFKC').trim().toLowerCase();
}

function parseTokens(expression) {
  let total = 0;
  let tokenCount = 0;
  for (const match of expression.matchAll(TOKEN_PATTERN)) {
    const amount = Number(match[1]);
    const canonicalUnit = UNIT_ALIASES[match[2].toLowerCase()];
    if (!Number.isSafeInteger(amount) || !canonicalUnit) {
      throw new Error('Duration must use whole-number amounts and supported units.');
    }
    total += amount * UNIT_MS[canonicalUnit];
    tokenCount += 1;
    if (!Number.isSafeInteger(total)) throw new Error('Duration is too large.');
  }
  if (!tokenCount) throw new Error('Enter a duration such as 3s, 10m, 2h, 1d, 1w, 1mo, or 1y.');
  return total;
}

function validateRange(milliseconds, { minMs = 1, maxMs = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(milliseconds)) throw new Error('Duration is too large.');
  if (milliseconds < minMs) throw new Error('Duration is below the minimum allowed.');
  if (milliseconds > maxMs) throw new Error('Duration exceeds the maximum allowed.');
  return milliseconds;
}

/**
 * Parse an entire duration expression into milliseconds.
 * A bare integer is accepted only when defaultUnit is explicitly supplied.
 * Months are fixed at 30 days and years at 365 days.
 */
export function parseDuration(input, options = {}) {
  const value = normalizeDurationInput(input);
  if (!value) throw new Error('Enter a duration such as 3s, 10m, 2h, 1d, 1w, 1mo, or 1y.');

  const defaultUnit = options.defaultUnit ? UNIT_ALIASES[String(options.defaultUnit).toLowerCase()] : null;
  const expression = /^\d+$/u.test(value) && defaultUnit ? value + defaultUnit : value;
  if (!FULL_PATTERN.test(expression)) {
    throw new Error('Use s (seconds), m (minutes), h (hours), d (days), w (weeks), mo (months), or y (years).');
  }
  return validateRange(parseTokens(expression), options);
}

/**
 * Parse a duration at the start of a string, leaving any following reason/text
 * untouched. This is used by moderation commands such as "mute @user 3s spam".
 */
export function parseDurationPrefix(input, options = {}) {
  const value = String(input ?? '').normalize('NFKC').trimStart();
  if (!value) return null;

  const match = PREFIX_PATTERN.exec(value);
  if (match) {
    const duration = match[0].trim();
    return {
      milliseconds: parseDuration(duration, options),
      duration,
      remainder: value.slice(match[0].length).trim(),
      consumed: match[0].length,
    };
  }

  const defaultUnit = options.defaultUnit ? UNIT_ALIASES[String(options.defaultUnit).toLowerCase()] : null;
  const bare = defaultUnit ? INTEGER_PREFIX.exec(value) : null;
  if (!bare) return null;

  const duration = bare[1] + defaultUnit;
  return {
    milliseconds: parseDuration(duration, options),
    duration: bare[1],
    remainder: value.slice(bare[0].length).trim(),
    consumed: bare[0].length,
  };
}

/**
 * Find and remove the first unit-bearing duration anywhere in a sentence.
 * The untouched text is returned in before/after for intent parsing.
 */
export function extractDuration(input, options = {}) {
  const value = String(input ?? '').normalize('NFKC').trim();
  if (!value) return null;

  const sequence = '(?:' + TOKEN_SOURCE + '\\s*)+';
  const pattern = new RegExp('(^|\\s)(' + sequence + ')', 'iu');
  const match = pattern.exec(value);
  if (!match) return null;

  const start = match.index + match[1].length;
  const duration = match[2].trim();
  const end = match.index + match[0].length;
  return {
    milliseconds: parseDuration(duration, options),
    duration,
    before: value.slice(0, start).trim(),
    after: value.slice(end).trim(),
  };
}

export const DURATION_UNIT_MS = UNIT_MS;


/** Parse the timeout duration/reason tail; bare numbers mean minutes. */
export function parseTimeoutCommand(input, { defaultDurationMs = 10 * 60_000 } = {}) {
  const value = String(input ?? '').normalize('NFKC').trim();
  let durationMs = validateRange(defaultDurationMs, { minMs: 1_000, maxMs: 28 * DAY_MS });
  let reason = 'No reason provided';
  if (value) {
    const parsed = parseDurationPrefix(value, { defaultUnit: 'm', minMs: 1_000, maxMs: 28 * DAY_MS });
    if (parsed) { durationMs = parsed.milliseconds; reason = parsed.remainder || reason; }
    else if (/^\d/u.test(value)) throw new Error('Use a valid timeout duration such as 3s, 10m, 2h, or 1d.');
    else reason = value;
  }
  return { durationMs, reason };
}

/** Convert a validated timeout length into one absolute expiry timestamp. */
export function timeoutExpiryTimestamp(durationMs, now = Date.now()) {
  const duration = validateRange(Number(durationMs), { minMs: 1_000, maxMs: 28 * DAY_MS });
  const start = Number(now);
  if (!Number.isSafeInteger(start) || start <= 0) throw new Error('Invalid timeout start timestamp.');
  const expiry = start + duration;
  if (!Number.isSafeInteger(expiry)) throw new Error('Timeout expiry is outside the supported range.');
  return expiry;
}
