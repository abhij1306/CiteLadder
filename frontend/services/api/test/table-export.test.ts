import { describe, expect, it } from 'vitest';

import { csvDownload } from '../src/http/table-export.ts';
import { setLogSink } from '../src/logging.ts';

describe('streamed CSV download', () => {
  it('writes the header and each batch as the client reads', async () => {
    async function* batches() {
      yield [{ url: 'https://a.example/', hits: 2 }];
      yield [
        { url: '=cmd()', hits: null },
        { url: 'Pro costs $59, "monthly"\nbilled', hits: 1 },
      ];
    }
    const response = csvDownload('pages.csv', ['url', 'hits'], batches());

    expect(response.headers.get('content-disposition')).toBe('attachment; filename="pages.csv"');
    expect(await response.text()).toBe(
      "url,hits\r\nhttps://a.example/,2\r\n'=cmd(),\r\n" +
        '"Pro costs $59, ""monthly""\nbilled",1\r\n',
    );
  });

  it('defuses a formula that follows a separator inside a cell', async () => {
    const rows = ['a;=1+1', 'a\t @cmd', 'a\n=1+1', 'a - b = c'];
    const response = csvDownload('pages.csv', ['v'], [rows.map((v) => ({ v }))]);
    expect(await response.text()).toBe(
      "v\r\na;'=1+1\r\na\t '@cmd\r\n\"a\n'=1+1\"\r\na - b = c\r\n",
    );
  });

  it('defuses a formula behind quotes, spaces or a list mark, and leaves other text as it is', async () => {
    const rows = ['x;"=1+1;', 'x; "" @a', 'a\n- 1+1', 'well-known; e-mail = ok', '"-5" tips'];
    const response = csvDownload('pages.csv', ['v'], [rows.map((v) => ({ v }))]);
    expect((await response.text()).split('\r\n').slice(1, -1)).toEqual([
      '"x;""\'=1+1;"',
      '"x; """" \'@a"',
      '"a\n\'- 1+1"',
      'well-known; e-mail = ok',
      '"""-5"" tips"',
    ]);
  });

  it('escapes long runs of separators in time that grows with their length', async () => {
    const run = '\t'.repeat(500_000);
    const response = csvDownload('pages.csv', ['v'], [[{ v: `/${run}x` }, { v: `/${run}=1` }]]);
    expect((await response.text()) === `v\r\n/${run}x\r\n/${run}'=1\r\n`).toBe(true);
  });

  it('ends the download and logs the export when a later batch fails', async () => {
    async function* batches() {
      yield [{ url: 'https://a.example/' }];
      throw new Error('connection reset');
    }
    const records: Record<string, unknown>[] = [];
    const restore = setLogSink((line) => records.push(JSON.parse(line) as Record<string, unknown>));
    try {
      const response = csvDownload('pages.csv', ['url'], batches());
      await expect(response.text()).rejects.toThrow('connection reset');
    } finally {
      setLogSink(restore);
    }

    expect(records).toMatchObject([
      {
        event: 'table_export_failed',
        severity: 'ERROR',
        filename: 'pages.csv',
        exception: 'Error: connection reset',
      },
    ]);
  });
});
