import type { Repo } from './db.js';
import type { AdapterOpts, PrinterSnapshot } from './types.js';
import { PrinterSupplyTracker } from './supplies.js';
import { detectAdapters, runAdapters } from './adapters/index.js';
import { discover } from './discovery.js';
import { v4 as uuid } from 'uuid';

export interface PollerDeps {
  repo: Repo;
  opts: AdapterOpts;
  pollIntervalMs: number;
  discoveryIntervalMs: number;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  now?: () => number;
  /** Test hook: override the adapter runner. */
  runAdapters?: typeof runAdapters;
  /** Test hook: override the discovery call. */
  discover?: typeof discover;
}

export class Poller {
  private pollTimer: NodeJS.Timeout | null = null;
  private discoveryTimer: NodeJS.Timeout | null = null;
  /** Swap detector state per printer, built from stored history on first use. */
  private readonly supplyTrackers = new Map<string, PrinterSupplyTracker>();
  private readonly log: Pick<Console, 'info' | 'warn' | 'error'>;
  private readonly now: () => number;
  private readonly runAdaptersFn: typeof runAdapters;
  private readonly discoverFn: typeof discover;

  constructor(private readonly deps: PollerDeps) {
    this.log = deps.logger ?? console;
    this.now = deps.now ?? Date.now;
    this.runAdaptersFn = deps.runAdapters ?? runAdapters;
    this.discoverFn = deps.discover ?? discover;
  }

  /** Detects swaps in the stored history of printers that have none recorded. */
  backfillSupplyChanges(): number {
    let count = 0;
    for (const printer of this.deps.repo.listPrinters(true)) {
      if (this.deps.repo.hasSupplyChanges(printer.id)) continue;
      const { tracker, inserted } = this.deps.repo.replaySupplies(printer.id);
      this.supplyTrackers.set(printer.id, tracker);
      count += inserted.length;
    }
    this.log.info(`[poller] supply change backfill added ${count} change(s)`);
    return count;
  }

  start(): void {
    void this.runPollCycle();
    void this.runDiscoveryCycle();
    this.pollTimer = setInterval(() => void this.runPollCycle(), this.deps.pollIntervalMs);
    this.discoveryTimer = setInterval(
      () => void this.runDiscoveryCycle(),
      this.deps.discoveryIntervalMs,
    );
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.pollTimer = null;
    this.discoveryTimer = null;
  }

  async runPollCycle(): Promise<void> {
    const printers = this.deps.repo.listPrinters();
    if (printers.length === 0) return;
    this.log.info(`[poller] polling ${printers.length} printer(s)`);
    await Promise.allSettled(printers.map((p) => this.pollOne(p.id)));
  }

  async pollOne(printerId: string): Promise<PrinterSnapshot | null> {
    const printer = this.deps.repo.getPrinter(printerId);
    if (!printer) return null;

    let adapters = printer.adapters;
    if (adapters.length === 0) {
      adapters = await detectAdapters(printer.ip, this.deps.opts);
      this.deps.repo.updatePrinterMeta(printer.id, { adapters });
    }

    const { snapshot } = await this.runAdaptersFn(printer.ip, this.deps.opts, adapters);
    snapshot.takenAt = this.now();

    this.deps.repo.insertSnapshot(printer.id, snapshot);
    this.trackSupplies(printer.id, printer.ip, snapshot);
    this.deps.repo.updatePrinterMeta(printer.id, {
      model: snapshot.model ?? printer.model ?? null,
      lastSeenAt: snapshot.status === 'offline' ? printer.lastSeenAt : snapshot.takenAt,
    });

    return snapshot;
  }

  /** Call once per stored snapshot, after storing it. */
  private trackSupplies(printerId: string, ip: string, snapshot: PrinterSnapshot): void {
    try {
      const ledm = snapshot.sources.includes('ledm');
      let tracker = this.supplyTrackers.get(printerId);
      let inserted;
      if (!tracker) {
        // The replay includes this snapshot.
        ({ tracker, inserted } = this.deps.repo.replaySupplies(printerId));
      } else {
        // First LEDM reading: what came before was from another source, so start over.
        if (ledm && !tracker.ledmOnly) tracker = new PrinterSupplyTracker(true);
        const swaps = ledm || !tracker.ledmOnly
          ? tracker.push(snapshot.takenAt, snapshot.pageCount ?? null, JSON.stringify(snapshot.supplies))
          : [];
        inserted = this.deps.repo.insertSupplyChanges(printerId, swaps);
      }
      this.supplyTrackers.set(printerId, tracker);
      for (const swap of inserted) this.log.info(`[poller] detected supply change on ${ip}: ${swap.supplyKey}`);
    } catch (err) {
      // Dropping the state makes the next poll rebuild it from history.
      this.supplyTrackers.delete(printerId);
      this.log.error(`[poller] supply change detection failed on ${ip}: ${err instanceof Error ? err.message : err}`);
    }
  }

  async runDiscoveryCycle(): Promise<void> {
    try {
      const found = await this.discoverFn(8000);
      const newlyAdded: string[] = [];
      for (const f of found) {
        if (this.deps.repo.getPrinterByIp(f.ip)) continue;
        const id = uuid();
        this.deps.repo.insertPrinter({
          id,
          ip: f.ip,
          name: f.name ?? null,
          model: f.model ?? null,
          source: 'discovered',
          community: this.deps.opts.community,
          adapters: [],
        });
        newlyAdded.push(id);
        this.log.info(`[poller] discovered ${f.ip} ${f.name}`);
      }
      // Poll new arrivals immediately so their status shows up without waiting
      // for the next regular poll cycle.
      if (newlyAdded.length > 0) {
        await Promise.allSettled(newlyAdded.map((id) => this.pollOne(id)));
      }
    } catch (err) {
      this.log.warn(`[poller] discovery failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}
