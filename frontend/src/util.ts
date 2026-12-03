import * as alphaTab from "@coderline/alphatab";
export type Bar = alphaTab.model.Bar;

export enum KeySignatureMinor {
    Abm = -7,
    Ebm = -6,
    Bbm = -5,
    Fm = -4,
    Cm = -3,
    Gm = -2,
    Dm = -1,
    Am = 0,
    Em = 1,
    Bm = 2,
    FSharpm = 3,
    CSharpm = 4,
    GSharpm = 5,
    DSharpm = 6,
    ASharpm = 7,
}

export function getKeySignature(bar: Bar): string {
    // "Major" or "Minor"
    const type = alphaTab.model.KeySignatureType[bar.keySignatureType];

    let key: string = "";
    if (bar.keySignatureType == alphaTab.model.KeySignatureType.Major) {
        key = alphaTab.model.KeySignature[bar.keySignature];
    } else {
        key = KeySignatureMinor[bar.keySignature];
    }

    key = key.replace("Sharp", "#");
    return `${key} (${type})`;
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/**
 * Convert a MIDI note number to note name + octave (e.g. 28 -> "E1").
 */
export function midiToNoteName(midi: number): string {
    const safeMidi = Math.max(0, Math.min(127, Math.round(midi)));
    const note = NOTE_NAMES[safeMidi % 12];
    const octave = Math.floor(safeMidi / 12) - 1;
    return `${note}${octave}`;
}

/**
 * Convert a MIDI note number to note letter without octave (e.g. 28 -> "E").
 */
export function midiToNoteLetter(midi: number): string {
    const safeMidi = Math.max(0, Math.min(127, Math.round(midi)));
    return NOTE_NAMES[safeMidi % 12];
}

/**
 * Convert a MIDI note number to frequency in Hz (A4 = 440 Hz).
 */
export function midiToFrequency(midi: number): number {
    return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Extract a YouTube video ID from any standard YouTube URL or a raw 11-char ID.
 * Supports youtube.com/watch?v=, music.youtube.com, youtu.be/, /shorts/, /live/, /embed/.
 */
export function extractYoutubeVideoID(input: string): string {
    const trimmed = (input || "").trim();
    if (!trimmed) {
        throw new Error("Please enter a YouTube URL or video ID");
    }

    // Raw 11-character video ID
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
        return trimmed;
    }

    let url: URL;
    try {
        url = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    } catch {
        throw new Error("Invalid YouTube URL");
    }

    const host = url.hostname.replace(/^www\./, "").toLowerCase();

    if (host === "youtu.be") {
        const id = url.pathname.split("/").filter(Boolean)[0];
        if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) {
            return id;
        }
        throw new Error("Invalid youtu.be URL");
    }

    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
        const v = url.searchParams.get("v");
        if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) {
            return v;
        }
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length >= 2 && ["shorts", "live", "embed", "v"].includes(parts[0])) {
            if (/^[a-zA-Z0-9_-]{11}$/.test(parts[1])) {
                return parts[1];
            }
        }
        throw new Error("Could not find YouTube video ID in URL");
    }

    throw new Error("Invalid YouTube URL");
}
