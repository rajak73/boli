// Plain-sentence validation messages (round 3, contract: the central zod error map).
//
// zod's default messages are developer text ("Too small: expected string to have >=3 characters",
// "Invalid string: must match pattern /^\d{6}$/"). This error map turns every rule that has no message of its
// own into a sentence a buyer or seller can act on, naming the field: "Name must be at least 2 characters.",
// "Enter a valid pincode.", "Start price must be at least ₹1.". A message written on the schema itself
// (`.min(3, 'Enter the UTR')`) always wins: the map is only zod's last resort before its locale.
//
// The HTTP error handler and the socket acks still answer "<path>: <message>"; the web strips the path when the
// message is a sentence (web/src/lib/api.ts validationMessage), so people see just the sentence.
//
// Installed once for the process by importing this module (app.ts does).
import { z } from 'zod';
import { rupees } from './util.ts';

type PathKey = PropertyKey;

/** Words that keep their capitals (or read better) in a field label. */
const FIELD_WORDS: Record<string, string> = {
  upi: 'UPI',
  id: 'ID',
  ids: 'IDs',
  ifsc: 'IFSC',
  otp: 'OTP',
  url: 'link',
  urls: 'links',
  gst: 'GST',
  gstin: 'GSTIN',
  pan: 'PAN',
  utr: 'UTR',
  bps: 'basis points',
};

/** The field a path points at: its last named segment (array indexes are skipped). */
function fieldKey(path: readonly PathKey[] | undefined): string {
  if (!path) return '';
  for (let i = path.length - 1; i >= 0; i--) {
    const seg = path[i];
    if (typeof seg === 'string' && seg && !/^\d+$/.test(seg)) return seg;
  }
  return '';
}

/** "startPricePaise" -> "Start price", "address.pincode" -> "Pincode", "upiId" -> "UPI ID". "" when unnamed. */
export function fieldLabel(path: readonly PathKey[] | undefined): string {
  const words = fieldKey(path)
    .replace(/_?[Pp]aise$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .split(' ')
    .filter(Boolean)
    .map((w) => FIELD_WORDS[w] ?? w);
  const s = words.join(' ');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/** Money fields are named ...Paise (or ..._paise): their limits read as rupees. */
const isMoney = (path: readonly PathKey[] | undefined) => /[Pp]aise$/.test(fieldKey(path));

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

interface RawIssue {
  code?: string;
  path?: PathKey[];
  input?: unknown;
  expected?: string;
  origin?: string;
  format?: string;
  minimum?: number | bigint | Date;
  maximum?: number | bigint | Date;
  inclusive?: boolean;
  divisor?: number | bigint;
  values?: unknown[];
  keys?: string[];
}

/**
 * The sentence for one zod issue, or undefined to fall back to zod's own message. Exported for tests and for
 * code that builds messages outside a parse.
 */
export function plainMessage(iss: RawIssue): string | undefined {
  const label = fieldLabel(iss.path);
  /** Sentence start ("Pincode", "UPI ID", "This value"). */
  const L = label || 'This value';
  /** Mid-sentence ("pincode", "UPI ID", "value"): an acronym keeps its capitals. */
  const l = label ? (/^[A-Z]{2}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1)) : 'value';
  const money = isMoney(iss.path);
  const num = (v: unknown) => {
    if (typeof v === 'bigint') return v.toLocaleString('en-IN');
    if (typeof v !== 'number') return String(v);
    return money && Number.isSafeInteger(v) ? rupees(v) : v.toLocaleString('en-IN');
  };

  switch (iss.code) {
    case 'invalid_type': {
      if (iss.input === undefined || iss.input === null) {
        if (!label && iss.expected === 'object') return 'Some details are missing. Please check the form and try again.';
        return `${L} is required.`;
      }
      switch (iss.expected) {
        case 'int':
          return typeof iss.input === 'number' && Number.isFinite(iss.input) ? `${L} must be a whole number.` : `${L} must be a number.`;
        case 'number':
        case 'bigint':
          return `${L} must be a number.`;
        case 'string':
          return `${L} must be text.`;
        case 'boolean':
          return `${L} must be yes or no.`;
        case 'array':
          return `${L} must be a list.`;
        case 'date':
          return `${L} must be a date.`;
        default:
          return `Please check the ${l}.`;
      }
    }
    case 'too_small': {
      const min = iss.minimum;
      if (iss.origin === 'string' && typeof min === 'number') {
        return min <= 1 ? `${L} is required.` : `${L} must be at least ${count(min, 'character')}.`;
      }
      if ((iss.origin === 'number' || iss.origin === 'int' || iss.origin === 'bigint') && min !== undefined) {
        return iss.inclusive === false ? `${L} must be more than ${num(min)}.` : `${L} must be at least ${num(min)}.`;
      }
      if ((iss.origin === 'array' || iss.origin === 'set') && typeof min === 'number') {
        return `${L} needs at least ${count(min, 'item')}.`;
      }
      if (iss.origin === 'date') return `${L} is too early.`;
      return `${L} is too short.`;
    }
    case 'too_big': {
      const max = iss.maximum;
      if (iss.origin === 'string' && typeof max === 'number') return `${L} can be at most ${count(max, 'character')}.`;
      if (iss.origin === 'int' && typeof max === 'number' && max >= Number.MAX_SAFE_INTEGER) return `${L} is too large.`;
      if ((iss.origin === 'number' || iss.origin === 'int' || iss.origin === 'bigint') && max !== undefined) {
        return iss.inclusive === false ? `${L} must be less than ${num(max)}.` : `${L} can be at most ${num(max)}.`;
      }
      if ((iss.origin === 'array' || iss.origin === 'set') && typeof max === 'number') return `${L} can have at most ${count(max, 'item')}.`;
      if (iss.origin === 'date') return `${L} is too late.`;
      return `${L} is too long.`;
    }
    case 'invalid_format': {
      switch (iss.format) {
        case 'email':
          return 'Enter a valid email address.';
        case 'url':
          return 'Enter a valid link.';
        case 'uuid':
        case 'guid':
        case 'cuid':
        case 'cuid2':
        case 'ulid':
        case 'nanoid':
          return label ? `${L} is not a valid ID.` : 'That ID is not valid.';
        default:
          return label ? `Enter a valid ${l}.` : 'This value is not in the right format.';
      }
    }
    case 'invalid_value': {
      const values = (iss.values ?? []).map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
      if (values.length === 1) return `${L} must be "${values[0]}".`;
      if (values.length && values.length <= 6) return `${L} must be one of: ${values.join(', ')}.`;
      return `Choose a valid ${l}.`;
    }
    case 'not_multiple_of':
      return `${L} must be a multiple of ${num(iss.divisor)}.`;
    case 'unrecognized_keys': {
      const keys = iss.keys ?? [];
      return keys.length === 1 ? `Unknown field: ${keys[0]}.` : `Unknown fields: ${keys.join(', ')}.`;
    }
    case 'invalid_union':
    case 'invalid_key':
    case 'invalid_element':
    case 'custom':
      return `Please check the ${l}.`;
    default:
      return undefined;
  }
}

let installed = false;

/** Makes plainMessage zod's process-wide error map (idempotent). Schema-level messages still win. */
export function installPlainZodMessages() {
  if (installed) return;
  installed = true;
  z.config({ customError: (iss) => plainMessage(iss as unknown as RawIssue) });
}

installPlainZodMessages();
