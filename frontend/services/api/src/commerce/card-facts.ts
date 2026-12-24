import { auditPolicy } from '../audits/config.ts';
import { INT4_MAX } from '../search-intelligence/normalization.ts';

const policy = auditPolicy.commerce_shelf;

export type ObservedRating = { rating: number | null; reviews: number | null };
export const NO_RATING: ObservedRating = { rating: null, reviews: null };

const LINK = /\[([^\]]{0,512})\]\([^)]{0,2048}\)/gu;
const BARE_LINK = /https?:\/\/\S+/giu;
const RATING = /(?<![\d.,])(\d(?:\.\d{1,2})?)\s*(?:\/\s*5|out of 5)(?![\d.])/giu;
const HAS_RATING = new RegExp(RATING.source, 'iu');
const REVIEWS = /(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\s+(?:reviews?|ratings?)\b/giu;
const PRICE = String.raw`(?:[$£€₹¥]|AUD|USD|CAD|NZD|GBP|EUR|INR)\s*\d[\d.,]*`;
const CARD_META = new RegExp(String.raw`\s[—/]\s${PRICE}\s*(?::|·|/)\s*(\S.*)$`, 'u');
const OTHERS = /(?<!\s)\s*\+\s*others?$/iu;

const plain = (text: string) => text.replace(LINK, '$1').replace(BARE_LINK, ' ');

export const RATING_SCALE = policy.rating_max;

export const reviewCount = (count: number | null): number | null =>
  count !== null && Number.isInteger(count) && count >= 0 && count <= INT4_MAX ? count : null;

const PRICE_CEILING = 1e12;
export const storedPrice = (price: number | null): string | null =>
  price !== null && price < PRICE_CEILING ? price.toFixed(2) : null;

export function cardRating(value: unknown): number | null {
  const rating = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(rating) && rating >= 0 && rating <= policy.rating_max
    ? Math.round(rating * 100) / 100
    : null;
}

function qualified(text: string, index: number) {
  const before = text.slice(Math.max(0, index - 16), index).toLowerCase();
  return policy.count_qualifiers.some((token) => before.endsWith(token));
}

export function observedRating(span: string): ObservedRating {
  const text = plain(span);
  const ratings = [...text.matchAll(RATING)];
  const [only] = ratings;
  if (ratings.length !== 1 || !only?.[1]) return NO_RATING;
  const rating = cardRating(Number(only[1]));
  if (rating === null) return NO_RATING;
  const counts = [...text.matchAll(REVIEWS)];
  const [count] = counts;
  const reviews =
    counts.length === 1 && count?.[1] && !qualified(text, count.index)
      ? Number(count[1].replaceAll(',', ''))
      : null;
  return { rating, reviews: reviewCount(reviews) };
}

export function storeName(raw: string | null | undefined): string {
  const name = plain(raw ?? '')
    .replace(OTHERS, '')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  if (!name || name.length > policy.seller_name_max_chars) return '';
  if (name.split(' ').length > policy.seller_name_max_words) return '';
  if (/[.!?:;]$|^[^\p{L}\p{N}]/u.test(name) || HAS_RATING.test(name)) return '';
  return /\breviews?\b|\bratings?\b/iu.test(name) ? '' : name;
}

function sellerName(raw: string | null | undefined): string {
  const name = storeName(raw);
  return /^\p{Lu}/u.test(name) ? name : '';
}

export function cardSeller(span: string): string {
  const meta = CARD_META.exec(span.replace(LINK, '$1'))?.[1] ?? '';
  const [first = ''] = meta.split(/\s·\s|\s\/\s/u);
  return sellerName(first);
}
