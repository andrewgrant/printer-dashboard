import Database, { type Database as BetterDb } from 'better-sqlite3';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseSupplyLevels, PrinterSupplyTracker, type SupplySwap } from './supplies.js';
import type { AdapterName, PrinterSnapshot, PrinterStatus, Supply } from './types.js';

export interface PrinterRow {
  id: string;
  ip: string;
  name: string | null;
  model: string | null;
  source: 'discovered' | 'manual';
  community: string;
  adapters: AdapterName[];
  createdAt: number;
  lastSeenAt: number | null;
  archivedAt: number | null;
}

export interface SnapshotRow {
  id: number;
  printerId: string;
  takenAt: number;
  status: PrinterStatus;
  pageCount: number | null;
  pageCountColor: number | null;
  pageCountMono: number | null;
  supplies: Supply[];
  statusMessage: string | null;
  sources: AdapterName[];
}

export interface SupplyEventRow {
  id: number;
  printerId: string;
  supplyLabel: string;
  changedAt: number;
  pageCountAtChange: number | null;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS printers (
  id            TEXT PRIMARY KEY,
  ip            TEXT NOT NULL UNIQUE,
  name          TEXT,
  model         TEXT,
  source        TEXT NOT NULL CHECK (source IN ('discovered','manual')),
  community     TEXT NOT NULL DEFAULT 'public',
  adapters_json TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER
);

CREATE TABLE IF NOT EXISTS snapshots (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id       TEXT NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  taken_at         INTEGER NOT NULL,
  status           TEXT NOT NULL,
  page_count       INTEGER,
  page_count_color INTEGER,
  page_count_mono  INTEGER,
  supplies_json    TEXT NOT NULL DEFAULT '[]',
  status_message   TEXT,
  sources_json     TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_snapshots_printer_taken ON snapshots(printer_id, taken_at DESC);

CREATE TABLE IF NOT EXISTS supply_events (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id            TEXT NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  supply_label          TEXT NOT NULL,
  changed_at            INTEGER NOT NULL,
  page_count_at_change  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_supply_events_printer ON supply_events(printer_id, changed_at DESC);

-- Cartridge swaps. supply_events is the legacy record and is no longer written.
CREATE TABLE IF NOT EXISTS supply_changes (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id            TEXT NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  supply_key            TEXT NOT NULL,
  changed_at            INTEGER NOT NULL,
  page_count_at_change  INTEGER,
  level_before          INTEGER NOT NULL,
  level_after           INTEGER NOT NULL,
  detected_at           INTEGER NOT NULL,
  UNIQUE (printer_id, supply_key, changed_at)
);
`;

export function openDb(path: string): BetterDb {
  if (path !== ':memory:') {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  // Additive migration: preserve existing printer identities and history.
  const columns = db.prepare('PRAGMA table_info(printers)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'archived_at')) {
    db.exec('ALTER TABLE printers ADD COLUMN archived_at INTEGER');
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_snapshots_printer_id ON snapshots(printer_id, id);
    CREATE INDEX IF NOT EXISTS idx_supply_events_printer_id ON supply_events(printer_id, id)`);
  return db;
}

export function resolveDbPath(dataDir: string): string {
  return join(dataDir, 'printer-dashboard.db');
}

function rowToPrinter(row: Record<string, unknown>): PrinterRow {
  return {
    id: String(row.id),
    ip: String(row.ip),
    name: (row.name as string | null) ?? null,
    model: (row.model as string | null) ?? null,
    source: row.source as 'discovered' | 'manual',
    community: String(row.community),
    adapters: JSON.parse(String(row.adapters_json)) as AdapterName[],
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
    archivedAt: row.archived_at == null ? null : Number(row.archived_at),
  };
}

function rowToSnapshot(row: Record<string, unknown>): SnapshotRow {
  return {
    id: Number(row.id),
    printerId: String(row.printer_id),
    takenAt: Number(row.taken_at),
    status: row.status as PrinterStatus,
    pageCount: row.page_count === null ? null : Number(row.page_count),
    pageCountColor: row.page_count_color === null ? null : Number(row.page_count_color),
    pageCountMono: row.page_count_mono === null ? null : Number(row.page_count_mono),
    supplies: JSON.parse(String(row.supplies_json)) as Supply[],
    statusMessage: (row.status_message as string | null) ?? null,
    sources: JSON.parse(String(row.sources_json)) as AdapterName[],
  };
}

export class Repo {
  constructor(private readonly db: BetterDb) {}

