// Privacy scrubbing for bank text. Bank descriptions carry far more than a merchant name:
// card and account numbers, e-transfer names, emails, phone numbers, reference codes and
// addresses. Everything imported goes through `scrubDescription` before it is shown or stored,
// so the budget only ever holds dates, amounts and a cleaned description.
//
// Rules are deliberately greedy: when in doubt, text is removed. The person can always rename
// a payee; a card number that slipped through is much harder to take back (it would sit in
// the op log and in synced batches).

/** What kind of thing was taken out, in words the person sees. */
export type RemovedKind =
  | 'card numbers'
  | 'account or reference numbers'
  | 'reference codes'
  | 'emails'
  | 'phone numbers'
  | 'postal codes'
  | 'addresses'
  | 'names'
  | 'your words';

export type RemovedCounts = Partial<Record<RemovedKind, number>>;

export interface ScrubOptions {
  /** Words to always remove (the owner's own names, a street, an employer…). Case and accents ignored. */
  ownerWords?: readonly string[];
  /** Signed amount in cents, used to tell "sent" from "received" when the text doesn't say. */
  amount?: number;
}

export interface ScrubResult {
  text: string;
  removed: RemovedCounts;
}

/** Shown when nothing safe is left of a description. */
export const FALLBACK_DESCRIPTION = 'Bank transaction';
const MAX_IN = 600;
const MAX_OUT = 80;

/** Letters NFKD doesn't split into a base letter + accent. */
const FOLD: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

