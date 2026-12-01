// Comparison engine — the single client-side implementation of rule matching,
// mirroring compare() in app/rules.py (keep the two in sync). Returns
// {match, error}: `error` is a human-readable reason when the comparison could
// not be performed (bad regex, non-numeric threshold, unrecognisable boolean
// word); null whenever the comparison ran, matched or not. Used by the rules
// editor's "Test rules" so failures explain themselves in the dock terminal.

// Words treated as boolean true/false by the is / is_not operators (mirrors
// app/rules.py). Anything else fails to normalise and never matches.
const TRUE_WORDS = new Set(['1', 'true', 'yes', 'on', 'up', 'ok']);
const FALSE_WORDS = new Set(['0', 'false', 'no', 'off', 'down']);

function asBool(s) {
  const low = String(s == null ? '' : s).trim().toLowerCase();
  if (TRUE_WORDS.has(low)) return true;
  if (FALSE_WORDS.has(low)) return false;
  return null;
}

// Leading numeric prefix of *text* as a number ("5%" -> 5), or null. Mirrors
// _leading_num in app/rules.py: comparison ops fall back to this when the value
// has no parsed num (str cast, or regex captured "5%"), so units don't break
// gt/lt/gte/lte/between.
function leadingNum(text) {
  const m = /^\s*(-?\d+(?:\.\d+)?)/.exec(String(text ?? ''));
  return m ? parseFloat(m[1]) : null;
}

// True when *text*'s leading numeric prefix equals cnum — mirrors
// _text_num_equal in app/rules.py so eq/ne match percentage-style values
// ("85 %", rule "85%") that never compare equal as raw strings.
function textNumEqual(text, cnum) {
  const lead = leadingNum(text);
  return lead !== null && lead === cnum;
}

// Parse a 'min, max' range like _parse_range in app/rules.py: any run of
// commas and/or whitespace separates the two numbers. Returns [lo, hi] or null.
function parseRange(rv) {
  const parts = String(rv ?? '').trim().split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const lo = parseFloat(parts[0]);
  const hi = parseFloat(parts[1]);
  if (Number.isNaN(lo) || Number.isNaN(hi)) return null;
  return [lo, hi];
}

// Parse *text* as a datetime and return epoch seconds, or null. Mirrors
// parse_datetime in app/parser.py: Date.parse covers ISO 8601 and the common
// browser-recognised spellings; the explicit fallbacks below cover the
// space-separated forms Firefox rejects ("2026-01-02 03:04:05", date + "Z").
function parseDatetime(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  let t = Date.parse(s);
  if (Number.isNaN(t)) {
    // "YYYY-MM-DD HH:MM[:SS]" — treat as local time by parsing components.
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (m) {
      const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
      t = d.getTime();
    }
  }
  if (Number.isNaN(t)) {
    // Date-only with a trailing Z ("2027-02-22Z").
    const m = /^(\d{4})-(\d{2})-(\d{2})Z$/.exec(s);
    if (m) t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  }
  return Number.isNaN(t) ? null : t / 1000;
}

// Relative datetime offsets like "-1d", "+2h", "30m" (mirrors _RELATIVE_RE in
// app/rules.py). A bare offset means "in the past"; "now" is the current time.
const RELATIVE_RE = /^([+-]?)(\d+(?:\.\d+)?)\s*(y|w|d|h|s|m)$/i;
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, y: 31536000 };

// Parse a rule comparison value as epoch seconds, or null. Mirrors
// parse_rule_datetime in app/rules.py: absolute datetimes, "now", and
// relative offsets resolved against the current time.
function parseRuleDatetime(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  if (s.toLowerCase() === 'now') return Date.now() / 1000;
  const m = RELATIVE_RE.exec(s);
  if (m) {
    const seconds = parseFloat(m[2]) * UNIT_SECONDS[m[3].toLowerCase()];
    // "+" means future; "-" and bare mean past.
    return Date.now() / 1000 + (m[1] === '+' ? seconds : -seconds);
  }
  return parseDatetime(s);
}

// True when *text* is a complete number ("50", "-3.5"), not just something
// parseFloat can chew on the front of ("+1y" -> 1, "2026-01-01" -> 2026).
function looksLikeNumber(text) {
  const s = String(text ?? '').trim();
  return s !== '' && !isNaN(Number(s));
}

// True when *text* is a datetime rule value: an offset, "now", or something
// that parses as a date but not as a plain number. Mirrors the backend's
// float()-first order in _coerce — except that JS parseFloat accepts leading
// junk ("+1y" -> 1), so anything starting with a sign or ending in an offset/
// date unit must be treated as a datetime, not a number.
function looksLikeDatetime(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (s.toLowerCase() === 'now' || RELATIVE_RE.test(s)) return true;
  if (/^[+-]/.test(s)) return true;   // "+1y", "-30d": never a plain number here
  if (isNaN(Number(s))) return parseDatetime(s) !== null;
  return false;
}

