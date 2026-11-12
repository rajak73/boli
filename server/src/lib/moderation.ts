// Text moderation: stop deals moving off-platform and filter abuse.
// Used for buyer chat (rewrites the text) and for seller-written text (reject or rewrite).
import { badRequest } from './util.ts';

/** Zero-width and formatting characters people use to slip numbers past filters. */
const INVISIBLE = /[­​-‏⁠-⁤﻿]/g;
/** Indic (Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam) and full-width digits. */
const OTHER_DIGITS = /[०-९০-৯੦-੯૦-૯୦-୯௦-௯౦-౯೦-೯൦-൯０-９]/g;

/** Same length as the input (every replaced character is one UTF-16 unit), so match offsets stay valid. */
function asciiDigits(s: string) {
  return s.replace(OTHER_DIGITS, (c) => {
    const code = c.charCodeAt(0);
    return String(code >= 0xff10 ? code - 0xff10 : (code & 0xf) - 6);
  });
}

/** A run of 10+ digits with up to three separator characters between digits. */
const DIGIT_RUN = /(?:\+\s*)?\d(?:[\s.\-()/\\_*,|]{0,3}\d){9,13}/g;
const URL_WITH_SCHEME = /\b(?:https?:\/\/|www\.)\S+/gi;
// "bit.ly/x", "example.com", "shop (dot) in". A plain dot must touch both sides, so "Mint. In box" is fine.
const BARE_DOMAIN =
  /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*(?:\.|\s*\(dot\)\s*|\s*\[dot\]\s*)(?:com|in|net|org|co|io|me|ly|gl|gg|link|xyz|app|shop|store|site|online|info|biz|tk|to|cc|club|live|page|ai)\b(?:\/\S*)?/gi;
// "x@y", "x@ y", "x @ y", "x(at)y", "x [at] y" - but not "nice @rohan", which is a mention.
const UPI_OR_EMAIL = /[\w.+-]{2,}(?:@\s*|\s+@\s+|\s*[([{]\s*at\s*[)\]}]\s*)[a-z][a-z0-9.-]+/gi;
const OFF_PLATFORM = /\b(whats\s?app|wa\.me|gpay|google\s?pay|phonepe|paytm|bhim|telegram|dm me|call me|text me)\b/gi;

// Small starter list (English + Hinglish). Extend from real moderation data.
const ABUSE = [
  'fuck', 'bitch', 'bastard', 'asshole', 'chutiya', 'madarchod', 'bhenchod', 'behenchod', 'mc', 'bc',
  'gandu', 'randi', 'harami', 'kutta', 'kamina',
];
const ABUSE_RE = new RegExp(`\\b(${ABUSE.join('|')})\\b`, 'gi');

/** Is this digit string an Indian mobile number (optionally with a 91 / 0 prefix)? */
function isIndianMobile(digits: string) {
  let d = digits;
  if (d.length === 14 && d.startsWith('0091')) d = d.slice(4);
  else if (d.length === 13 && d.startsWith('091')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d);
}

/** Replaces matches found on the digit-normalised copy, keeping the original text elsewhere. */
function replaceOn(text: string, re: RegExp, replacement: string, accept: (m: string) => boolean = () => true) {
  const norm = asciiDigits(text);
  let out = '';
  let last = 0;
  for (const m of norm.matchAll(re)) {
    if (!accept(m[0])) continue;
    out += text.slice(last, m.index) + replacement;
    last = m.index + m[0].length;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** Removes phone numbers, UPI IDs / emails and links. */
export function hideContactInfo(raw: string): string {
  let text = raw.replace(INVISIBLE, '');
  text = replaceOn(text, URL_WITH_SCHEME, '[link removed]');
  text = replaceOn(text, BARE_DOMAIN, '[link removed]');
  text = replaceOn(text, DIGIT_RUN, '[hidden]', (m) => isIndianMobile(m.replace(/\D/g, '')));
  text = replaceOn(text, UPI_OR_EMAIL, '[hidden]');
  return text;
}

export interface ModerationResult {
  text: string;
  flagged: boolean;
}

/** Cleans free text: contact details, off-platform nudges and abuse. */
export function moderateText(raw: string, maxLength: number): ModerationResult {
  const base = raw.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
  const text = hideContactInfo(base)
    .replace(OFF_PLATFORM, '[keep deals on Boli]')
    .replace(ABUSE_RE, (m) => '*'.repeat(m.length));
  return { text, flagged: text !== base };
}

export function moderateChat(raw: string): ModerationResult {
  return moderateText(raw, 200);
}

/** True when the text carries a phone number, UPI ID/email, link or an off-platform nudge. */
export function containsContactInfo(raw: string): boolean {
  const text = raw.replace(INVISIBLE, '');
  OFF_PLATFORM.lastIndex = 0;
  return hideContactInfo(text) !== text || OFF_PLATFORM.test(text);
}

/** For seller-written fields (titles, descriptions, store name, bio): reject instead of rewriting. */
export function assertNoContactInfo(raw: string | null | undefined, field: string) {
  if (raw && containsContactInfo(raw)) {
    throw badRequest('CONTACT_INFO', `Remove phone numbers, UPI IDs, links and app names from the ${field}. Keep deals on Boli.`);
  }
}

/** Handles are public: no phone numbers hiding in them. */
export function handleLooksLikePhone(handle: string): boolean {
  return /\d{7,}/.test(asciiDigits(handle));
}
