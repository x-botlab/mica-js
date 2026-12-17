import type { ElectricalPin, PinSample, ResistorBranch } from '../electrical';
import { switchedNetSamples, type BoardFusionPlan, type SwitchedNet } from './board-fusion';
import type { ResourceSlot } from './state';

export const DIGITAL_LOW = 0;
export const DIGITAL_HIGH = 1;
export const DIGITAL_UNKNOWN = 2;
export const DIGITAL_ANALOG_FALLBACK = 3;

export type DigitalNetCode = 0 | 1 | 2 | 3;

export interface DigitalBusGroup {
  readonly width: number;
  readonly slots: Int32Array;
  readonly netIndices: Int32Array;
  readonly pinInNetIndices: Int32Array;
}

export interface DigitalBusReadResult {
  readonly valueBits: number;
  readonly validMask: number;
  readonly collisionMask: number;
}

export interface DigitalNetBankStats {
  readonly netCount: number;
  readonly eligibleNets: number;
  readonly digitalWrites: number;
  readonly coalescedBatches: number;
  readonly coalescedPins: number;
  readonly collisions: number;
  readonly fallbacks: number;
}

const cleanZero = (value: number): number => (value === 0 ? 0 : value);

function levelFromCode(code: number): 'low' | 'high' | 'unknown' {
  return code === DIGITAL_LOW ? 'low' : code === DIGITAL_HIGH ? 'high' : 'unknown';
}

export function pinLevelToDigitalCode(level: PinSample['level']): DigitalNetCode {
  return level === 'low' ? DIGITAL_LOW : level === 'high' ? DIGITAL_HIGH : DIGITAL_UNKNOWN;
}

/**
 * Generic 2-bit-per-net bit-packed digital fast bank and synchronous bus-word coalescer.
 * Covers pure digital `single-node-switched` nets with deterministic single-driver / pull-resistor
 * resolution and automatic multi-driver collision fallback to MNA / generic switched solving.
 */
export class DigitalNetBank {
  readonly netCount: number;
  /** 2 bits per net (16 nets per u32): 0=low, 1=high, 2=unknown, 3=collision/analog. */
  readonly stateWords: Uint32Array;
  readonly eligible: Uint8Array;
  readonly driverMask: Uint32Array;
  readonly driverLevel: Uint32Array;

  private readonly slotNet: Int32Array;
  private readonly slotPinInNet: Int32Array;
  private readonly switchedNets: readonly (SwitchedNet | undefined)[];
  private readonly pinsBySlot: readonly ElectricalPin[];
  private readonly sampleSlotsBySlot: readonly ResourceSlot[];
  private readonly pullCode: Uint8Array;
  private readonly hasPull: Uint8Array;
  private readonly pullG: Float64Array;
  private readonly pullGV: Float64Array;
  private readonly minLow: Float64Array;
  private readonly maxHigh: Float64Array;
  private readonly pullSamples: (readonly PinSample[] | undefined)[];
  private readonly cachedLowV: Float64Array;
  private readonly cachedLowSamples: (readonly PinSample[] | undefined)[];
  private readonly cachedHighV: Float64Array;
  private readonly cachedHighSamples: (readonly PinSample[] | undefined)[];

  private eligibleCount = 0;
  private digitalWrites = 0;
  private coalescedBatches = 0;
  private coalescedPins = 0;
  private collisions = 0;
  private fallbacks = 0;

