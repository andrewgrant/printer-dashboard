import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, Repo } from './db.js';
import { Poller } from './poller.js';
import type { PrinterSnapshot, Supply, AdapterOpts } from './types.js';
import { DEFAULT_ADAPTER_OPTS } from './types.js';

const silent = { info: () => {}, warn: () => {}, error: () => {} };

describe('Poller.pollOne', () => {
  let repo: Repo;
  let fakeNow = 1_000_000;
  const opts: AdapterOpts = DEFAULT_ADAPTER_OPTS;

  beforeEach(() => {
    const db = openDb(':memory:');
    repo = new Repo(db);
    fakeNow = 1_000_000;
  });

  const changes = () => {
    const result = repo.supplyHistory({ printerIds: ['p1'] }, 'none', 'UTC');
    return result.printers![0]!.changes;
  };

  const makeSnapshot = (supplies: Supply[], pageCount: number): PrinterSnapshot => ({
    takenAt: fakeNow,
    status: 'online',
    pageCount,
    supplies,
    sources: ['snmp', 'ledm'],
    model: 'TestModel',
  });

  it('records a snapshot, updates model, and sets lastSeenAt', async () => {
    const printer = repo.insertPrinter({
      id: 'p1',
      ip: '1.2.3.4',
      name: null,
      model: null,
      source: 'manual',
      community: 'public',
      adapters: ['snmp'],
    });

    const poller = new Poller({
      repo,
      opts,
      pollIntervalMs: 60_000,
      discoveryIntervalMs: 300_000,
      logger: silent,
      now: () => fakeNow,
      runAdapters: async () => ({
        snapshot: makeSnapshot(
          [{ colorant: 'cyan', label: 'Cyan', levelPercent: 80, state: 'ok' }],
          100,
        ),
        partials: [],
      }),
    });

    const snap = await poller.pollOne(printer.id);
    expect(snap).not.toBeNull();

    const updated = repo.getPrinter(printer.id)!;
    expect(updated.model).toBe('TestModel');
    expect(updated.lastSeenAt).toBe(fakeNow);

    const latest = repo.getLatestSnapshot(printer.id)!;
    expect(latest.supplies).toHaveLength(1);
    expect(latest.supplies[0]!.levelPercent).toBe(80);
  });

  it('records a swap once the next reading confirms it', async () => {
    const printer = repo.insertPrinter({
      id: 'p1',
      ip: '1.2.3.4',
      name: null,
      model: null,
      source: 'manual',
      community: 'public',
      adapters: ['snmp'],
    });

    // First poll: low ink.
    let nextSnapshot: PrinterSnapshot = makeSnapshot(
      [{ colorant: 'black', label: 'Black', levelPercent: 5, state: 'veryLow' }],
      100,
    );
    const poller = new Poller({
      repo,
      opts,
      pollIntervalMs: 60_000,
      discoveryIntervalMs: 300_000,
      logger: silent,
      now: () => fakeNow,
      runAdapters: async () => ({ snapshot: nextSnapshot, partials: [] }),
    });
    await poller.pollOne(printer.id);

    // Second poll: cartridge replaced, page count advanced.
    fakeNow = 2_000_000;
    nextSnapshot = makeSnapshot(
      [{ colorant: 'black', label: 'Black', levelPercent: 100, state: 'ok' }],
      120,
    );
    await poller.pollOne(printer.id);
    expect(changes()).toEqual([]); // not confirmed yet

    fakeNow = 3_000_000;
    await poller.pollOne(printer.id);
    expect(changes()).toMatchObject([{ supplyLabel: 'Black', changedAt: 2_000_000, pageCountAtChange: 120, levelBefore: 5, levelAfter: 100 }]);

    fakeNow = 4_000_000;
    await poller.pollOne(printer.id);
    expect(changes()).toHaveLength(1);
    // The legacy table is no longer written.
    expect(repo.getLatestSupplyEvent(printer.id, 'Black')).toBeNull();
  });

  it('carries on across a restart, dropping SNMP fallback readings of an LEDM printer', async () => {
    repo.insertPrinter({ id: 'p1', ip: '1.2.3.4', name: null, model: null, source: 'manual', community: 'public', adapters: ['snmp', 'ledm'] });
    let level = 5;
    let sources: PrinterSnapshot['sources'] = ['snmp', 'ledm'];
    const start = () => new Poller({
      repo, opts, pollIntervalMs: 60_000, discoveryIntervalMs: 300_000, logger: silent, now: () => fakeNow,
      runAdapters: async () => ({
        snapshot: { ...makeSnapshot([{ colorant: 'black', label: 'Black', levelPercent: level, state: 'ok' }], 100), sources },
        partials: [],
      }),
    });
    const poll = async (poller: Poller, next: number, from: PrinterSnapshot['sources'] = ['snmp', 'ledm']) => {
      level = next;
      sources = from;
      fakeNow += 1000;
      await poller.pollOne('p1');
    };
    const first = start();
    await poll(first, 5);
    await poll(first, 90, ['snmp']); // fallback readings must not count
    await poll(first, 90, ['snmp']);
    await poll(first, 100);          // candidate
    expect(changes()).toEqual([]);
    const second = start();
    expect(second.backfillSupplyChanges()).toBe(0);
    await poll(second, 100);         // confirms across the restart
    await poll(second, 100);
    expect(changes()).toMatchObject([{ changedAt: 1_004_000, levelBefore: 5, levelAfter: 100 }]);
  });

  it('does NOT advance lastSeenAt when the snapshot is offline', async () => {
    const printer = repo.insertPrinter({
      id: 'p1',
      ip: '1.2.3.4',
      name: null,
      model: null,
      source: 'manual',
      community: 'public',
      adapters: ['snmp'],
    });
    // Prime with an online snapshot so lastSeenAt is set.
    repo.updatePrinterMeta(printer.id, { lastSeenAt: 500_000 });

    const poller = new Poller({
      repo,
      opts,
      pollIntervalMs: 60_000,
      discoveryIntervalMs: 300_000,
      logger: silent,
      now: () => fakeNow,
      runAdapters: async () => ({
        snapshot: {
          takenAt: fakeNow,
          status: 'offline',
          supplies: [],
          sources: [],
          statusMessage: 'unreachable',
        },
        partials: [],
      }),
    });
    await poller.pollOne(printer.id);

    const updated = repo.getPrinter(printer.id)!;
    expect(updated.lastSeenAt).toBe(500_000); // unchanged
  });
});
