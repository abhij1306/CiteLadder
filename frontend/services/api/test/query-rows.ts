import type { Database } from '../src/db/database.ts';

export function recordingRows(db: Database) {
  const rows: object[] = [];
  const recorded = db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: ({ result }) => {
      rows.push(...result.rows);
      return Promise.resolve(result);
    },
  });
  return { db: recorded, reads: (column: string) => rows.filter((row) => column in row).length };
}