  constructor(
    plan: BoardFusionPlan,
    pinsBySlot: readonly ElectricalPin[],
    sampleSlotsBySlot: readonly ResourceSlot[],
  ) {
    this.netCount = plan.netIds.length;
    this.slotNet = plan.slotNet;
    this.switchedNets = plan.switchedNetsByNet;
    this.pinsBySlot = pinsBySlot;
    this.sampleSlotsBySlot = sampleSlotsBySlot;

    const totalSlots = pinsBySlot.length;
    this.slotPinInNet = new Int32Array(totalSlots).fill(-1);
    this.stateWords = new Uint32Array(Math.max(1, Math.ceil(this.netCount / 16)));
    this.eligible = new Uint8Array(this.netCount);
    this.driverMask = new Uint32Array(this.netCount);
    this.driverLevel = new Uint32Array(this.netCount);
    this.pullCode = new Uint8Array(this.netCount).fill(DIGITAL_UNKNOWN);
    this.hasPull = new Uint8Array(this.netCount);
    this.pullG = new Float64Array(this.netCount);
    this.pullGV = new Float64Array(this.netCount);
    this.minLow = new Float64Array(this.netCount);
    this.maxHigh = new Float64Array(this.netCount);
    this.pullSamples = new Array(this.netCount).fill(undefined);
    this.cachedLowV = new Float64Array(this.netCount).fill(Number.NaN);
    this.cachedLowSamples = new Array(this.netCount).fill(undefined);
    this.cachedHighV = new Float64Array(this.netCount).fill(Number.NaN);
    this.cachedHighSamples = new Array(this.netCount).fill(undefined);

    for (let netIdx = 0; netIdx < this.netCount; netIdx++) {
      this.setNetCode(netIdx, DIGITAL_ANALOG_FALLBACK);
      if (!plan.enabled || plan.netKinds[netIdx] !== 'single-node-switched') continue;
      const net = plan.switchedNetsByNet[netIdx];
      if (net === undefined || !net.active || net.cyclic) continue;
      if (net.pins.length === 0 || net.pins.length > 30) continue;

      let minL = Infinity;
      let maxH = -Infinity;
      let validThresholds = true;
      for (let k = 0; k < net.pins.length; k++) {
        const pin = net.pins[k]!;
        if (
          pin.low === undefined ||
          pin.high === undefined ||
          !Number.isFinite(pin.low) ||
          !Number.isFinite(pin.high) ||
          pin.low >= pin.high
        ) {
          validThresholds = false;
          break;
        }
        if (pin.low < minL) minL = pin.low;
        if (pin.high > maxH) maxH = pin.high;
      }
      if (!validThresholds) continue;

      let pG = 0;
      let pGV = 0;
      let pCode: DigitalNetCode = DIGITAL_UNKNOWN;
      let pSamples: readonly PinSample[] = net.floatingSamples;

      if (net.constantBranches.length > 0) {
        let sameV = true;
        const firstV = net.constantBranches[0]!.voltage;
        for (let i = 0; i < net.constantBranches.length; i++) {
          const cb = net.constantBranches[i]!;
          if (cb.voltage !== firstV) sameV = false;
          const g = 1 / cb.branch.resistance;
          pG += g;
          pGV += cb.voltage * g;
        }
        const pullV = sameV ? cleanZero(firstV) : cleanZero(pGV / pG);
        if (!Number.isFinite(pullV) || !(pG > 0)) continue;
        // Require uniform threshold interpretation across all pins on the net at pullV.
        let lowMatches = 0;
        let highMatches = 0;
        for (let k = 0; k < net.pins.length; k++) {
          const pin = net.pins[k]!;
          if (pullV <= pin.low!) lowMatches++;
          else if (pullV >= pin.high!) highMatches++;
        }
        if (lowMatches === net.pins.length) pCode = DIGITAL_LOW;
        else if (highMatches === net.pins.length) pCode = DIGITAL_HIGH;
        else if (lowMatches === 0 && highMatches === 0) pCode = DIGITAL_UNKNOWN;
        else continue;
        pSamples = switchedNetSamples(net, pullV);
        this.hasPull[netIdx] = 1;
      }

      this.eligible[netIdx] = 1;
      this.eligibleCount++;
      this.minLow[netIdx] = minL;
      this.maxHigh[netIdx] = maxH;
      this.pullG[netIdx] = pG;
      this.pullGV[netIdx] = pGV;
      this.pullCode[netIdx] = pCode;
      this.pullSamples[netIdx] = pSamples;
      this.setNetCode(netIdx, pCode);

      for (let k = 0; k < net.slots.length; k++) {
        this.slotPinInNet[net.slots[k]!] = k;
      }
    }
  }

  getNetCode(netIdx: number): DigitalNetCode {
    return ((this.stateWords[netIdx >>> 4]! >>> ((netIdx & 15) << 1)) & 3) as DigitalNetCode;
  }

  setNetCode(netIdx: number, code: DigitalNetCode): void {
    const wordIdx = netIdx >>> 4;
    const shift = (netIdx & 15) << 1;
    this.stateWords[wordIdx] = (this.stateWords[wordIdx]! & ~(3 << shift)) | ((code & 3) << shift);
  }

  isSlotEligible(slot: number): boolean {
    const netIdx = this.slotNet[slot]!;
    return netIdx >= 0 && this.eligible[netIdx] === 1 && this.slotPinInNet[slot]! >= 0;
  }

