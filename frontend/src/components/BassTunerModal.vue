<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { midiToFrequency, midiToNoteName } from "../util.ts";

const emit = defineEmits<{ (e: "close"): void }>();

const TARGET_STRINGS = [
    { label: "B0 (5c)", midi: 23, hz: 30.87 },
    { label: "E1", midi: 28, hz: 41.2 },
    { label: "A1", midi: 33, hz: 55.0 },
    { label: "D2", midi: 38, hz: 73.42 },
    { label: "G2", midi: 43, hz: 98.0 },
];

const active = ref(false);
const errorMsg = ref("");
const detectedNote = ref("—");
const detectedHz = ref(0);
const cents = ref(0);
const inTune = ref(false);

let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let stream: MediaStream | null = null;
let rafId = 0;

/**
 * Autocorrelation pitch detector tuned for electric bass (28 Hz .. 400 Hz).
 */
function autoCorrelate(buf: Float32Array, sampleRate: number): number {
    let rms = 0;
    for (let i = 0; i < buf.length; i++) {
        rms += buf[i] * buf[i];
    }
    rms = Math.sqrt(rms / buf.length);
    if (rms < 0.012) {
        return -1;
    }

    const minLag = Math.floor(sampleRate / 400);
    const maxLag = Math.min(Math.floor(buf.length / 2), Math.ceil(sampleRate / 28));

    let bestLag = -1;
    let bestCorr = 0;

    for (let lag = minLag; lag <= maxLag; lag++) {
        let sum = 0;
        let norm1 = 0;
        let norm2 = 0;
        for (let i = 0; i < buf.length - lag; i++) {
            const a = buf[i];
            const b = buf[i + lag];
            sum += a * b;
            norm1 += a * a;
            norm2 += b * b;
        }
        const denom = Math.sqrt(norm1 * norm2);
        const corr = denom > 0 ? sum / denom : 0;
        if (corr > bestCorr) {
            bestCorr = corr;
            bestLag = lag;
        }
    }

    if (bestLag === -1 || bestCorr < 0.72) {
        return -1;
    }
    return sampleRate / bestLag;
}

async function startTuner() {
    errorMsg.value = "";
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
            },
        });
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        audioCtx = new AudioCtx();
        const source = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 4096;
        source.connect(analyser);
        active.value = true;

        const buf = new Float32Array(analyser.fftSize);
        const loop = () => {
            if (!analyser || !audioCtx) {
                return;
            }
            analyser.getFloatTimeDomainData(buf);
            const hz = autoCorrelate(buf, audioCtx.sampleRate);
            if (hz > 0) {
                const midiFloat = 69 + 12 * Math.log2(hz / 440);
                const nearestMidi = Math.round(midiFloat);
                const diffCents = Math.round((midiFloat - nearestMidi) * 100);
                detectedNote.value = midiToNoteName(nearestMidi);
                detectedHz.value = Math.round(hz * 10) / 10;
                cents.value = Math.max(-50, Math.min(50, diffCents));
                inTune.value = Math.abs(diffCents) <= 5;
            }
            rafId = requestAnimationFrame(loop);
        };
        rafId = requestAnimationFrame(loop);
    } catch (e: unknown) {
        errorMsg.value = e instanceof Error ? e.message : "Could not access microphone";
    }
}

function stopTuner() {
    if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
    }
    if (stream) {
        stream.getTracks().forEach((t) => t.stop());
        stream = null;
    }
    if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
    }
    analyser = null;
    active.value = false;
}

function playReferenceTone(midi: number) {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.value = midiToFrequency(midi);
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(0.35, ctx.currentTime + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 1.4);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 1.45);
    osc.onended = () => ctx.close().catch(() => {});
}

onMounted(() => {
    startTuner();
});

onBeforeUnmount(() => {
    stopTuner();
});
</script>

<template>
    <div class="tuner-backdrop" @click.self="emit('close')">
        <div class="tuner-card">
            <div class="d-flex justify-content-between align-items-center mb-3">
                <h5 class="mb-0">Chromatic Bass Tuner</h5>
                <button class="btn-close btn-close-white" @click="emit('close')"></button>
            </div>

            <div v-if="errorMsg" class="alert alert-danger py-2 small">
                {{ errorMsg }}
            </div>

            <div class="tuner-display" :class="{ 'in-tune': inTune }">
                <div class="note-big">{{ detectedNote }}</div>
                <div class="hz-text">{{ detectedHz ? `${detectedHz} Hz` : "Play an open string..." }}</div>

                <div class="meter-track">
                    <div class="meter-center"></div>
                    <div class="meter-needle" :style="{ left: `${50 + cents}%` }"></div>
                </div>
                <div class="d-flex justify-content-between small text-secondary mt-1">
                    <span>-50 ¢ (Flat)</span>
                    <span :class="{ 'text-success fw-bold': inTune }">
                        {{ inTune ? "IN TUNE" : `${cents > 0 ? "+" : ""}${cents} ¢` }}
                    </span>
                    <span>+50 ¢ (Sharp)</span>
                </div>
            </div>

            <div class="mt-3">
                <div class="small text-secondary mb-2">Reference tones (click to play):</div>
                <div class="d-flex flex-wrap gap-2">
                    <button
                        v-for="s in TARGET_STRINGS"
                        :key="s.midi"
                        class="btn btn-sm btn-outline-info"
                        @click="playReferenceTone(s.midi)"
                    >
                        {{ s.label }} ({{ s.hz }} Hz)
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped lang="scss">
.tuner-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.7);
    z-index: 2100;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
}

.tuner-card {
    background: #1b1f24;
    color: #f8f9fa;
    border: 1px solid #343a40;
    border-radius: 12px;
    padding: 20px;
    width: 100%;
    max-width: 440px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
}

.tuner-display {
    text-align: center;
    padding: 16px;
    border-radius: 10px;
    background: #121519;
    border: 2px solid #2e343b;
    transition: border-color 0.15s;

    &.in-tune {
        border-color: #198754;
        box-shadow: 0 0 18px rgba(25, 135, 84, 0.35);

        .note-big {
            color: #20c997;
        }
    }

    .note-big {
        font-size: 3.4rem;
        font-weight: 800;
        line-height: 1.1;
        color: #48cae4;
    }

    .hz-text {
        font-size: 0.9rem;
        color: #9ba3ab;
        margin-bottom: 14px;
    }
}

.meter-track {
    position: relative;
    height: 12px;
    background: #2b3035;
    border-radius: 6px;
    overflow: hidden;

    .meter-center {
        position: absolute;
        left: 50%;
        top: 0;
        bottom: 0;
        width: 2px;
        background: #20c997;
        transform: translateX(-50%);
    }

    .meter-needle {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 8px;
        background: #ffc107;
        border-radius: 4px;
        transform: translateX(-50%);
        transition: left 0.08s linear;
    }
}
</style>