/** Lowercase, accents off, apostrophes joined: "Dubé" → "dube", "O'Brien" → "obrien". */
export function foldWord(w: string): string {
  return w
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[ßæœøłđðþı]/g, (c) => FOLD[c])
    .replace(/['’‘`´]/g, '');
}

/**
 * The owner's words as a set of folded single words (2+ letters). "Marie-Claire Dubé" →
 * {marie, claire, dube}. Anything that isn't a letter splits words.
 */
export function ownerWordSet(words: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const entry of words ?? []) {
    for (const part of String(entry).normalize('NFKC').split(/[^\p{L}\p{M}'’‘`´]+/u)) {
      const f = foldWord(part);
      if (f.length >= 2) out.add(f);
    }
  }
  return out;
}

/** Does this word from the text match one of the owner's words? "Zoë's" matches "zoe". */
function isOwnerWord(own: Set<string>, w: string): boolean {
  if (own.has(foldWord(w))) return true;
  return /['’]s$/i.test(w) && own.has(foldWord(w.slice(0, -2)));
}

/** Clean up the owner's list for storage: trimmed, deduped (by folded form), at most 50, each ≤ 60 chars. */
export function cleanOwnerWords(words: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of words) {
    const w = String(raw).normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const k = foldWord(w);
    if (!w || seen.has(k) || ownerWordSet([w]).size === 0) continue;
    seen.add(k);
    out.push(w);
    if (out.length >= 50) break;
  }
  return out;
}

// ------------------------------------------------------------------ patterns

const D = '\\p{Nd}';
/** Card numbers with masking: ****1234, XXXX XXXX XXXX 1234, xxxx-1234, •••• 1234, **** **** 1234. */
const MASKED = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:[xX]{3,}(?!\\p{L})|[*•·]{2,})[\\s-]*)+(?:${D}{1,4}(?!${D}))?`, 'gu');
/** 12–19 digits with optional single separators: a card number. */
const LONG_DIGITS = new RegExp(`(?<!${D})${D}(?:[ .\\-/]?${D}){11,18}(?!${D})`, 'gu');
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const PHONE = new RegExp(`(?<!${D})(?:\\+?1[\\s.-]?)?(?:\\(${D}{3}\\)\\s?|${D}{3}[\\s.-]?)${D}{3}[\\s.-]?${D}{4}(?!${D})`, 'gu');
/** Canadian postal code (A1A 1A1). */
const POSTAL = /(?<![\p{L}\p{N}])[A-Za-z]\p{Nd}[A-Za-z][ -]?\p{Nd}[A-Za-z]\p{Nd}(?![\p{L}\p{N}])/gu;
const STREET_TYPES =
  'street|st|avenue|ave|av|road|rd|boulevard|blvd|drive|dr|lane|ln|court|ct|crescent|cres|crt|way|place|pl|parkway|pkwy|highway|hwy|terrace|terr|trail|trl|circle|cir|square|sq|gate|grove|gr|line|rue|chemin|ch|route|rte|close|row|heights|hts|mews|path';
const ADDRESS = new RegExp(
  `(?<![\\p{L}\\p{N}])${D}{1,6}[A-Za-z]?(?:-${D}{1,6})?(?:\\s+[\\p{L}.'’-]+){1,4}?\\s+(?:${STREET_TYPES})(?![\\p{L}\\p{N}])\\.?(?:\\s+(?:${STREET_TYPES})(?![\\p{L}\\p{N}])\\.?)*(?:\\s+(?:n|s|e|w|ne|nw|se|sw|north|south|east|west|est|ouest|nord|sud)(?![\\p{L}\\p{N}]))?`,
  'giu',
);
const UNIT = /(?<![\p{L}\p{N}])(?:apt|apartment|unit|suite|ste|app|appt)\.?\s*#?\s*[\p{L}\p{N}-]*\p{N}[\p{L}\p{N}-]*/giu;
const PO_BOX = /(?<![\p{L}\p{N}])p\.?\s?o\.?\s?box\s*#?\s*\p{N}*/giu;
/** A keyword then a code: "REF 8X2K", "Conf# AB12CD", "Trace no. 55512", "Auth: XYZ". */
const REF_CODE =
  /(?<![\p{L}\p{N}])(?:ref(?:erence)?|conf(?:irmation)?|trace|auth(?:ori[sz]ation)?|approval|appr|txn|transaction\s+(?:id|no|number))(?:\.|(?![\p{L}]))\s*(?:no\.?|number|num|code|id|#)?\s*[:#.\-]?\s*[\p{L}\p{N}-]{3,}/giu;
/** A token mixing letters with 2+ digits, 5+ long: "CA1MGHTZ9", "AB12CD". */
const MIXED_CODE = /(?<![\p{L}\p{N}])(?=[\p{L}\p{N}]*\p{L})(?=(?:[\p{L}]*\p{N}){2})[\p{L}\p{N}]{5,}(?![\p{L}\p{N}])/gu;
/** Any 4+ digits, with spaces, dots, dashes or slashes between them. */
const DIGITS4 = new RegExp(`(?<!${D})${D}(?:[\\s.\\-/]?${D}){3,}(?!${D})`, 'gu');
/** Store numbers: "#12", "# 1234". Not personal; removed without counting. */
const STORE_NO = /#\s*\p{Nd}{1,6}(?!\p{Nd})/gu;

/** Generic wording banks put in front of the merchant. Removed when something else is left. */
const GENERIC_PREFIX =
  /^(?:(?:point\s+of\s+sale|interac|pos|opos|ipos|visa\s+debit|mastercard\s+debit|debit\s+card|debit|retail|contactless|apple\s+pay|google\s+pay|purchase|payment|pmt|pymt|pre-?authori[sz]ed\s+debit|pad)(?:\s*[-:–]\s*|\s+))+/i;
const PROVINCE = /^(?:ON|QC|BC|AB|MB|SK|NS|NB|NL|PE|PEI|YT|NT|NU)$/;

/** Words that may sit around an e-transfer / transfer without being a name. */
const TRANSFER_WORDS = new Set(
  (
    'interac e etransfer etransfers transfer transfers trf xfer mb mb-transfer emt email money funds sent send sending received receive ' +
    'receiving autodeposit auto deposit deposited deposit from to by for request requested requesting fee fees cancel cancelled canceled ' +
    'reclaim reclaimed returned return stop stopped dr cr debit credit incoming outgoing customer online mobile banking internet ' +
    'web branch atm acct account accounts chequing checking cheque savings saving tfsa rrsp rsp resp fhsa visa mastercard amex ' +
    'american express card credit line of loc loan mortgage investment investments momentum scene scotia scotiabank bank the a my your ' +
    'and in out own between same other ref no number conf confirmation trace id memo message msg note payment pmt pymt paid pay ' +
    'thank you merci refund refunded immediate instant real time rtp wire international'
  ).split(' '),
);
const ACCOUNT_WORDS = new Set(
  'chequing checking savings saving tfsa rrsp rsp resp fhsa visa mastercard amex loan mortgage investment investments loc'.split(' '),
);

// ------------------------------------------------------------------ helpers

function count(removed: RemovedCounts, kind: RemovedKind, n = 1) {
  removed[kind] = (removed[kind] ?? 0) + n;
}

/** Replace every match with a space and count it under `kind` (or not at all if kind is null). */
function strip(text: string, re: RegExp, removed: RemovedCounts, kind: RemovedKind | null): string {
  return text.replace(re, () => {
    if (kind) count(removed, kind);
    return ' ';
  });
}

function letterWords(text: string): string[] {
  return (text.match(/\p{L}[\p{L}\p{M}'’]*/gu) ?? []).map(foldWord).filter(Boolean);
}

function tidy(text: string): string {
  return text
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s*([,;:])\s*(?=[,;:]|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—,;:/*#.|·]+|[\s\-–—,;:/*#|·]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** "TIM HORTONS" → "Tim Hortons", word by word, so "Payroll Deposit NORTHWIND" reads well too. */
function titleCase(text: string): string {
  return text
    .replace(/[\p{L}\p{M}'’&]+/gu, (w) => {
      if (/\p{Ll}/u.test(w) || w.length < 2) return w; // already written nicely
      if (w.includes('&') || !/[AEIOUY]/.test(w)) return w; // A&W, HMV, BC
      return w[0] + w.slice(1).toLowerCase();
    })
    .replace(/\.\p{L}+/gu, (m) => m.toLowerCase()); // domain parts: Amazon.ca, Help.uber.com
}

type Direction = 'in' | 'out' | null;
function direction(text: string, amount?: number): Direction {
  const t = text.toLowerCase();
  if (/\b(?:receiv\w*|autodeposit|auto[\s-]?deposit\w*|deposited|from|incoming|cr|in)\b/.test(t)) return 'in';
  if (/\b(?:sent|send|sending|to|outgoing|dr|out)\b/.test(t)) return 'out';
  if (amount !== undefined && amount !== 0) return amount > 0 ? 'in' : 'out';
  return null;
}

/** True if words other than transfer vocabulary are left: a person's name, most likely. */
function hasName(text: string): boolean {
  return letterWords(text).some((w) => w.length >= 2 && !TRANSFER_WORDS.has(w));
}

const ETRANSFER =
  /(?<![\p{L}])(?:interac\s*)?e[\s-]?(?:transfers?|trf|tfr)(?![\p{L}])|(?<![\p{L}])etransfers?(?![\p{L}])|(?<![\p{L}])email\s+money\s+transfer|(?<![\p{L}])emt(?![\p{L}])|(?<![\p{L}])interac(?![\p{L}])(?!\s*[-–:]?\s*(?:purchase|retail|debit|flash|refund|pos|achat))/iu;
const TRANSFER = /(?<![\p{L}])(?:transfer|transfers|trf|tfr|xfer|wire)(?![\p{L}])/iu;
const PERSON_PAYMENT =
  /(?<![\p{L}])(?:payment|pymt|pmt|paid|send\s+money|sent\s+money|money\s+sent|money\s+received|request\s+money|gift)\s*[-:]?\s*(?:to|from|by)(?![\p{L}])/iu;

// ------------------------------------------------------------------ main

/**
 * Remove identifying details from one bank description and report what was removed.
 * Keeps merchant names ("TIM HORTONS #1234 TORONTO ON" → "Tim Hortons"); replaces anything
 * person-to-person ("Interac e-Transfer sent JOHN SMITH") with "E-transfer sent" /
 * "E-transfer received" / "Transfer out" / "Payment received" so no names are kept.
 */
export function scrubDetailed(raw: unknown, opts: ScrubOptions = {}): ScrubResult {
  const removed: RemovedCounts = {};
  let t = String(raw ?? '')
    .slice(0, MAX_IN)
    .normalize('NFKC') // full-width digits and letters become plain ones
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, ' ') // control, zero-width, bidi overrides
    .replace(/[<>{}`\\]/g, ' ') // never anything that looks like markup
    .replace(/\s+/g, ' ')
    .trim();

  // 1. The owner's own words, before anything else so they are counted as theirs.
  const own = ownerWordSet(opts.ownerWords);
  if (own.size) {
    let hit = false;
    t = t.replace(/\p{L}[\p{L}\p{M}'’]*/gu, (w) => {
      if (isOwnerWord(own, w)) {
        hit = true;
        return ' ';
      }
      return w;
    });
    if (hit) count(removed, 'your words');
  }

  // 2. Contact details and numbers. Order matters: masked and long card numbers before phone
  // numbers, phones and addresses before the generic digit rule.
  t = strip(t, EMAIL, removed, 'emails');
  t = strip(t, MASKED, removed, 'card numbers');
  t = strip(t, LONG_DIGITS, removed, 'card numbers');
  t = strip(t, PHONE, removed, 'phone numbers');
  t = strip(t, POSTAL, removed, 'postal codes');
  t = strip(t, PO_BOX, removed, 'addresses');
  t = strip(t, UNIT, removed, 'addresses');
  t = strip(t, ADDRESS, removed, 'addresses');
  t = strip(t, REF_CODE, removed, 'reference codes');
  t = strip(t, MIXED_CODE, removed, 'reference codes');
  t = strip(t, STORE_NO, removed, null);
  t = strip(t, DIGITS4, removed, 'account or reference numbers');
  t = tidy(t);

  // 3. Person-to-person money: never keep who it was to or from.
  const dir = direction(t, opts.amount);
  if (ETRANSFER.test(t)) {
    if (hasName(t)) count(removed, 'names');
    const low = t.toLowerCase();
    let out: string;
    if (/\bfees?\b/.test(low)) out = 'E-transfer fee';
    else if (/\b(?:cancel\w*|reclaim\w*|return\w*|stop\w*)\b/.test(low)) out = 'E-transfer returned';
    else if (/\brequest\w*\b/.test(low) && !dir) out = 'E-transfer request';
    else out = dir === 'in' ? 'E-transfer received' : dir === 'out' ? 'E-transfer sent' : 'E-transfer';
    return finish(out, removed);
  }
  if (PERSON_PAYMENT.test(t) && !/\b(?:thank\s+you|merci)\b/i.test(t)) {
    const after = t.slice(t.search(PERSON_PAYMENT)).replace(PERSON_PAYMENT, ' ');
    const words = letterWords(after);
    const toAccount = words.length > 0 && words.every((w) => TRANSFER_WORDS.has(w));
    if (!toAccount) {
      if (hasName(after)) count(removed, 'names');
      return finish(dir === 'in' ? 'Payment received' : 'Payment sent', removed);
    }
  }
  if (TRANSFER.test(t)) {
    if (hasName(t)) count(removed, 'names');
    const acct = letterWords(t).find((w) => ACCOUNT_WORDS.has(w));
    const base = dir === 'in' ? 'Transfer in' : dir === 'out' ? 'Transfer out' : 'Transfer';
    return finish(acct ? `${base} (${acct === 'checking' ? 'chequing' : acct})` : base, removed);
  }

  // 4. A merchant: drop the trailing "CITY PROV" and generic "POS PURCHASE" wording.
  let tokens = t.split(' ').filter(Boolean);
  while (tokens.length && /^(?:CA|CAN|CANADA)$/.test(tokens[tokens.length - 1]) && tokens.length > 2) tokens.pop();
  if (tokens.length >= 3 && PROVINCE.test(tokens[tokens.length - 1])) tokens = tokens.slice(0, -2);
  t = tokens.join(' ');
  const noPrefix = t.replace(GENERIC_PREFIX, '');
  if (noPrefix.trim() && noPrefix !== t && /\p{L}/u.test(noPrefix) && !/^(?:to|from|by|thank)\b/i.test(noPrefix)) t = noPrefix;
  return finish(titleCase(tidy(t)), removed);
}

function finish(text: string, removed: RemovedCounts): ScrubResult {
  let out = guardText(text).slice(0, MAX_OUT).trim();
  out = tidy(out);
  if (!/\p{L}/u.test(out)) out = FALLBACK_DESCRIPTION;
  return { text: out, removed };
}

/** Scrubbed description only. See `scrubDetailed`. */
export function scrubDescription(raw: unknown, ownerWords?: readonly string[], amount?: number): string {
  return scrubDetailed(raw, { ownerWords, amount }).text;
}

/**
 * Last line of defence for any text headed for storage: removes emails, masked card numbers
 * and any run of 4+ digits (with separators), and control characters. Idempotent.
 */
export function guardText(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, ' ')
    .replace(EMAIL, ' ')
    .replace(MASKED, ' ')
    .replace(DIGITS4, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * For text the person typed (Add screen payee and note): remove emails, masked card numbers
 * and runs of 7+ digits (card, account and phone numbers) but keep short numbers such as
 * "rent 1500" or "order 2 of 3". Owner words are removed too.
 */
export function guardTyped(text: string, ownerWords?: readonly string[]): string {
  let t = String(text ?? '')
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, ' ')
    .replace(EMAIL, ' ')
    .replace(MASKED, ' ')
    .replace(new RegExp(`(?<!${D})${D}(?:[\\s.\\-/]?${D}){6,}(?!${D})`, 'gu'), ' ');
  const own = ownerWordSet(ownerWords);
  if (own.size) t = t.replace(/\p{L}[\p{L}\p{M}'’]*/gu, (w) => (isOwnerWord(own, w) ? ' ' : w));
  return t.replace(/\s+/g, ' ').trim();
}

/** True if text still holds something a scrub should have taken out (used by tests and guards). */
export function looksIdentifying(text: string): boolean {
  const t = String(text ?? '').normalize('NFKC');
  return new RegExp(`${D}(?:[\\s.\\-/]?${D}){3,}`, 'u').test(t) || /@/.test(t) || /[*xX•]{4,}/.test(t);
}

// ------------------------------------------------------------------ summaries

const ORDER: RemovedKind[] = [
  'card numbers',
  'account or reference numbers',
  'names',
  'your words',
  'emails',
  'phone numbers',
  'addresses',
  'postal codes',
  'reference codes',
];

export function addCounts(into: RemovedCounts, more: RemovedCounts): RemovedCounts {
  for (const [k, n] of Object.entries(more) as [RemovedKind, number][]) count(into, k, n);
  return into;
}

/**
 * "card numbers, 3 names, balances". `rowsWith` counts rows (not matches) per kind, so names
 * read "3 names" = three rows had a name taken out. `columns` are whole columns that were
 * dropped, e.g. "balances".
 */
export function describeRemoved(rowsWith: RemovedCounts, columns: readonly string[] = []): string {
  const parts: string[] = [];
  for (const k of ORDER) {
    const n = rowsWith[k];
    if (!n) continue;
    if (k === 'names') parts.push(`${n} ${n === 1 ? 'name' : 'names'}`);
    else if (k === 'your words') parts.push(`your words (${n} ${n === 1 ? 'row' : 'rows'})`);
    else parts.push(k);
  }
  for (const c of columns) if (!parts.includes(c)) parts.push(c);
  return parts.join(', ');
}