  invalidateNet(netIdx: number): void {
    if (netIdx < 0 || netIdx >= this.netCount) return;
    if (this.eligible[netIdx] === 1) {
      this.eligible[netIdx] = 0;
      this.eligibleCount--;
    }
    this.setNetCode(netIdx, DIGITAL_ANALOG_FALLBACK);
  }

  /** Synchronize bank state from already-committed `SwitchedNet` samples and intents. */
  syncNetFromCurrentState(netIdx: number): void {
    if (netIdx < 0 || netIdx >= this.netCount || this.eligible[netIdx] === 0) return;
    const net = this.switchedNets[netIdx];
    if (net === undefined || !net.active || net.cyclic) {
      this.invalidateNet(netIdx);
      return;
    }
    let mask = 0;
    let lvlBits = 0;
    for (let k = 0; k < net.pins.length; k++) {
      const intent = net.pins[k]!.intent;
      if (intent.length === 0) continue;
      mask |= 1 << k;
      if (intent.length === 1) {
        const toSlot = intent[0]!.to;
        if (toSlot.sample.level === 'high') lvlBits |= 1 << k;
      }
    }
    this.driverMask[netIdx] = mask;
    this.driverLevel[netIdx] = lvlBits;
    if ((mask & (mask - 1)) !== 0) {
      this.setNetCode(netIdx, DIGITAL_ANALOG_FALLBACK);
      return;
    }
    this.setNetCode(netIdx, pinLevelToDigitalCode(net.pins[0]!.sample.level));
  }

  /**
   * Apply one pin drive `(level: -1 | 0 | 1, railVoltage, resistanceOhms)` onto a pure-digital
   * net. Returns:
   * - `1` if handled and net samples changed (caller may bump `versionEpochBox[0]` once per batch)
   * - `0` if handled and net samples did not change
   * - `-1` if collision / threshold ambiguity / analog fallback is required
   */
  applyPinDrive(
    slot: number,
    level: number,
    railVoltage: number | undefined,
    resistanceOhms: number,
    intent: readonly ResistorBranch[],
    notifyObservers: boolean,
    publishSlot?: (slot: number) => void,
    wakeParkedResource?: (resource: ResourceSlot) => void,
  ): -1 | 0 | 1 {
    const netIdx = this.slotNet[slot]!;
    if (netIdx < 0 || this.eligible[netIdx] === 0) {
      this.fallbacks++;
      return -1;
    }
    const pinInNet = this.slotPinInNet[slot]!;
    if (pinInNet < 0) {
      this.fallbacks++;
      return -1;
    }
    const net = this.switchedNets[netIdx];
    if (net === undefined || !net.active || net.cyclic || net.pending || net.fusedPending) {
      this.fallbacks++;
      return -1;
    }

    const pin = this.pinsBySlot[slot]!;
    const bit = 1 << pinInNet;
    const prevMask = this.driverMask[netIdx]!;
    const prevLvlBits = this.driverLevel[netIdx]!;
    let nextMask: number;
    let nextLvlBits: number;
    if (level < 0) {
      nextMask = prevMask & ~bit;
      nextLvlBits = prevLvlBits & ~bit;
    } else if (level === 0) {
      nextMask = prevMask | bit;
      nextLvlBits = prevLvlBits & ~bit;
    } else {
      nextMask = prevMask | bit;
      nextLvlBits = prevLvlBits | bit;
    }

    // Multiple active drivers on the same net -> collision, fall back to nodal/MNA solver.
    if ((nextMask & (nextMask - 1)) !== 0) {
      this.collisions++;
      this.fallbacks++;
      this.driverMask[netIdx] = nextMask;
      this.driverLevel[netIdx] = nextLvlBits;
      this.setNetCode(netIdx, DIGITAL_ANALOG_FALLBACK);
      pin.intent = intent;
      return -1;
    }

    let nextCode: DigitalNetCode;
    let samples: readonly PinSample[] | undefined;

    if (nextMask === 0) {
      nextCode = this.pullCode[netIdx]! as DigitalNetCode;
      samples = this.pullSamples[netIdx]!;
    } else {
      if (railVoltage === undefined || !Number.isFinite(railVoltage)) {
        this.fallbacks++;
        return -1;
      }
      const isHigh = (nextLvlBits & nextMask) !== 0;
      let resolvedV: number;
      if (this.hasPull[netIdx] === 0) {
        resolvedV = cleanZero(railVoltage);
      } else {
        if (!Number.isFinite(resistanceOhms) || resistanceOhms < 0.001 || resistanceOhms > 1e9) {
          this.fallbacks++;
          return -1;
        }
        const gDrive = 1 / resistanceOhms;
        const gTotal = this.pullG[netIdx]! + gDrive;
        resolvedV = cleanZero((this.pullGV[netIdx]! + gDrive * railVoltage) / gTotal);
      }

      if (isHigh) {
        if (!(resolvedV >= this.maxHigh[netIdx]!)) {
          this.fallbacks++;
          return -1;
        }
        nextCode = DIGITAL_HIGH;
        if (
          this.cachedHighV[netIdx] === resolvedV &&
          this.cachedHighSamples[netIdx] !== undefined
        ) {
          samples = this.cachedHighSamples[netIdx]!;
        } else {
          samples = switchedNetSamples(net, resolvedV);
          this.cachedHighV[netIdx] = resolvedV;
          this.cachedHighSamples[netIdx] = samples;
        }
      } else {
        if (!(resolvedV <= this.minLow[netIdx]!)) {
          this.fallbacks++;
          return -1;
        }
        nextCode = DIGITAL_LOW;
        if (this.cachedLowV[netIdx] === resolvedV && this.cachedLowSamples[netIdx] !== undefined) {
          samples = this.cachedLowSamples[netIdx]!;
        } else {
          samples = switchedNetSamples(net, resolvedV);
          this.cachedLowV[netIdx] = resolvedV;
          this.cachedLowSamples[netIdx] = samples;
        }
      }
    }

    this.driverMask[netIdx] = nextMask;
    this.driverLevel[netIdx] = nextLvlBits;
    this.setNetCode(netIdx, nextCode);
    pin.intent = intent;
    this.digitalWrites++;

    let changed = false;
    const netPins = net.pins;
    const netSlots = net.slots;
    for (let i = 0; i < netPins.length; i++) {
      const targetPin = netPins[i]!;
      const nextSample = samples[i]!;
      const prevSample = targetPin.sample;
      if (
        prevSample === nextSample ||
        (prevSample.voltage === nextSample.voltage &&
          prevSample.level === nextSample.level &&
          prevSample.status === nextSample.status)
      ) {
        continue;
      }
      targetPin.sample = nextSample;
      changed = true;
      const rSlot = this.sampleSlotsBySlot[netSlots[i]!]!;
      if (notifyObservers && publishSlot !== undefined) {
        publishSlot(netSlots[i]!);
      } else {
        if (rSlot.oscillatorState && wakeParkedResource !== undefined) wakeParkedResource(rSlot);
        rSlot.version++;
      }
    }
    return changed ? 1 : 0;
  }

