export const appPolicy = {
  version: '1.0.0',
  maxResultBytes: 1_000_000,
  requestTimeoutMs: 30_000,
  linkTimeoutMs: 3_000,
  rows: { brands: 3, sources: 5, issues: 3 },
} as const;
