export interface BlinkControllerState {
  /** Current normalized eyelid closure [0 = fully open, 1 = fully closed]. */
  closure: number;
  /** Seconds remaining until next natural blink triggers. */
  cooldownSec: number;
  /** Current phase within an active blink cycle, or 'open'. */
  phase: 'open' | 'closing' | 'hold' | 'opening';
  /** Elapsed seconds within the current phase. */
  phaseElapsedSec: number;
  /** Pending double-blink queue (1 = follow-up blink will fire shortly). */
  queuedDoubleBlinks: number;
  /** Deterministic PRNG seed for natural irregular intervals. */
  rngState: number;
}

const CLOSE_DURATION_SEC = 0.068;
const HOLD_DURATION_SEC = 0.036;
const OPEN_DURATION_SEC = 0.148;

function nextPseudoRandom(seed: number): { value: number; nextSeed: number } {
  // Linear congruential generator (fast, zero allocations, deterministic)
  const nextSeed = (seed * 1664525 + 1013904223) >>> 0;
  return { value: nextSeed / 0xffffffff, nextSeed };
}

export function createBlinkState(initialCooldownSec = 1.6, seed = 424242): BlinkControllerState {
  return {
    closure: 0,
    cooldownSec: initialCooldownSec,
    phase: 'open',
    phaseElapsedSec: 0,
    queuedDoubleBlinks: 0,
    rngState: seed >>> 0,
  };
}

/**
 * Triggers a natural communicative blink (e.g., on speaker turn change) if eyes are open.
 */
export function triggerBlink(state: BlinkControllerState, allowDouble = false): void {
  if (state.phase !== 'open') return;
  state.phase = 'closing';
  state.phaseElapsedSec = 0;
  if (allowDouble) {
    const r = nextPseudoRandom(state.rngState);
    state.rngState = r.nextSeed;
    state.queuedDoubleBlinks = r.value < 0.22 ? 1 : 0;
  }
}

/**
 * Advances realistic eyelid biomechanics (fast snap close, brief hold, smooth ease-out open,
 * natural irregular intervals, and occasional double-blinks).
 */
export function stepBlinkState(state: BlinkControllerState, dt: number): number {
  const safeDt = Math.max(0, Math.min(dt, 0.08));

  if (state.phase === 'open') {
    state.closure = 0;
    state.cooldownSec -= safeDt;
    if (state.cooldownSec <= 0) {
      state.phase = 'closing';
      state.phaseElapsedSec = 0;
      if (state.queuedDoubleBlinks === 0) {
        const r = nextPseudoRandom(state.rngState);
        state.rngState = r.nextSeed;
        state.queuedDoubleBlinks = r.value < 0.18 ? 1 : 0;
      }
    }
    return 0;
  }

  state.phaseElapsedSec += safeDt;

  if (state.phase === 'closing') {
    const t = Math.min(1, state.phaseElapsedSec / CLOSE_DURATION_SEC);
    // Accelerating downward snap (orbicularis oculi)
    state.closure = t * t;
    if (t >= 1) {
      state.phase = 'hold';
      state.phaseElapsedSec = 0;
      state.closure = 1;
    }
    return state.closure;
  }

  if (state.phase === 'hold') {
    state.closure = 1;
    if (state.phaseElapsedSec >= HOLD_DURATION_SEC) {
      state.phase = 'opening';
      state.phaseElapsedSec = 0;
    }
    return 1;
  }

  // 'opening' phase: smooth decelerating lift (levator palpebrae)
  const t = Math.min(1, state.phaseElapsedSec / OPEN_DURATION_SEC);
  state.closure = Math.pow(1 - t, 2.35);

  if (t >= 1) {
    state.phase = 'open';
    state.phaseElapsedSec = 0;
    state.closure = 0;

    if (state.queuedDoubleBlinks > 0) {
      state.queuedDoubleBlinks -= 1;
      state.cooldownSec = 0.15;
    } else {
      const r = nextPseudoRandom(state.rngState);
      state.rngState = r.nextSeed;
      // Irregular human-like blink interval between 2.3s and 5.1s
      state.cooldownSec = 2.3 + r.value * 2.8;
    }
  }

  return state.closure;
}
