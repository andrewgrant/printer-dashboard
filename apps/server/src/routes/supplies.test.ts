import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { openDb, Repo } from '../db.js';
import { printersRoutes } from './printers.js';
import { Poller } from '../poller.js';
import { DEFAULT_ADAPTER_OPTS, type Supply } from '../types.js';

vi.mock('../adapters/index.js', () => ({ detectAdapters: vi.fn(async () => ['snmp']), runAdapters: vi.fn() }));

const at = (iso: string) => Date.parse(iso);
const ink = (label: string, levelPercent: number | null): Supply => ({ label, colorant: label.toLowerCase(), levelPercent, state: 'ok' });

describe('supply summary', () => {
  let db: ReturnType<typeof openDb>;
  let repo: Repo;
  let app: FastifyInstance;
  const reading = (printerId: string, takenAt: number, supplies: unknown[]) =>
    repo.insertSnapshot(printerId, { takenAt, status: 'online', supplies: supplies as Supply[], sources: ['snmp'] });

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
  const change = (printerId: string, supplyKey: string, iso: string, pageCountAtChange: number | null) =>
    repo.insertSupplyChanges(printerId, [{ supplyKey, changedAt: at(iso), pageCountAtChange, levelBefore: 5, levelAfter: 100 }]);
  const request = (payload: unknown) => app.inject({ method: 'POST', url: '/api/printers/supplies', payload: payload as object });

  it('reports first, latest and lowest levels, skips invalid entries and respects the window', async () => {
    const from = at('2026-05-01T00:00:00Z');
    const to = at('2026-06-01T00:00:00Z');
    reading('p1', from - 1, [ink('Black', 1)]);             // before the window
    reading('p1', from, [ink('Black', 50), ink('Cyan', null), { colorant: 'x', levelPercent: 9 }, ink('', 9), null]);
    reading('p1', from + 1000, [ink('Black', 10)]);
    reading('p1', from + 2000, [ink('Black', 90), ink('Cyan', 70)]);
    reading('p1', from + 3000, [ink('Black', 90), ink('Cyan', 70)]);
    reading('p1', from + 4000, [ink('Black', 80)]);
    reading('p1', from + 5000, []);                          // offline: not a reading
    reading('p1', to, [ink('Black', 2)]);                    // to is exclusive
    const response = await request({ printerIds: ['p1', 'empty', 'p1'], from, to });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ from, to, bucket: 'none', timeZone: 'UTC' });
    const [p1, empty] = response.json().printers;
    expect(p1).toEqual({
      printerId: 'p1', name: 'p1', model: 'Model', archivedAt: null,
      observations: 5, firstAt: from, lastAt: from + 4000,
      supplies: [
        { label: 'Black', colorant: 'black', firstPercent: 50, latestPercent: 80, lowestPercent: 10, readingAt: from + 4000 },
        { label: 'Cyan', colorant: 'cyan', firstPercent: 70, latestPercent: 70, lowestPercent: 70, readingAt: from + 3000 },
      ],
      changes: [],
    });
    expect(empty).toMatchObject({ observations: 0, firstAt: null, lastAt: null, supplies: [], changes: [] });
  });

  it('carries levels into quiet periods using New York day boundaries', async () => {
    // 03:00 UTC on May 2 is still May 1 in New York; 04:00 UTC is May 2.
    reading('p1', at('2026-04-30T15:00:00Z'), [ink('Black', 60)]);
    reading('p1', at('2026-05-02T03:00:00Z'), [ink('Black', 60)]);
    reading('p1', at('2026-05-02T03:59:59.999Z'), [ink('Black', 55)]);
    reading('p1', at('2026-05-04T04:00:00Z'), [ink('Black', 40), ink('Cyan', 99)]);
    reading('p1', at('2026-05-04T05:00:00Z'), [ink('Black', 45), ink('Cyan', 99)]);
    const day = (await request({ printerIds: ['p1'], bucket: 'day', timeZone: 'America/New_York' })).json();
    const [black, cyan] = day.printers[0].supplies;
    expect(black.periods).toEqual([
      { period: '2026-04-30', lastPercent: 60, minPercent: 60 },
      { period: '2026-05-01', lastPercent: 55, minPercent: 55 },
      { period: '2026-05-02', lastPercent: 55, minPercent: 55 },
      { period: '2026-05-03', lastPercent: 55, minPercent: 55 },
      { period: '2026-05-04', lastPercent: 45, minPercent: 40 },
    ]);
    expect(cyan.periods).toHaveLength(5);
    expect(cyan.periods[3]).toEqual({ period: '2026-05-03', lastPercent: null, minPercent: null });
    expect(cyan.periods[4]).toEqual({ period: '2026-05-04', lastPercent: 99, minPercent: 99 });
    const month = (await request({ printerIds: ['p1'], bucket: 'month', timeZone: 'America/New_York' })).json();
    expect(month.printers[0].supplies[0].periods).toEqual([
      { period: '2026-04', lastPercent: 60, minPercent: 60 },
      { period: '2026-05', lastPercent: 45, minPercent: 40 },
    ]);
  });

  it('has one period per day across DST changes', async () => {
    const start = at('2026-01-01T17:00:00Z');
    for (let d = 0; d < 365; d++) reading('p1', start + d * 86400000, [ink('Black', 50)]);
    const body = (await request({ printerIds: ['p1'], bucket: 'day', timeZone: 'America/Los_Angeles' })).json();
    const periods = body.printers[0].supplies[0].periods;
    expect(new Set(periods.map((p: { period: string }) => p.period)).size).toBe(365);
    expect(periods).toHaveLength(365);
    expect(periods.at(-1).period).toBe('2026-12-31');
  });

  it('measures each change from the previous one of the same label, even before the window', async () => {
    change('p1', 'Black', '2026-01-01T00:00:00Z', 100);
    change('p1', 'Cyan', '2026-05-02T00:00:00Z', 500);   // no previous Cyan
    change('p1', 'Black', '2026-05-11T06:00:00Z', 450);
    change('p1', 'Black', '2026-05-12T06:00:00Z', null); // current count missing
    change('p1', 'Black', '2026-05-13T06:00:00Z', 470);  // previous count missing
    change('p1', 'Black', '2026-05-14T06:00:00Z', 12);
    change('p1', 'Black', '2026-07-01T00:00:00Z', 900);  // after the window
    change('p2', 'Cyan', '2026-04-01T00:00:00Z', 1);     // another printer
    repo.insertSupplyEvent('p1', 'Black', at('2026-05-20T00:00:00Z'), 600);  // legacy rows are not reported
    const body = (await request({ printerIds: ['p1'], from: at('2026-05-01T00:00:00Z'), to: at('2026-06-01T00:00:00Z') })).json();
    expect(body.printers[0].changes.map((c: Record<string, unknown>) =>
      [c.supplyLabel, c.pageCountAtChange, c.pagesSincePreviousChange, c.daysSincePreviousChange])).toEqual([
      ['Cyan', 500, null, null],
      ['Black', 450, 350, 130.3],
      ['Black', null, null, 1],
      ['Black', 470, null, 1],
      ['Black', 12, null, 1],                 // the counter went backwards
    ]);
    expect(body.printers[0].changes[0]).toMatchObject({ levelBefore: 5, levelAfter: 100 });
    expect(body.printers[0].changes[0].changedAt).toBe(at('2026-05-02T00:00:00Z'));
  });

  it('groups both label sets under one key and ignores SNMP fallbacks of an LEDM printer', async () => {
    const snap = (takenAt: number, sources: Array<'snmp' | 'ledm'>, supplies: Supply[]) =>
      repo.insertSnapshot('p1', { takenAt, status: 'online', supplies, sources });
    const supply = (colorant: string, label: string, levelPercent: number): Supply => ({ colorant, label, levelPercent, state: 'ok' });
    snap(1000, ['snmp'], [supply('cyan', 'cyan ink HP 3JA86A', 0)]);
    snap(2000, ['snmp', 'ledm'], [supply('cyan', 'Cyan', 40), supply('color', 'Tri-color', 30), supply('other', 'Drum', 70)]);
    snap(3000, ['snmp'], [supply('cyan', 'cyan ink HP 3JA86A', 0)]);
    snap(4000, ['ledm'], [supply('cyan', 'cyan ink HP 3JA86A', 35), supply('color', 'tri-color ink HP', 25)]);
    const [p1] = (await request({ printerIds: ['p1'] })).json().printers;
    expect(p1).toMatchObject({ observations: 2, firstAt: 2000, lastAt: 4000 });
    expect(p1.supplies.map((s: Record<string, unknown>) => [s.label, s.firstPercent, s.latestPercent, s.lowestPercent]))
      .toEqual([['Cyan', 40, 35, 35], ['Tri-color', 30, 25, 25], ['Drum', 70, 70, 70]]);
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
