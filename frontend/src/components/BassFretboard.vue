<script setup lang="ts">
import { computed } from "vue";
import { midiToNoteLetter, midiToNoteName } from "../util.ts";

export interface FretboardNote {
    string: number; // 1-based from lowest/thickest string (alphaTab convention)
    fret: number;
    midi: number;
    noteName: string;
    noteLetter: string;
    isDead?: boolean;
    isGhost?: boolean;
}

const props = withDefaults(
    defineProps<{
        tunings: number[]; // MIDI numbers from highest string (index 0) to lowest (index N-1)
        activeNotes: FretboardNote[];
        nextNotes: FretboardNote[];
        currentBar?: number;
        totalBars?: number;
        tempo?: number;
        maxFrets?: number;
    }>(),
    {
        currentBar: 1,
        totalBars: 1,
        tempo: 120,
        maxFrets: 20,
    },
);

const STRING_COLORS = ["#00b4d8", "#48cae4", "#ffd166", "#ef476f", "#06d6a0", "#a78bfa"];
const INLAY_FRETS = new Set([3, 5, 7, 9, 12, 15, 17, 19]);

/**
 * Rows from top (highest/thinnest string, e.g. G) to bottom (lowest/thickest string, e.g. E).
 */
const stringRows = computed(() => {
    const t = props.tunings && props.tunings.length > 0 ? props.tunings : [43, 38, 33, 28];
    return t.map((openMidi, idx) => {
        const stringNumber = t.length - idx; // alphaTab 1-based from bottom
        return {
            index: idx,
            stringNumber,
            openMidi,
            openNote: midiToNoteLetter(openMidi),
            openNoteFull: midiToNoteName(openMidi),
            color: STRING_COLORS[idx % STRING_COLORS.length],
        };
    });
});

const frets = computed(() => {
    const arr: number[] = [];
    for (let f = 0; f <= props.maxFrets; f++) {
        arr.push(f);
    }
    return arr;
});

function getActiveNote(stringNumber: number, fret: number): FretboardNote | undefined {
    return props.activeNotes.find((n) => n.string === stringNumber && n.fret === fret);
}

function getNextNote(stringNumber: number, fret: number): FretboardNote | undefined {
    return props.nextNotes.find((n) => n.string === stringNumber && n.fret === fret);
}

const tuningLabel = computed(() => {
    const t = props.tunings && props.tunings.length > 0 ? props.tunings : [43, 38, 33, 28];
    const letters = [...t].reverse().map((m) => midiToNoteLetter(m)).join("-");
    return `${letters} (${t.length}-str)`;
});

const activeSummary = computed(() => {
    if (!props.activeNotes.length) {
        return "—";
    }
    return props.activeNotes
        .map((n) => (n.isDead ? `X (S${n.string})` : `${n.noteName} · F${n.fret}`))
        .join("  |  ");
});

const nextSummary = computed(() => {
    if (!props.nextNotes.length) {
        return "—";
    }
    return props.nextNotes
        .map((n) => (n.isDead ? `X` : `${n.noteName} · F${n.fret}`))
        .join("  |  ");
});
</script>