  listPrinters(includeArchived = false): PrinterRow[] {
    const rows = this.db.prepare(`SELECT * FROM printers ${includeArchived ? '' : 'WHERE archived_at IS NULL'} ORDER BY ip`).all() as Record<string, unknown>[];
    return rows.map(rowToPrinter);
  }

  getPrinter(id: string, includeArchived = false): PrinterRow | null {
    const row = this.db.prepare(`SELECT * FROM printers WHERE id = ? ${includeArchived ? '' : 'AND archived_at IS NULL'}`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToPrinter(row) : null;
  }

  getPrinterByIp(ip: string): PrinterRow | null {
    const row = this.db.prepare('SELECT * FROM printers WHERE ip = ?').get(ip) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToPrinter(row) : null;
  }

  insertPrinter(p: Omit<PrinterRow, 'createdAt' | 'lastSeenAt' | 'archivedAt'> & { createdAt?: number }): PrinterRow {
    const createdAt = p.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO printers (id, ip, name, model, source, community, adapters_json, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(p.id, p.ip, p.name, p.model, p.source, p.community, JSON.stringify(p.adapters), createdAt);
    return this.getPrinter(p.id)!;
  }

  updatePrinterMeta(
    id: string,
    patch: Partial<Pick<PrinterRow, 'name' | 'model' | 'adapters' | 'lastSeenAt' | 'community'>>,
  ): void {
    const cur = this.getPrinter(id);
    if (!cur) return;
    const name = patch.name !== undefined ? patch.name : cur.name;
    const model = patch.model !== undefined ? patch.model : cur.model;
    const community = patch.community !== undefined ? patch.community : cur.community;
    const adapters = patch.adapters !== undefined ? patch.adapters : cur.adapters;
    const lastSeenAt = patch.lastSeenAt !== undefined ? patch.lastSeenAt : cur.lastSeenAt;
    this.db
      .prepare(
        `UPDATE printers
         SET name = ?, model = ?, community = ?, adapters_json = ?, last_seen_at = ?
         WHERE id = ?`,
      )
      .run(name, model, community, JSON.stringify(adapters), lastSeenAt, id);
  }

  /** HTTP DELETE archives the printer; stored history is never deleted here. */
  deletePrinter(id: string): boolean {
    const r = this.db.prepare('UPDATE printers SET archived_at = ? WHERE id = ? AND archived_at IS NULL').run(Date.now(), id);
    return r.changes > 0;
  }

  restorePrinter(id: string): void {
    this.db.prepare('UPDATE printers SET archived_at = NULL WHERE id = ?').run(id);
  }

  /** Insert-only history is bounded by IDs so new polls cannot shift export pages. */
  exportHistory(query: HistoryQuery, limit: number, position?: HistoryPosition) {
    return this.db.transaction(() => {
      const printers = query.printerIds.map((id) => this.getPrinter(id, true));
      const missingPrinterIds = query.printerIds.filter((_, i) => !printers[i]);
      if (missingPrinterIds.length) return { missingPrinterIds };
      const bounds = position ?? {
        snapshotAfter: 0,
        snapshotMax: (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM snapshots').get() as { id: number }).id,
        supplyEventAfter: 0,
        supplyEventMax: (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM supply_events').get() as { id: number }).id,
      };
      const read = (table: 'snapshots' | 'supply_events', time: 'taken_at' | 'changed_at', after: number, max: number) => {
        const conditions = [`printer_id IN (${query.printerIds.map(() => '?').join(',')})`, 'id > ?', 'id <= ?'];
        const args: (string | number)[] = [...query.printerIds, after, max];
        if (query.from !== undefined) { conditions.push(`${time} >= ?`); args.push(query.from); }
        if (query.to !== undefined) { conditions.push(`${time} < ?`); args.push(query.to); }
        return this.db.prepare(`SELECT * FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY id LIMIT ?`)
          .all(...args, limit + 1) as Record<string, unknown>[];
      };
      const snapshotRows = read('snapshots', 'taken_at', bounds.snapshotAfter, bounds.snapshotMax);
      const eventRows = read('supply_events', 'changed_at', bounds.supplyEventAfter, bounds.supplyEventMax);
      const snapshots = snapshotRows.slice(0, limit).map(rowToSnapshot);
      const supplyEvents = eventRows.slice(0, limit).map(rowToSupplyEvent);
      const nextPosition = snapshotRows.length > limit || eventRows.length > limit ? {
        ...bounds,
        snapshotAfter: snapshots.at(-1)?.id ?? bounds.snapshotAfter,
        supplyEventAfter: supplyEvents.at(-1)?.id ?? bounds.supplyEventAfter,
      } : null;
      return { printers: printers as PrinterRow[], snapshots, supplyEvents, nextPosition };
    })();
  }

  /**
   * Page-counter increases computed in SQLite, so long windows need no raw export.
   * A drop in a counter is counted as a reset and adds no pages. An increase is
   * attributed to the period of the later reading, in the given IANA time zone.
   */
  pageUsage(query: HistoryQuery, bucket: UsageBucket, timeZone: string) {
    return this.db.transaction(() => {
      const printers = query.printerIds.map((id) => this.getPrinter(id, true));
      const missingPrinterIds = query.printerIds.filter((_, i) => !printers[i]);
      if (missingPrinterIds.length) return { missingPrinterIds };
      const label = periodLabeler(bucket, timeZone);
      const conditions = [`printer_id IN (${query.printerIds.map(() => '?').join(',')})`];
      const args: (string | number)[] = [...query.printerIds];
      if (query.from !== undefined) { conditions.push('taken_at >= ?'); args.push(query.from); }
      if (query.to !== undefined) { conditions.push('taken_at < ?'); args.push(query.to); }
      const where = conditions.join(' AND ');
      const result = (printers as PrinterRow[]).map((printer) => ({
        printerId: printer.id,
        name: printer.name,
        model: printer.model,
        archivedAt: printer.archivedAt,
        counters: {} as Record<UsageCounter, CounterUsage>,
      }));
      const byId = new Map(result.map((r) => [r.printerId, r]));
      for (const r of result) {
        for (const [counter] of USAGE_COLUMNS) r.counters[counter] = { pages: null, resets: 0, observations: 0, firstAt: null, lastAt: null };
      }
      // One ordered pass over all three counters: about a second for a year of one-minute readings.
      type Period = { period: string; pages: number; resets: number };
      const previous = new Map<string, Array<number | null>>();
      const recordedPeriods = new Map<string, Map<string, Period>>();
      const rows = this.db.prepare(
        `SELECT printer_id, taken_at, ${USAGE_COLUMNS.map(([, column]) => column).join(', ')}
         FROM snapshots WHERE ${where} ORDER BY printer_id, taken_at, id`,
      ).raw().iterate(...args) as IterableIterator<Array<string | number | null>>;
      for (const [printerId, takenAt, ...values] of rows as Iterable<[string, number, ...Array<number | null>]>) {
        const printer = byId.get(printerId)!;
        const last = previous.get(printerId) ?? USAGE_COLUMNS.map(() => null);
        previous.set(printerId, last);
        USAGE_COLUMNS.forEach(([counter], i) => {
          const value = values[i] ?? null;
          if (value === null) return;
          const before = last[i] ?? null;
          last[i] = value;
          const usage = printer.counters[counter];
          usage.firstAt ??= takenAt;
          usage.lastAt = takenAt;
          usage.observations++;
          if (before === null) return;
          usage.pages = (usage.pages ?? 0) + (value > before ? value - before : 0);
          if (value < before) usage.resets++;
          if (!label || value === before) return;
          const period = label(takenAt);
          const key = `${printerId}/${counter}`;
          const periods = recordedPeriods.get(key) ?? new Map<string, Period>();
          recordedPeriods.set(key, periods);
          const entry = periods.get(period) ?? { period, pages: 0, resets: 0 };
          periods.set(period, entry);
          if (value < before) entry.resets++;
          else entry.pages += value - before;
        });
      }
      if (label) {
        for (const r of result) {
          for (const [counter] of USAGE_COLUMNS) {
            const usage = r.counters[counter];
            if (usage.firstAt === null || usage.lastAt === null) continue;
            const recorded = recordedPeriods.get(`${r.printerId}/${counter}`);
            usage.periods = periodRange(label, usage.firstAt, usage.lastAt)
              .map((period) => recorded?.get(period) ?? { period, pages: 0, resets: 0 });
          }
        }
      }
      return { printers: result };
    })();
  }

  /**
   * Supply levels and cartridge changes summarized in one pass per printer, so long
   * windows need no raw export. A "reading" is a snapshot with at least one supply
   * that has a label and a finite level; other snapshots are ignored.
   */
  supplyHistory(query: HistoryQuery, bucket: UsageBucket, timeZone: string) {
    return this.db.transaction(() => {
      const printers = query.printerIds.map((id) => this.getPrinter(id, true));
      const missingPrinterIds = query.printerIds.filter((_, i) => !printers[i]);
      if (missingPrinterIds.length) return { missingPrinterIds };
      const label = periodLabeler(bucket, timeZone);
      const conditions = ['printer_id = ?'];
      const window: number[] = [];
      if (query.from !== undefined) { conditions.push('taken_at >= ?'); window.push(query.from); }
      if (query.to !== undefined) { conditions.push('taken_at < ?'); window.push(query.to); }
      const snapshots = (ledmOnly: boolean) => this.db.prepare(
        `SELECT taken_at, supplies_json FROM snapshots WHERE ${conditions.join(' AND ')}${ledmOnly ? ` AND ${HAS_LEDM}` : ''} ORDER BY taken_at, id`,
      ).raw();
      const events = this.db.prepare(
        `SELECT supply_key, changed_at, page_count_at_change, level_before, level_after
         FROM supply_changes WHERE printer_id = ? ORDER BY changed_at, id`,
      ).raw();
      const result = (printers as PrinterRow[]).map((printer) => ({
        printerId: printer.id,
        name: printer.name,
        model: printer.model,
        archivedAt: printer.archivedAt,
        ...summarizeSupplies(
          snapshots(this.usesLedm(printer.id)).iterate(printer.id, ...window) as Iterable<[number, string]>, label),
        changes: supplyChanges(events.all(printer.id) as ChangeRow[], query),
      }));
      return { printers: result };
    })();
  }

  /** Whether any stored reading of this printer came through LEDM. */
  usesLedm(printerId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM snapshots WHERE printer_id = ? AND ${HAS_LEDM} LIMIT 1`).get(printerId) !== undefined;
  }

  hasSupplyChanges(printerId: string): boolean {
    return this.db.prepare('SELECT 1 FROM supply_changes WHERE printer_id = ? LIMIT 1').get(printerId) !== undefined;
  }

  /**
   * Runs swap detection over a printer's whole history and stores any swap not yet
   * recorded. The returned tracker carries on from the last reading.
   */
  replaySupplies(printerId: string): { tracker: PrinterSupplyTracker; inserted: SupplySwap[] } {
    const tracker = new PrinterSupplyTracker(this.usesLedm(printerId));
    const rows = this.db.prepare(
      `SELECT taken_at, page_count, supplies_json FROM snapshots
       WHERE printer_id = ?${tracker.ledmOnly ? ` AND ${HAS_LEDM}` : ''} ORDER BY taken_at, id`,
    ).raw().iterate(printerId) as Iterable<[number, number | null, string]>;
    const swaps: SupplySwap[] = [];
    for (const [takenAt, pageCount, json] of rows) swaps.push(...tracker.push(takenAt, pageCount, json));
    return { tracker, inserted: this.insertSupplyChanges(printerId, swaps) };
  }

  /** Returns the swaps that were new. */
  insertSupplyChanges(printerId: string, swaps: SupplySwap[], detectedAt = Date.now()): SupplySwap[] {
    if (!swaps.length) return [];
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO supply_changes
         (printer_id, supply_key, changed_at, page_count_at_change, level_before, level_after, detected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    return this.db.transaction(() => swaps.filter((s) => insert.run(
      printerId, s.supplyKey, s.changedAt, s.pageCountAtChange, s.levelBefore, s.levelAfter, detectedAt,
    ).changes > 0))();
  }

  insertSnapshot(printerId: string, snap: PrinterSnapshot): SnapshotRow {
    const info = this.db
      .prepare(
        `INSERT INTO snapshots
           (printer_id, taken_at, status, page_count, page_count_color, page_count_mono,
            supplies_json, status_message, sources_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        printerId,
        snap.takenAt,
        snap.status,
        snap.pageCount ?? null,
        snap.pageCountColor ?? null,
        snap.pageCountMono ?? null,
        JSON.stringify(snap.supplies),
        snap.statusMessage ?? null,
        JSON.stringify(snap.sources),
      );
    const row = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(info.lastInsertRowid) as
      | Record<string, unknown>
      | undefined;
    return rowToSnapshot(row!);
  }

  getLatestSnapshot(printerId: string): SnapshotRow | null {
    const row = this.db
      .prepare('SELECT * FROM snapshots WHERE printer_id = ? ORDER BY taken_at DESC LIMIT 1')
      .get(printerId) as Record<string, unknown> | undefined;
    return row ? rowToSnapshot(row) : null;
  }

  listSnapshots(printerId: string, limit = 50): SnapshotRow[] {
    const rows = this.db
      .prepare('SELECT * FROM snapshots WHERE printer_id = ? ORDER BY taken_at DESC LIMIT ?')
      .all(printerId, limit) as Record<string, unknown>[];
    return rows.map(rowToSnapshot);
  }

  insertSupplyEvent(printerId: string, supplyLabel: string, changedAt: number, pageCount: number | null): void {
    this.db
      .prepare(
        `INSERT INTO supply_events (printer_id, supply_label, changed_at, page_count_at_change)
         VALUES (?, ?, ?, ?)`,
      )
      .run(printerId, supplyLabel, changedAt, pageCount);
  }

  getLatestSupplyEvent(printerId: string, supplyLabel: string): SupplyEventRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM supply_events
         WHERE printer_id = ? AND supply_label = ?
         ORDER BY changed_at DESC LIMIT 1`,
      )
      .get(printerId, supplyLabel) as Record<string, unknown> | undefined;
    if (!row) return null;
    return rowToSupplyEvent(row);
  }
}

export interface HistoryQuery {
  printerIds: string[];
  from?: number;
  to?: number;
}

export type UsageBucket = 'none' | 'day' | 'month';
export type UsageCounter = 'pageCount' | 'pageCountMono' | 'pageCountColor';

export interface CounterUsage {
  /** Total observed increase; null until there are two readings. */
  pages: number | null;
  resets: number;
  observations: number;
  firstAt: number | null;
  lastAt: number | null;
  /** Every period from the first to the last reading, including periods with no pages. */
  periods?: Array<{ period: string; pages: number; resets: number }>;
}

/** SQL test for a snapshot that LEDM contributed to. */
const HAS_LEDM = `instr(sources_json, '"ledm"') > 0`;

type ChangeRow = [string, number, number | null, number, number];

const USAGE_COLUMNS: Array<[UsageCounter, string]> = [
  ['pageCount', 'page_count'],
  ['pageCountMono', 'page_count_mono'],
  ['pageCountColor', 'page_count_color'],
];

/** Returns a function giving YYYY-MM-DD or YYYY-MM in timeZone, or null for no buckets. */
function periodLabeler(bucket: UsageBucket, timeZone: string): ((time: number) => string) | null {
  if (bucket === 'none') return null;
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (time) => {
    const parts = Object.fromEntries(format.formatToParts(time).map((p) => [p.type, p.value]));
    return bucket === 'day' ? `${parts.year}-${parts.month}-${parts.day}` : `${parts.year}-${parts.month}`;
  };
}

/** Labels for every period touched between first and last, in order. Six-hour steps cover DST shifts. */
function periodRange(label: (time: number) => string, first: number, last: number): string[] {
  const labels: string[] = [];
  for (let time = first; ; time = Math.min(time + 6 * 3600000, last)) {
    const current = label(time);
    if (labels.at(-1) !== current) labels.push(current);
    if (time >= last) break;
  }
  return labels;
}

export interface SupplySummary {
  label: string;
  colorant: string;
  firstPercent: number;
  latestPercent: number;
  lowestPercent: number;
  /** When latestPercent was last observed. */
  readingAt: number;
  /** Every period from the printer's first to last reading; null before the supply first appears. */
  periods?: Array<{ period: string; lastPercent: number | null; minPercent: number | null }>;
}

export interface SupplyChange {
  supplyLabel: string;
  changedAt: number;
  pageCountAtChange: number | null;
  pagesSincePreviousChange: number | null;
  daysSincePreviousChange: number | null;
  levelBefore: number;
  levelAfter: number;
}

/** The first instant after time that has a different label. No day or month is shorter than the step. */
function nextPeriodStart(label: (time: number) => string, time: number): number {
  const current = label(time);
  let low = time;
  let high = time + 6 * 3600000;
  while (label(high) === current) { low = high; high += 6 * 3600000; }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (label(middle) === current) low = middle;
    else high = middle;
  }
  return high;
}

/**
 * Readings must be in time order. Levels rarely change, so supplies are only parsed
 * when the stored JSON differs from the previous row, and period labels are only
 * computed when a reading crosses into a new period.
 */
function summarizeSupplies(rows: Iterable<[number, string]>, label: ((time: number) => string) | null) {
  const supplies = new Map<string, SupplySummary & { periodMin: number | null }>();
  const periodLabels: string[] = [];
  let observations = 0;
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  let previousJson: string | null = null;
  let parsed: ReturnType<typeof parseSupplyLevels> = [];
  // What the latest reading contained.
  let current: ReturnType<typeof parseSupplyLevels> = [];
  let period = '';
  let periodEnd = 0;

  const markRead = () => {
    for (const s of current) supplies.get(s.key)!.readingAt = lastAt!;
  };
  const closePeriod = () => {
    periodLabels.push(period);
    for (const s of supplies.values()) {
      s.periods!.push({ period, lastPercent: s.latestPercent, minPercent: s.periodMin ?? s.latestPercent });
      s.periodMin = null;
    }
  };

  for (const [takenAt, json] of rows) {
    const changed = json !== previousJson;
    if (changed) {
      previousJson = json;
      parsed = parseSupplyLevels(json);
    }
    if (!parsed.length) continue;
    let newPeriod = false;
    if (label && takenAt >= periodEnd) {
      newPeriod = true;
      if (firstAt === null) {
        period = label(takenAt);
        periodEnd = nextPeriodStart(label, takenAt);
      }
      // Also emits the quiet periods between two readings.
      while (takenAt >= periodEnd) {
        closePeriod();
        period = label(periodEnd);
        periodEnd = nextPeriodStart(label, periodEnd);
      }
    }
    if (changed || newPeriod) {
      markRead();
      current = parsed;
      for (const { key: name, colorant, level } of parsed) {
        let s = supplies.get(name);
        if (!s) {
          s = { label: name, colorant, firstPercent: level, latestPercent: level, lowestPercent: level, readingAt: takenAt, periodMin: null };
          if (label) s.periods = periodLabels.map((p) => ({ period: p, lastPercent: null, minPercent: null }));
          supplies.set(name, s);
        }
        s.colorant = colorant;
        s.latestPercent = level;
        s.lowestPercent = Math.min(s.lowestPercent, level);
        s.periodMin = Math.min(s.periodMin ?? level, level);
      }
    }
    firstAt ??= takenAt;
    lastAt = takenAt;
    observations++;
  }
  markRead();
  if (label && firstAt !== null) closePeriod();
  return {
    observations,
    firstAt,
    lastAt,
    supplies: [...supplies.values()].map(({ periodMin: _, ...s }): SupplySummary => s),
  };
}

/** Events must be all of one printer's history, oldest first, so intervals can start before the window. */
function supplyChanges(events: ChangeRow[], { from, to }: HistoryQuery): SupplyChange[] {
  const previous = new Map<string, { changedAt: number; pageCount: number | null }>();
  const changes: SupplyChange[] = [];
  for (const [supplyLabel, changedAt, pageCount, levelBefore, levelAfter] of events) {
    const before = previous.get(supplyLabel);
    previous.set(supplyLabel, { changedAt, pageCount });
    if ((from !== undefined && changedAt < from) || (to !== undefined && changedAt >= to)) continue;
    const pages = pageCount === null || before?.pageCount == null ? null : pageCount - before.pageCount;
    changes.push({
      supplyLabel,
      changedAt,
      pageCountAtChange: pageCount,
      pagesSincePreviousChange: pages !== null && pages < 0 ? null : pages,
      daysSincePreviousChange: before ? Math.round((changedAt - before.changedAt) / 8640000) / 10 : null,
      levelBefore,
      levelAfter,
    });
  }
  return changes;
}

export interface HistoryPosition {
  snapshotAfter: number;
  snapshotMax: number;
  supplyEventAfter: number;
  supplyEventMax: number;
}

function rowToSupplyEvent(row: Record<string, unknown>): SupplyEventRow {
  return {
    id: Number(row.id),
    printerId: String(row.printer_id),
    supplyLabel: String(row.supply_label),
    changedAt: Number(row.changed_at),
    pageCountAtChange: row.page_count_at_change === null ? null : Number(row.page_count_at_change),
  };
}