  /**
   * Create a generic bus-word descriptor for up to 32 pin electrical slots.
   */
  createBusGroup(pinSlots: readonly number[]): DigitalBusGroup {
    if (pinSlots.length > 32) {
      throw new RangeError(`DigitalBusGroup supports at most 32 pins, got ${pinSlots.length}`);
    }
    const width = pinSlots.length;
    const slots = new Int32Array(width);
    const netIndices = new Int32Array(width);
    const pinInNetIndices = new Int32Array(width);
    for (let i = 0; i < width; i++) {
      const slot = pinSlots[i]!;
      slots[i] = slot;
      const netIdx = slot >= 0 && slot < this.slotNet.length ? this.slotNet[slot]! : -1;
      netIndices[i] = netIdx;
      pinInNetIndices[i] =
        netIdx >= 0 && this.eligible[netIdx] === 1 ? this.slotPinInNet[slot]! : -1;
    }
    return { width, slots, netIndices, pinInNetIndices };
  }

  /**
   * Read up to 32 digital net levels in one packed word from the 2-bit-per-net bank.
   */
  readBusWord(group: DigitalBusGroup): DigitalBusReadResult {
    let valueBits = 0;
    let validMask = 0;
    let collisionMask = 0;
    const { width, netIndices } = group;
    for (let i = 0; i < width; i++) {
      const netIdx = netIndices[i]!;
      if (netIdx < 0 || this.eligible[netIdx] === 0) {
        collisionMask |= 1 << i;
        continue;
      }
      const code = this.getNetCode(netIdx);
      if (code === DIGITAL_HIGH) {
        valueBits |= 1 << i;
        validMask |= 1 << i;
      } else if (code === DIGITAL_LOW) {
        validMask |= 1 << i;
      } else if (code === DIGITAL_ANALOG_FALLBACK) {
        collisionMask |= 1 << i;
      }
    }
    return {
      valueBits: valueBits >>> 0,
      validMask: validMask >>> 0,
      collisionMask: collisionMask >>> 0,
    };
  }