// Split a between-range into two bound strings, mirroring _split_range_parts
// in app/rules.py: whitespace/comma runs first, then re-join at comma or
// time-component boundaries so "2019-01-01 00:00:00,-1d" works.
const HAS_TIME = /\d[ T]\d{2}:\d{2}/;
function splitRangeParts(rv) {
  const parts = String(rv ?? '').trim().split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 2 && parts.length > 2) {
    const out = [];
    for (const p of parts) {
      if (!out.length) { out.push(p); continue; }
      const prev = out[out.length - 1];
      const comma = /,\s*$/.exec(prev);
      if (comma && HAS_TIME.test(prev.slice(0, comma.index))) {
        out[out.length - 1] = prev.slice(0, comma.index);
        out.push(p);
      } else if (HAS_TIME.test(prev) && !HAS_TIME.test(p)) {
        out.push(p);
      } else {
        out[out.length - 1] = `${prev} ${p}`;
      }
    }
    return out;
  }
  return parts;
}

// Parse a between-range as two datetime bounds ("2026-01-01, -1d"), or null.
function parseDateRange(rv) {
  const parts = splitRangeParts(rv);
  if (parts.length !== 2) return null;
  const lo = parseRuleDatetime(parts[0]);
  const hi = parseRuleDatetime(parts[1]);
  if (lo === null || hi === null) return null;
  return [lo, hi];
}

// Evaluate one operator against *value* ({num, txt, raw, error}).
export function compare(op, ruleValue, value) {
  if (op === 'missing') return { match: !!(value && value.error), error: null };
  if (op === 'present') return { match: !!(value && !value.error), error: null };
  if (!value || value.error) return { match: false, error: null };
  const rv = String(ruleValue ?? '');
  const text = value.txt != null ? value.txt : (value.raw || '');
  // Mirror backend _coerce: no parsed num -> use the text's leading numeric
  // prefix so "5%" still evaluates against gt/lt/gte/lte/between rules.
  const num = typeof value.num === 'number' ? value.num : leadingNum(text);
  let cnumParsed = parseFloat(rv);
  // JS parseFloat accepts leading junk ("+1y" -> 1, "2026-01-01" -> 2026), so
  // only trust it for strings that are a complete number; datetime-looking rule
  // values fall through to the offset/date branch below.
  let cnum = rv !== '' && !Number.isNaN(cnumParsed) && looksLikeNumber(rv) ? cnumParsed : null;
  // Mirror backend _coerce: a non-numeric rule value may be a datetime or a
  // relative offset ("-1d", "now"); only meaningful when the metric side has a
  // numeric value (a datetime cast stores epoch seconds in num).
  if (cnum === null && rv !== '' && num !== null && looksLikeDatetime(rv)) {
    const d = parseRuleDatetime(rv);
    if (d !== null) cnum = d;
  }
  switch (op) {
    case 'gt':
    case 'lt':
    case 'gte':
    case 'lte': {
      if (cnum === null) return { match: false, error: `rule value '${rv}' is not numeric or a datetime` };
      if (num === null) return { match: false, error: `value '${text}' is not numeric` };
      if (op === 'gt') return { match: num > cnum, error: null };
      if (op === 'lt') return { match: num < cnum, error: null };
      if (op === 'gte') return { match: num >= cnum, error: null };
      return { match: num <= cnum, error: null };
    }
    case 'eq':
      if (cnum !== null) {
        return { match: (num !== null && num === cnum) || textNumEqual(text, cnum), error: null };
      }
      return { match: text === rv, error: null };
    case 'ne':
      if (cnum !== null) {
        return { match: !((num !== null && num === cnum) || textNumEqual(text, cnum)), error: null };
      }
      return { match: text !== rv, error: null };
    case 'contains':
      return { match: text.includes(rv), error: null };
    case 'regex':
      try { return { match: new RegExp(rv).test(text), error: null }; }
      catch (e) { return { match: false, error: `invalid regex: ${e.message}` }; }
    case 'is':
    case 'is_not': {
      const want = asBool(rv);
      if (want === null) return { match: false, error: `cannot interpret '${rv}' as true/false` };
      let got = asBool(text);
      if (got === null && num !== null) got = num !== 0;
      if (got === null) return { match: false, error: `cannot interpret value '${text}' as true/false` };
      return { match: op === 'is' ? got === want : got !== want, error: null };
    }
    case 'between': {
      let range = parseRange(rv);
      // Datetime bounds only when the parts aren't plain numbers, mirroring
      // the backend's numeric-first _parse_range.
      if (!range && splitRangeParts(rv).some(looksLikeDatetime)) range = parseDateRange(rv);
      if (!range) return { match: false, error: "expected two numbers 'min, max'" };
      if (num === null) return { match: false, error: `value '${text}' is not numeric` };
      return { match: num >= range[0] && num <= range[1], error: null };
    }
    default:
      return { match: false, error: `unknown operator '${op}'` };
  }
}
