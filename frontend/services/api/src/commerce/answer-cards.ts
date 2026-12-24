import { z } from 'zod';

import { lenient, list } from '../lenient-fields.ts';
import { INT4_MAX } from '../search-intelligence/normalization.ts';
import type { ShoppingResult } from '../search-surfaces/scraper-parsing.ts';
import { cardRating, storeName } from './card-facts.ts';

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const googleCardSchema = z.object({
  title: z.string().trim().min(1),
  store: lenient(text),
  position: lenient((value) =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= INT4_MAX
      ? value
      : null,
  ),
  price: lenient((value) => {
    const parsed = z
      .object({ value: z.number().nonnegative(), currency: z.string() })
      .safeParse(value);
    return parsed.success ? parsed.data : null;
  }),
  rating: lenient(cardRating),
  productDocid: lenient(text),
});

export function answerProductCards(products: unknown): ShoppingResult[] {
  return list(products).flatMap((value, index): ShoppingResult[] => {
    const parsed = googleCardSchema.safeParse(value);
    if (!parsed.success) return [];
    const card = parsed.data;
    const currency = card.price?.currency.trim().toUpperCase() ?? '';
    return [
      {
        position: card.position ?? index + 1,
        title: card.title,
        tag: null,
        price: card.price?.value ?? null,
        currency: /^[A-Z]{3}$/u.test(currency) ? currency : '',
        merchant_name: storeName(card.store) || null,
        url: '',
        domain: '',
        external_product_id: card.productDocid || null,
        image_url: null,
        rating: card.rating,
        reviews: null,
      },
    ];
  });
}
