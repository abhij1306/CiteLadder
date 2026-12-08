import { z } from 'zod';

export const META_SUGGESTION_RULES = [
  'technical.title_present',
  'technical.title_length',
  'technical.meta_description_present',
  'technical.meta_description_length',
] as const;
export const metaSuggestionRuleSchema = z.enum(META_SUGGESTION_RULES);
export type MetaSuggestionRule = z.infer<typeof metaSuggestionRuleSchema>;

export const META_SUGGESTION_BATCH_MAX = 50;

export const metaSuggestionFieldSchema = z.enum(['title', 'meta_description']);
export type MetaSuggestionField = z.infer<typeof metaSuggestionFieldSchema>;

export function metaSuggestionField(rule: MetaSuggestionRule): MetaSuggestionField {
  return rule.startsWith('technical.title_') ? 'title' : 'meta_description';
}

export const isMetaSuggestionRule = (ruleId: string): ruleId is MetaSuggestionRule =>
  metaSuggestionRuleSchema.safeParse(ruleId).success;

export const metaSuggestionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), requested_at: z.string() }),
  z.object({
    status: z.literal('ready'),
    text: z.string().min(1),
    generated_at: z.string(),
    model: z.string(),
  }),
  z.object({ status: z.literal('failed'), error_code: z.string().min(1) }),
]);
export type MetaSuggestion = z.infer<typeof metaSuggestionSchema>;

export const metaSuggestionRowSchema = z.object({
  site_url_id: z.uuid(),
  current: z.string().nullable(),
  suggestion: metaSuggestionSchema.nullable(),
});
export type MetaSuggestionRow = z.infer<typeof metaSuggestionRowSchema>;

export const metaSuggestionsSchema = z.object({
  crawl_id: z.uuid(),
  rule_id: metaSuggestionRuleSchema,
  field: metaSuggestionFieldSchema,
  items: z.array(metaSuggestionRowSchema),
});
export type MetaSuggestions = z.infer<typeof metaSuggestionsSchema>;

export const metaSuggestionRequestResponseSchema = z.object({
  rule_id: metaSuggestionRuleSchema,
  queued_count: z.int().nonnegative(),
  remaining_count: z.int().nonnegative(),
});
export type MetaSuggestionRequestResponse = z.infer<typeof metaSuggestionRequestResponseSchema>;