<template>
    <div class="bass-fretboard-panel">
        <!-- Live Note HUD -->
        <div class="note-hud">
            <div class="hud-pill current">
                <span class="hud-label">CURRENT NOTE</span>
                <span class="hud-value">{{ activeSummary }}</span>
            </div>
            <div class="hud-pill next">
                <span class="hud-label">NEXT</span>
                <span class="hud-value">{{ nextSummary }}</span>
            </div>
            <div class="hud-meta">
                <span class="badge bg-dark border border-secondary me-2">Tuning: {{ tuningLabel }}</span>
                <span>Bar {{ currentBar }} / {{ totalBars }}</span>
                <span v-if="tempo" class="ms-3">{{ Math.round(tempo) }} BPM</span>
            </div>
        </div>

        <!-- Horizontal Fretboard -->
        <div class="fretboard-scroll">
            <div class="fretboard-grid">
                <!-- Fret Numbers Header -->
                <div class="fret-row header-row">
                    <div class="nut-label"></div>
                    <div
                        v-for="f in frets"
                        :key="'h-' + f"
                        class="fret-cell header-cell"
                        :class="{ 'is-nut': f === 0, 'has-inlay': INLAY_FRETS.has(f) }"
                    >
                        {{ f }}
                    </div>
                </div>

                <!-- Strings -->
                <div v-for="row in stringRows" :key="row.stringNumber" class="fret-row string-row">
                    <div class="nut-label" :title="row.openNoteFull">{{ row.openNote }}</div>
                    <div
                        v-for="f in frets"
                        :key="row.stringNumber + '-' + f"
                        class="fret-cell"
                        :class="{
                            'is-nut': f === 0,
                            'inlay-single': INLAY_FRETS.has(f) && f !== 12 && row.index === Math.floor(stringRows.length / 2),
                            'inlay-double': f === 12 && (row.index === 1 || row.index === stringRows.length - 2),
                        }"
                    >
                        <div class="string-wire" :style="{ height: `${1 + row.index * 0.45}px` }"></div>

                        <!-- Next Note Anticipation -->
                        <div
                            v-if="getNextNote(row.stringNumber, f) && !getActiveNote(row.stringNumber, f)"
                            class="note-marker next-marker"
                            :style="{ borderColor: row.color }"
                        >
                            <span>{{ getNextNote(row.stringNumber, f)?.noteLetter }}</span>
                        </div>

                        <!-- Active Note -->
                        <div
                            v-if="getActiveNote(row.stringNumber, f)"
                            class="note-marker active-marker"
                            :style="{ backgroundColor: row.color }"
                        >
                            <span class="note-letter">{{ getActiveNote(row.stringNumber, f)?.noteName }}</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped lang="scss">
.bass-fretboard-panel {
    background: #181c20;
    border: 1px solid #2e343b;
    border-radius: 10px;
    padding: 10px 14px;
    margin: 10px 0 14px 0;
    color: #e9ecef;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
}

.note-hud {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    margin-bottom: 10px;

    .hud-pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 4px 12px;
        border-radius: 999px;
        background: #23282e;
        border: 1px solid #343a40;

        &.current {
            border-color: #00b4d8;
            background: rgba(0, 180, 216, 0.14);

            .hud-value {
                color: #48cae4;
                font-weight: 700;
                font-size: 1rem;
            }
        }

        &.next {
            .hud-value {
                color: #adb5bd;
                font-weight: 600;
                font-size: 0.92rem;
            }
        }

        .hud-label {
            font-size: 0.68rem;
            letter-spacing: 0.06em;
            color: #8b949e;
            font-weight: 600;
        }
    }

    .hud-meta {
        margin-left: auto;
        font-size: 0.85rem;
        color: #9ba3ab;
        font-variant-numeric: tabular-nums;
    }
}

.fretboard-scroll {
    overflow-x: auto;
    padding-bottom: 4px;
}

.fretboard-grid {
    min-width: 760px;
    user-select: none;
}

.fret-row {
    display: grid;
    grid-template-columns: 32px repeat(21, minmax(32px, 1fr));
    align-items: center;

    &.header-row {
        margin-bottom: 4px;
    }
}

.nut-label {
    font-weight: 700;
    font-size: 0.8rem;
    text-align: center;
    color: #adb5bd;
}

.fret-cell {
    position: relative;
    height: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-right: 2px solid #495057;
    background: #20252b;

    &.is-nut {
        border-right: 5px solid #ced4da;
        background: #171a1e;
    }

    &.header-cell {
        height: 18px;
        background: transparent;
        border-right: none;
        font-size: 0.7rem;
        color: #6c757d;

        &.has-inlay {
            color: #adb5bd;
            font-weight: 700;
        }
    }

    &.inlay-single::before,
    &.inlay-double::before {
        content: "";
        position: absolute;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.12);
        z-index: 0;
    }
}

.string-wire {
    position: absolute;
    left: 0;
    right: 0;
    background: linear-gradient(180deg, #adb5bd, #6c757d);
    opacity: 0.7;
    z-index: 1;
}

.note-marker {
    position: relative;
    z-index: 2;
    min-width: 24px;
    height: 22px;
    padding: 0 5px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.72rem;
    font-weight: 700;
    transition: transform 0.08s ease;
}

.active-marker {
    color: #0b0e11;
    box-shadow: 0 0 12px rgba(72, 202, 228, 0.65);
    transform: scale(1.06);
}

.next-marker {
    background: rgba(24, 28, 32, 0.85);
    border: 2px dashed #48cae4;
    color: #ced4da;
    font-size: 0.68rem;
}
</style>
