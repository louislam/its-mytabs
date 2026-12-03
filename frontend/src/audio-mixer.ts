import { midiToFrequency } from "./util.ts";

/**
 * Lightweight Web Audio electric-bass guide synthesizer.
 * Used to overlay adjustable bass notes on top of YouTube or muted tracks
 * when alphaTab is in EnabledExternalMedia mode.
 */
export class BassSynthGuide {
    private ctx: AudioContext | null = null;
    private masterGain: GainNode | null = null;
    private activeNodes: Set<{ stop: () => void }> = new Set();
    private volume = 0; // 0.0 to 1.5

    private ensureContext(): AudioContext | null {
        if (typeof window === "undefined") {
            return null;
        }
        if (!this.ctx) {
            const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
            if (!AudioCtx) {
                return null;
            }
            this.ctx = new AudioCtx();
            this.masterGain = this.ctx.createGain();
            this.masterGain.gain.value = this.volume;
            this.masterGain.connect(this.ctx.destination);
        }
        if (this.ctx.state === "suspended") {
            this.ctx.resume().catch(() => {});
        }
        return this.ctx;
    }

    setVolume(vol: number): void {
        this.volume = Math.max(0, Math.min(1.5, vol));
        if (this.masterGain && this.ctx) {
            this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
        }
    }

    getVolume(): number {
        return this.volume;
    }

    stopAll(): void {
        for (const node of this.activeNodes) {
            try {
                node.stop();
            } catch {
                // ignore already stopped
            }
        }
        this.activeNodes.clear();
    }

    /**
     * Play the bass notes in a beat.
     * @param midiNotes Array of MIDI note numbers (e.g. [28] for open E1)
     * @param durationSec Approximate note duration in seconds
     */
    playNotes(midiNotes: number[], durationSec = 0.45): void {
        if (this.volume <= 0.01 || !midiNotes.length) {
            return;
        }

        const ctx = this.ensureContext();
        if (!ctx || !this.masterGain) {
            return;
        }

        const now = ctx.currentTime;
        const safeDuration = Math.max(0.12, Math.min(2.5, durationSec));

        // Monophonic bass feel: gently release previous notes
        this.stopAll();

        for (const midi of midiNotes) {
            const freq = midiToFrequency(midi);
            if (!Number.isFinite(freq) || freq <= 0) {
                continue;
            }

            const osc1 = ctx.createOscillator();
            const osc2 = ctx.createOscillator();
            const filter = ctx.createBiquadFilter();
            const env = ctx.createGain();

            osc1.type = "triangle";
            osc1.frequency.setValueAtTime(freq, now);

            osc2.type = "sawtooth";
            osc2.frequency.setValueAtTime(freq, now);

            filter.type = "lowpass";
            filter.frequency.setValueAtTime(Math.min(1400, freq * 6), now);
            filter.frequency.exponentialRampToValueAtTime(Math.max(180, freq * 2.2), now + safeDuration);
            filter.Q.value = 1.5;

            const noteGain = 0.45 / Math.sqrt(midiNotes.length);
            env.gain.setValueAtTime(0.0001, now);
            env.gain.linearRampToValueAtTime(noteGain, now + 0.012);
            env.gain.exponentialRampToValueAtTime(noteGain * 0.55, now + Math.min(0.12, safeDuration * 0.4));
            env.gain.exponentialRampToValueAtTime(0.0001, now + safeDuration);

            const osc2Gain = ctx.createGain();
            osc2Gain.gain.value = 0.25;

            osc1.connect(filter);
            osc2.connect(osc2Gain);
            osc2Gain.connect(filter);
            filter.connect(env);
            env.connect(this.masterGain);

            osc1.start(now);
            osc2.start(now);
            osc1.stop(now + safeDuration + 0.03);
            osc2.stop(now + safeDuration + 0.03);

            const handle = {
                stop: () => {
                    const t = ctx.currentTime;
                    env.gain.cancelScheduledValues(t);
                    env.gain.setTargetAtTime(0.0001, t, 0.015);
                    osc1.stop(t + 0.05);
                    osc2.stop(t + 0.05);
                },
            };

            this.activeNodes.add(handle);
            osc1.onended = () => {
                this.activeNodes.delete(handle);
            };
        }
    }

    dispose(): void {
        this.stopAll();
        if (this.ctx) {
            this.ctx.close().catch(() => {});
            this.ctx = null;
            this.masterGain = null;
        }
    }
}

/**
 * Web Audio low-shelf EQ attached to an HTMLAudioElement so unseparated
 * audio files can still have their bass frequencies boosted or attenuated.
 */
export class AudioBassEQ {
    private ctx: AudioContext | null = null;
    private bassFilter: BiquadFilterNode | null = null;
    private connectedElement: HTMLAudioElement | null = null;

    attach(audioEl: HTMLAudioElement): void {
        if (this.connectedElement === audioEl) {
            if (this.ctx?.state === "suspended") {
                this.ctx.resume().catch(() => {});
            }
            return;
        }

        try {
            const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
            if (!AudioCtx) {
                return;
            }
            this.ctx = new AudioCtx();
            const source = this.ctx.createMediaElementSource(audioEl);
            this.bassFilter = this.ctx.createBiquadFilter();
            this.bassFilter.type = "lowshelf";
            this.bassFilter.frequency.value = 180;
            this.bassFilter.gain.value = 0;

            source.connect(this.bassFilter);
            this.bassFilter.connect(this.ctx.destination);
            this.connectedElement = audioEl;
        } catch (e) {
            console.warn("AudioBassEQ attach skipped:", e);
        }
    }

    /**
     * Map bassVolume (0.0 .. 1.5) to dB gain (-18 dB .. +9 dB).
     * 1.0 -> 0 dB (neutral).
     */
    setBassLevel(level: number): void {
        if (!this.bassFilter || !this.ctx) {
            return;
        }
        if (this.ctx.state === "suspended") {
            this.ctx.resume().catch(() => {});
        }
        let db = 0;
        if (level < 1) {
            db = (level - 1) * 18; // 0 -> -18 dB, 1 -> 0 dB
        } else {
            db = (level - 1) * 18; // 1.5 -> +9 dB
        }
        this.bassFilter.gain.setTargetAtTime(db, this.ctx.currentTime, 0.02);
    }

    dispose(): void {
        if (this.ctx) {
            this.ctx.close().catch(() => {});
            this.ctx = null;
            this.bassFilter = null;
            this.connectedElement = null;
        }
    }
}
