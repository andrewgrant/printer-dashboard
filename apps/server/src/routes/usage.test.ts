import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { openDb, Repo } from '../db.js';
import { printersRoutes } from './printers.js';
import { Poller } from '../poller.js';
import { DEFAULT_ADAPTER_OPTS } from '../types.js';

vi.mock('../adapters/index.js', () => ({ detectAdapters: vi.fn(async () => ['snmp']), runAdapters: vi.fn() }));

const DAY = 86400000;
const at = (iso: string) => Date.parse(iso);

describe('page usage summary', () => {
  let db: ReturnType<typeof openDb>;
  let repo: Repo;
  let app: FastifyInstance;
  const reading = (printerId: string, takenAt: number, pageCount: number | null, pageCountMono: number | null = null) =>
    repo.insertSnapshot(printerId, { takenAt, status: 'online', pageCount, pageCountMono, pageCountColor: null,
      supplies: [], statusMessage: null, sources: ['snmp'] });

  beforeEach(() => {
    db = openDb(':memory:');
    repo = new Repo(db);
    app = Fastify();
    const poller = new Poller({ repo, opts: DEFAULT_ADAPTER_OPTS, pollIntervalMs: 60000, discoveryIntervalMs: 300000,
      runAdapters: async () => { throw new Error('unused'); }, discover: async () => [],
      logger: { info() {}, warn() {}, error() {} } });
    printersRoutes(app, { repo, poller, opts: DEFAULT_ADAPTER_OPTS });
    for (const [index, id] of ['p1', 'p2', 'empty'].entries()) {
      repo.insertPrinter({ id, ip: `10.0.0.${index + 1}`, name: id, model: 'Model', community: 'public', source: 'manual', adapters: ['snmp'] });
    }
  });
  afterEach(async () => { await app.close(); db.close(); });
  const request = (payload: unknown) => app.inject({ method: 'POST', url: '/api/printers/usage', payload: payload as object });

  it('totals increases, counts resets, skips nulls and respects the window', async () => {
    reading('p1', at('2026-05-01T12:00:00Z'), 100, 40);
    reading('p1', at('2026-05-02T12:00:00Z'), 110, null); // mono missing: skipped, not a reset
    reading('p1', at('2026-05-03T12:00:00Z'), 5, 45);     // total reset
    reading('p1', at('2026-05-04T12:00:00Z'), 25, 50);
    reading('p1', at('2026-06-01T12:00:00Z'), 999, 999);  // outside the window
    reading('p2', at('2026-05-02T12:00:00Z'), 7);
    const response = await request({ printerIds: ['p1', 'p2', 'empty', 'p1'], from: at('2026-05-01T00:00:00Z'), to: at('2026-06-01T00:00:00Z') });
    expect(response.statusCode).toBe(200);
    const [p1, p2, empty] = response.json().printers;
    expect(p1.counters.pageCount).toEqual({ pages: 30, resets: 1, observations: 4,
      firstAt: at('2026-05-01T12:00:00Z'), lastAt: at('2026-05-04T12:00:00Z') });
    expect(p1.counters.pageCountMono).toMatchObject({ pages: 10, resets: 0, observations: 3 });
    expect(p1.counters.pageCountColor).toMatchObject({ pages: null, observations: 0, firstAt: null });
    expect(p2.counters.pageCount).toMatchObject({ pages: null, observations: 1 });
    expect(empty.counters.pageCount).toMatchObject({ pages: null, observations: 0 });
  });

  it('matches a reading-by-reading sum over many readings', async () => {
    let value = 1000;
    let expected = 0;
    db.transaction(() => {
      for (let i = 0; i < 5000; i++) {
        const step = i > 0 && i % 97 === 0 ? 3 : 0;
        value += step;
        expected += step;
        reading('p1', i * 60000, value);
      }
    })();
    const body = (await request({ printerIds: ['p1'] })).json();
    expect(body.printers[0].counters.pageCount).toMatchObject({ pages: expected, resets: 0, observations: 5000 });
  });

  it('buckets by local day and month, including quiet periods', async () => {
    // 03:00 UTC on May 2 is still May 1 in New York.
    reading('p1', at('2026-04-30T15:00:00Z'), 0);
    reading('p1', at('2026-05-02T03:00:00Z'), 4);
    reading('p1', at('2026-05-03T15:00:00Z'), 4);
    reading('p1', at('2026-05-04T15:00:00Z'), 9);
    const day = (await request({ printerIds: ['p1'], bucket: 'day', timeZone: 'America/New_York' })).json();
    expect(day.printers[0].counters.pageCount.periods).toEqual([
      { period: '2026-04-30', pages: 0, resets: 0 },
      { period: '2026-05-01', pages: 4, resets: 0 },
      { period: '2026-05-02', pages: 0, resets: 0 },
      { period: '2026-05-03', pages: 0, resets: 0 },
      { period: '2026-05-04', pages: 5, resets: 0 },
    ]);
    const utc = (await request({ printerIds: ['p1'], bucket: 'day' })).json();
    expect(utc.printers[0].counters.pageCount.periods[2]).toEqual({ period: '2026-05-02', pages: 4, resets: 0 });
    const month = (await request({ printerIds: ['p1'], bucket: 'month', timeZone: 'America/New_York' })).json();
    expect(month.printers[0].counters.pageCount.periods).toEqual([
      { period: '2026-04', pages: 0, resets: 0 },
      { period: '2026-05', pages: 9, resets: 0 },
    ]);
  });

  it('covers a long window across a DST change without gaps', async () => {
    const start = at('2026-01-01T17:00:00Z');
    for (let d = 0; d < 365; d++) reading('p1', start + d * DAY, d);
    const body = (await request({ printerIds: ['p1'], bucket: 'day', timeZone: 'America/Los_Angeles' })).json();
    const periods = body.printers[0].counters.pageCount.periods;
    expect(periods).toHaveLength(365);
    expect(periods[0].period).toBe('2026-01-01');
    expect(periods.at(-1).period).toBe('2026-12-31');
    expect(periods.slice(1).every((p: { pages: number }) => p.pages === 1)).toBe(true);
  });

  it('rejects bad input and unknown printers', async () => {
    expect((await request({ printerIds: [] })).statusCode).toBe(400);
    expect((await request({ printerIds: ['p1'], bucket: 'week' })).statusCode).toBe(400);
    expect((await request({ printerIds: ['p1'], timeZone: 'Mars/Olympus' })).statusCode).toBe(400);
    expect((await request({ printerIds: ['p1'], from: 5, to: 5 })).statusCode).toBe(400);
    expect((await request({ printerIds: ['p1'], extra: 1 })).statusCode).toBe(400);
    const missing = await request({ printerIds: ['p1', 'nope'] });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().missingPrinterIds).toEqual(['nope']);
  });
});
