import { describe, it, expect } from 'vitest';
import { openDb, Repo } from './db.js';
import { Poller } from './poller.js';
import { detectSwaps, supplyKey } from './supplies.js';
import { DEFAULT_ADAPTER_OPTS } from './types.js';

const readings = (...levels: number[]) => levels.map((level, i) => ({ takenAt: i, pageCount: 100 + i, level }));
const swapsAt = (...levels: number[]) => detectSwaps(readings(...levels)).map((s) => s.changedAt);

describe('supplyKey', () => {
  it('names a cartridge by colorant, else by label', () => {
    expect(supplyKey({ colorant: 'cyan', label: 'cyan ink HP 3JA86A' })).toBe('Cyan');
    expect(supplyKey({ colorant: 'color', label: 'tri-color ink' })).toBe('Tri-color');
    expect(supplyKey({ colorant: 'other', label: 'Drum' })).toBe('Drum');
  });
});

describe('detectSwaps', () => {
  it('reports a confirmed rise with the reading it happened at', () => {
    expect(detectSwaps(readings(10, 10, 10, 100, 100))).toEqual([
      { changedAt: 3, pageCountAtChange: 103, levelBefore: 10, levelAfter: 100 },
    ]);
    expect(swapsAt(0, 100, 100)).toEqual([1]);
  });

  it('needs a following reading, and a rise of at least 20', () => {
    expect(swapsAt(10, 10, 100)).toEqual([]);
    expect(swapsAt(10, 30, 30)).toEqual([1]);
    expect(swapsAt(10, 29, 29)).toEqual([]);
  });

  it('accepts a confirming reading that is still well above the baseline', () => {
    expect(swapsAt(10, 100, 85, 85)).toEqual([1]);
  });

  it('ignores single-reading glitches in either direction, at any window size', () => {
    for (let before = 1; before <= 6; before++) {
      const steady = Array<number>(before).fill(50);
      expect(swapsAt(...steady, 0, 50, 50, 50)).toEqual([]);
      expect(swapsAt(...steady, 90, 50, 50, 50)).toEqual([]);
    }
  });

  it('does not report a second swap when the level bounces after one', () => {
    expect(swapsAt(10, 10, 100, 100, 0, 100, 100)).toEqual([2]);
    expect(swapsAt(10, 10, 100, 10, 100, 100, 100)).toEqual([4]);
  });

  it('sees a swap across a gap where there were no readings', () => {
    expect(detectSwaps([...readings(8, 8), { takenAt: 9000, pageCount: null, level: 100 }, { takenAt: 9001, pageCount: null, level: 100 }]))
      .toMatchObject([{ changedAt: 9000, levelBefore: 8 }]);
  });
});

describe('supply change backfill', () => {
  it('applies the source filter, is idempotent and skips printers already done', () => {
    const repo = new Repo(openDb(':memory:'));
    repo.insertPrinter({ id: 'p1', ip: '1.2.3.4', name: null, model: null, source: 'manual', community: 'public', adapters: ['snmp', 'ledm'] });
    const add = (takenAt: number, level: number, sources: Array<'snmp' | 'ledm'> = ['ledm']) => repo.insertSnapshot('p1', {
      takenAt, status: 'online', pageCount: takenAt, sources,
      supplies: [{ colorant: 'black', label: sources.includes('ledm') ? 'Black' : 'black ink', levelPercent: level, state: 'ok' }],
    });
    add(1, 10); add(2, 90, ['snmp']); add(3, 90, ['snmp']); add(4, 10); add(5, 100); add(6, 100);
    const poller = () => new Poller({ repo, opts: DEFAULT_ADAPTER_OPTS, pollIntervalMs: 1, discoveryIntervalMs: 1, logger: { info() {}, warn() {}, error() {} } });
    expect(poller().backfillSupplyChanges()).toBe(1);
    expect(poller().backfillSupplyChanges()).toBe(0);
    expect(repo.replaySupplies('p1').inserted).toEqual([]); // unique even when replayed
    expect(repo.supplyHistory({ printerIds: ['p1'] }, 'none', 'UTC').printers![0]!.changes)
      .toMatchObject([{ supplyLabel: 'Black', changedAt: 5, levelBefore: 10, levelAfter: 100 }]);
  });
});