  /**
   * Coalesce a synchronous multi-pin burst against `DigitalNetBank`.
   * Returns a bitmask (in `fallbackMask` / array) or number of fallback slots written into
   * `outFallbackIndices`, and bumps `versionEpochBox[0]` at most once for the whole burst.
   */
  commitCoalescedBatch(
    slots: ArrayLike<number>,
    levels: ArrayLike<number>,
    railVoltages: ArrayLike<number | undefined>,
    resistances: ArrayLike<number>,
    intents: ArrayLike<readonly ResistorBranch[]>,
    count: number,
    versionEpochBox: Float64Array,
    switchedSolvesRef: { switchedSolves: number },
    outFallbackIndices: Int32Array,
    wakeParkedResource?: (resource: ResourceSlot) => void,
  ): number {
    if (count <= 0) return 0;
    let fallbackCount = 0;
    let anySampleChanged = false;
    let solves = 0;

    for (let i = 0; i < count; i++) {
      const res = this.applyPinDrive(
        slots[i]!,
        levels[i]!,
        railVoltages[i],
        resistances[i]!,
        intents[i]!,
        false,
        undefined,
        wakeParkedResource,
      );
      if (res < 0) {
        outFallbackIndices[fallbackCount++] = i;
      } else {
        solves++;
        if (res === 1) anySampleChanged = true;
      }
    }

    if (solves > 0) {
      switchedSolvesRef.switchedSolves += solves;
      this.coalescedBatches++;
      this.coalescedPins += solves;
    }
    if (anySampleChanged) {
      versionEpochBox[0]!++;
    }
    return fallbackCount;
  }

  /**
   * Write a synchronous masked bus word (`activeMask` bits set in `valueBits`, `hiZMask` released
   * to Hi-Z) across up to 32 pins in `group`, coalescing version epoch bumps and returning a
   * bitmask of pins that collided or require fallback.
   */
  writeBusWord(
    group: DigitalBusGroup,
    activeMask: number,
    valueBits: number,
    hiZMask: number,
    lowRailV: number | undefined,
    highRailV: number | undefined,
    resistanceOhms: number,
    lowIntent: readonly ResistorBranch[],
    highIntent: readonly ResistorBranch[],
    hiZIntent: readonly ResistorBranch[],
    versionEpochBox: Float64Array,
    switchedSolvesRef: { switchedSolves: number },
    wakeParkedResource?: (resource: ResourceSlot) => void,
  ): number {
    let fallbackBitMask = 0;
    let anySampleChanged = false;
    let solves = 0;
    let todo = (activeMask | hiZMask) & (group.width === 32 ? -1 : (1 << group.width) - 1);

    while (todo !== 0) {
      const lsb = todo & -todo;
      const bitIdx = 31 - Math.clz32(lsb);
      todo ^= lsb;

      const slot = group.slots[bitIdx]!;
      const isHiZ = (hiZMask & lsb) !== 0 && (activeMask & lsb) === 0;
      const isHigh = !isHiZ && (valueBits & lsb) !== 0;
      const level = isHiZ ? -1 : isHigh ? 1 : 0;
      const railV = isHiZ ? undefined : isHigh ? highRailV : lowRailV;
      const intent = isHiZ ? hiZIntent : isHigh ? highIntent : lowIntent;

      const res = this.applyPinDrive(
        slot,
        level,
        railV,
        resistanceOhms,
        intent,
        false,
        undefined,
        wakeParkedResource,
      );
      if (res < 0) {
        fallbackBitMask |= lsb;
      } else {
        solves++;
        if (res === 1) anySampleChanged = true;
      }
    }

    if (solves > 0) {
      switchedSolvesRef.switchedSolves += solves;
      this.coalescedBatches++;
      this.coalescedPins += solves;
    }
    if (anySampleChanged) {
      versionEpochBox[0]!++;
    }
    return fallbackBitMask >>> 0;
  }

  getLevelString(netIdx: number): 'low' | 'high' | 'unknown' {
    return levelFromCode(this.getNetCode(netIdx));
  }

  stats(): DigitalNetBankStats {
    return {
      netCount: this.netCount,
      eligibleNets: this.eligibleCount,
      digitalWrites: this.digitalWrites,
      coalescedBatches: this.coalescedBatches,
      coalescedPins: this.coalescedPins,
      collisions: this.collisions,
      fallbacks: this.fallbacks,
    };
  }
}
