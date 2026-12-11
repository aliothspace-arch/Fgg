import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSpokenLanguage, getTargetLanguage } from './languageDetect';
import {
  base64Pcm16ToFloat32,
  computePcmRms,
  computeWaveBarHeights,
  evaluateCurvilinearWaveOffset,
  float32ToPcm16Base64,
  smoothDamp,
  updatePeakHold,
} from './audioWaveMath';
import {
  createBlinkState,
  stepBlinkState,
  triggerBlink,
} from './blinkAnimation';

test('detectSpokenLanguage identifies Spanish utterances accurately', () => {
  assert.equal(detectSpokenLanguage('Hola, ¿cómo estás hoy?'), 'es');
  assert.equal(detectSpokenLanguage('Necesito ayuda con esto por favor'), 'es');
  assert.equal(detectSpokenLanguage('Buenos días, quiero un café'), 'es');
  assert.equal(detectSpokenLanguage('Estamos hablando de programación'), 'es');
});

test('detectSpokenLanguage identifies English utterances accurately', () => {
  assert.equal(detectSpokenLanguage("Hello, how are you doing today?"), 'en');
  assert.equal(detectSpokenLanguage("I'm looking for the nearest train station"), 'en');
  assert.equal(detectSpokenLanguage("Thank you very much for your help"), 'en');
  assert.equal(detectSpokenLanguage("What time does the meeting start?"), 'en');
});

test('detectSpokenLanguage falls back cleanly on ambiguous or empty strings', () => {
  assert.equal(detectSpokenLanguage('', 'es'), 'es');
  assert.equal(detectSpokenLanguage('   ', 'en'), 'en');
  assert.equal(detectSpokenLanguage('12345', 'es'), 'es');
  assert.equal(detectSpokenLanguage('12345', null), null);
});

test('getTargetLanguage returns opposite bilingual language', () => {
  assert.equal(getTargetLanguage('es'), 'en');
  assert.equal(getTargetLanguage('en'), 'es');
});

test('PCM16 base64 encode/decode round-trip preserves signal fidelity', () => {
  const input = new Float32Array([0, 0.5, -0.5, 0.99, -0.99, 0.125]);
  const encoded = float32ToPcm16Base64(input);
  const decoded = base64Pcm16ToFloat32(encoded);

  assert.equal(decoded.length, input.length);
  for (let i = 0; i < input.length; i++) {
    assert.ok(
      Math.abs(decoded[i] - input[i]) < 0.001,
      `Sample ${i} mismatch: ${decoded[i]} vs ${input[i]}`,
    );
  }
});

test('computePcmRms gates background noise and normalizes speech', () => {
  const silence = new Float32Array(128).fill(0.002);
  assert.equal(computePcmRms(silence), 0);

  const speech = new Float32Array(128);
  for (let i = 0; i < speech.length; i++) {
    speech[i] = Math.sin(i * 0.2) * 0.25;
  }
  const rms = computePcmRms(speech);
  assert.ok(rms > 0.2 && rms <= 1, `Expected bounded speech RMS, got ${rms}`);
});

test('computeWaveBarHeights differentiates active vs idle lateral waves', () => {
  const idleBars = new Float32Array(44);
  const activeBars = new Float32Array(44);

  computeWaveBarHeights(idleBars, 1.2, 0.8, false);
  computeWaveBarHeights(activeBars, 1.2, 0.8, true);

  const idleMax = Math.max(...idleBars);
  const activeMax = Math.max(...activeBars);

  assert.ok(idleMax < 0.45, `Idle bar max should stay calm (<0.45), got ${idleMax}`);
  assert.ok(activeMax > 0.75, `Active bar max should surge (>0.75), got ${activeMax}`);
  assert.ok(activeBars[22] > activeBars[0], 'Center bars should peak higher than edges');
});

test('evaluateCurvilinearWaveOffset tapers cleanly to zero at tips and expands on voice energy', () => {
  const startTip = evaluateCurvilinearWaveOffset(0, 1.5, 0.85, true);
  const endTip = evaluateCurvilinearWaveOffset(1, 1.5, 0.85, true);
  assert.ok(Math.abs(startTip.centerY) < 1e-6 && startTip.halfWidth < 1e-6);
  assert.ok(Math.abs(endTip.centerY) < 1e-6 && endTip.halfWidth < 1e-6);

  const idleCenter = evaluateCurvilinearWaveOffset(0.5, 1.5, 0, false);
  const activeCenter = evaluateCurvilinearWaveOffset(0.5, 1.5, 0.9, true);
  assert.ok(activeCenter.halfWidth > idleCenter.halfWidth * 2.5);
});

test('updatePeakHold rises instantly and decays smoothly', () => {
  const peaks = new Float32Array([0.2, 0.2]);
  const spike = new Float32Array([1.4, 0.5]);
  updatePeakHold(peaks, spike, 0.016, 1.0);
  assert.ok(Math.abs(peaks[0] - 1.4) < 0.0001);
  assert.ok(Math.abs(peaks[1] - 0.5) < 0.0001);

  const drop = new Float32Array([0.1, 0.1]);
  updatePeakHold(peaks, drop, 0.1, 1.0);
  assert.ok(Math.abs(peaks[0] - 1.3) < 0.001);
  assert.ok(Math.abs(peaks[1] - 0.4) < 0.001);
});

test('smoothDamp converges monotonically toward target', () => {
  let val = 0;
  for (let i = 0; i < 10; i++) {
    const next = smoothDamp(val, 1, 10, 0.016);
    assert.ok(next > val && next <= 1);
    val = next;
  }
});

test('blink state machine snaps closed faster than it opens and returns to 0', () => {
  const blink = createBlinkState(0.1, 12345);
  assert.equal(stepBlinkState(blink, 0.05), 0);

  triggerBlink(blink);
  assert.equal(blink.phase, 'closing');

  let peak = 0;
  let closingSteps = 0;
  let openingSteps = 0;
  for (let i = 0; i < 40; i++) {
    const c = stepBlinkState(blink, 0.016);
    peak = Math.max(peak, c);
    const phase: string = blink.phase;
    if (phase === 'closing') closingSteps++;
    if (phase === 'opening') openingSteps++;
    if (phase === 'open' && peak === 1) break;
  }

  assert.equal(peak, 1);
  assert.ok(openingSteps > closingSteps, `Opening (${openingSteps}) should be slower than closing (${closingSteps})`);
  assert.equal(blink.phase, 'open');
  assert.equal(blink.closure, 0);
});


