import type { Supply } from './types.js';

/** A level must rise this far above the baseline to count as a cartridge swap. */
const SWAP_INCREASE = 20;
/** The next reading confirms a swap if it stays this close to the new level. */
const CONFIRM_TOLERANCE = 10;
/** Number of recent readings the baseline is taken from. */
const BASELINE_READINGS = 5;

const KEY_BY_COLORANT = new Map([
  ['black', 'Black'],
  ['cyan', 'Cyan'],
  ['magenta', 'Magenta'],
  ['yellow', 'Yellow'],
  ['color', 'Tri-color'],
  ['photo', 'Photo'],
]);

/** One name per cartridge, whichever adapter's label it was read under. */
export function supplyKey(s: { colorant?: string; label: string }): string {
  return KEY_BY_COLORANT.get(s.colorant ?? '') ?? s.label;
}

export interface SupplyLevel {
  key: string;
  colorant: string;
  level: number;
}

/** Supplies with a label and a finite level from a stored supplies_json, one per key. */
export function parseSupplyLevels(json: string): SupplyLevel[] {
  const supplies: unknown = JSON.parse(json);
  return Array.isArray(supplies) ? supplyLevels(supplies as Array<Partial<Supply> | null>) : [];
}

function supplyLevels(supplies: ReadonlyArray<Partial<Supply> | null>): SupplyLevel[] {
  const levels = new Map<string, SupplyLevel>();
  for (const s of supplies) {
    if (!s || typeof s.label !== 'string' || !s.label) continue;
    if (typeof s.levelPercent !== 'number' || !Number.isFinite(s.levelPercent)) continue;
    const key = supplyKey({ colorant: s.colorant, label: s.label });
    if (!levels.has(key)) levels.set(key, { key, colorant: s.colorant ?? 'other', level: s.levelPercent });
  }
  return [...levels.values()];
}

export interface SupplyReading {
  takenAt: number;
  pageCount: number | null;
  level: number;
}

export interface Swap {
  changedAt: number;
  pageCountAtChange: number | null;
  levelBefore: number;
  levelAfter: number;
}

export interface SupplySwap extends Swap {
  supplyKey: string;
}

/** The upper median, so that one low glitch in a two-reading window cannot halve the baseline. */
function median(levels: readonly number[]): number {
  return [...levels].sort((a, b) => a - b)[Math.floor(levels.length / 2)]!;
}

/** Incremental swap detection for one supply. Feed readings in time order. */
export class SwapDetector {
  private window: number[] = [];
  private candidate: (SupplyReading & { baseline: number }) | null = null;

  /** Returns the swap that this reading confirms, dated at the reading before it. */
  push(reading: SupplyReading): Swap | null {
    let swap: Swap | null = null;
    const c = this.candidate;
    if (c) {
      this.candidate = null;
      if (Math.abs(reading.level - c.level) <= CONFIRM_TOLERANCE || reading.level - c.baseline >= SWAP_INCREASE) {
        swap = { changedAt: c.takenAt, pageCountAtChange: c.pageCount, levelBefore: c.baseline, levelAfter: c.level };
        this.window = [c.level];
      }
      // Otherwise it was a glitch, and never enters the window.
    }
    const baseline = this.window.length ? median(this.window) : null;
    if (baseline !== null && reading.level - baseline >= SWAP_INCREASE) {
      this.candidate = { ...reading, baseline };
    } else {
      this.window.push(reading.level);
      if (this.window.length > BASELINE_READINGS) this.window.shift();
    }
    return swap;
  }
}

export function detectSwaps(readings: Iterable<SupplyReading>): Swap[] {
  const detector = new SwapDetector();
  const swaps: Swap[] = [];
  for (const reading of readings) {
    const swap = detector.push(reading);
    if (swap) swaps.push(swap);
  }
  return swaps;
}

/**
 * Swap detection across all of one printer's supplies. Once a printer has been
 * read through LEDM, readings without it are SNMP fallbacks and are ignored.
 */
export class PrinterSupplyTracker {
  private readonly detectors = new Map<string, SwapDetector>();
  private previousJson: string | null = null;
  private previousLevels: SupplyLevel[] = [];

  constructor(readonly ledmOnly: boolean) {}

  push(takenAt: number, pageCount: number | null, suppliesJson: string): SupplySwap[] {
    // Levels rarely change, so only parse when the stored JSON does.
    if (suppliesJson !== this.previousJson) {
      this.previousJson = suppliesJson;
      this.previousLevels = parseSupplyLevels(suppliesJson);
    }
    const swaps: SupplySwap[] = [];
    for (const { key, level } of this.previousLevels) {
      let detector = this.detectors.get(key);
      if (!detector) this.detectors.set(key, (detector = new SwapDetector()));
      const swap = detector.push({ takenAt, pageCount, level });
      if (swap) swaps.push({ supplyKey: key, ...swap });
    }
    return swaps;
  }
}
