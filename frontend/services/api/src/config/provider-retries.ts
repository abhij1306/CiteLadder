type RetryBounds = Readonly<{
  attempts: number;
  base_delay_ms: number;
  max_delay_ms: number;
  within_ms: number;
}>;

export const providerRetries = {
  answer_save: { attempts: 6, base_delay_ms: 1000, max_delay_ms: 15_000, within_ms: 60_000 },
  research: { attempts: 3, base_delay_ms: 500, max_delay_ms: 5000, within_ms: 10_000 },
  web_evidence: { attempts: 3, base_delay_ms: 500, max_delay_ms: 5000, within_ms: 20_000 },
  store_page: { attempts: 3, base_delay_ms: 1000, max_delay_ms: 10_000, within_ms: 30_000 },
  mail: { attempts: 3, base_delay_ms: 250, max_delay_ms: 2000, within_ms: 10_000 },
} as const satisfies Record<string, RetryBounds>;
