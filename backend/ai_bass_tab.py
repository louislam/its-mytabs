#!/usr/bin/env python3
"""
AI Electric Bass Tab Generator for BassTab.

Pipeline (orchestrated by backend/ai_tab.ts):
  1. `download`   : extract the YouTube audio to a temporary WAV (never stores the video).
  2. (Deno)       : Demucs htdemucs_6s isolates the pure bass stem.
  3. `transcribe` : Spotify Basic Pitch detects bass notes (onset/offset/pitch) on the
                    isolated stem, beats are tracked on the full mix, notes are quantized
                    to a 16th-note grid aligned to the detected downbeat, fingering is
                    optimized on the fretboard and a MusicXML tab is exported.

Progress is reported as one JSON object per line on stdout.
"""

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from xml.dom import minidom

# Numba (used by librosa) needs a writable cache dir for the non-root Docker user
os.environ.setdefault("NUMBA_CACHE_DIR", os.path.join(tempfile.gettempdir(), "numba_cache"))
os.makedirs(os.environ["NUMBA_CACHE_DIR"], exist_ok=True)

import numpy as np  # noqa: E402

TUNINGS = {
    # (musicxml string number, open MIDI, step, octave) from highest to lowest string
    "standard4": [(1, 43, "G", 2), (2, 38, "D", 2), (3, 33, "A", 1), (4, 28, "E", 1)],
    "dropd": [(1, 43, "G", 2), (2, 38, "D", 2), (3, 33, "A", 1), (4, 26, "D", 1)],
    "eb4": [(1, 42, "F#", 2), (2, 37, "C#", 2), (3, 32, "G#", 1), (4, 27, "D#", 1)],
    "standard5": [(1, 43, "G", 2), (2, 38, "D", 2), (3, 33, "A", 1), (4, 28, "E", 1), (5, 23, "B", 0)],
}
BASS_STRINGS = TUNINGS["standard4"]
MAX_FRET = 20

# 16th-note grid: 4 divisions per quarter, 16 slots per 4/4 bar
DIVISIONS = 4
SLOTS_PER_BAR = 16

NOTE_STEPS = [
    ("C", 0), ("C", 1), ("D", 0), ("D", 1), ("E", 0), ("F", 0),
    ("F", 1), ("G", 0), ("G", 1), ("A", 0), ("A", 1), ("B", 0),
]

# (duration in 16ths, MusicXML type, dotted)
DURATIONS = [
    (16, "whole", False),
    (12, "half", True),
    (8, "half", False),
    (6, "quarter", True),
    (4, "quarter", False),
    (3, "eighth", True),
    (2, "eighth", False),
    (1, "16th", False),
]


def emit(phase: str, progress: int, message: str, **extra):
    print(json.dumps({"phase": phase, "progress": progress, "message": message, **extra}, ensure_ascii=False), flush=True)


# ---------------------------------------------------------------------------
# Step 1: audio download
# ---------------------------------------------------------------------------

def download_youtube_audio(video_id: str, out_wav: str):
    emit("download", 5, "Extrayendo audio de YouTube...")
    base = os.path.splitext(out_wav)[0]
    cmd = [
        "yt-dlp", "-f", "bestaudio/best", "--no-playlist",
        "--extract-audio", "--audio-format", "wav",
        "--postprocessor-args", "ffmpeg:-ac 2 -ar 44100",
        "-o", base + ".%(ext)s",
        f"https://www.youtube.com/watch?v={video_id}",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        lines = (proc.stderr or proc.stdout or "yt-dlp failed").strip().splitlines()
        raise RuntimeError(lines[-1] if lines else "yt-dlp failed")
    if not os.path.exists(base + ".wav"):
        raise RuntimeError("No se pudo generar el audio temporal")
    if base + ".wav" != out_wav:
        os.replace(base + ".wav", out_wav)
    emit("download", 100, "Audio extraído", path=out_wav)


# ---------------------------------------------------------------------------
# Step 3: transcription helpers
# ---------------------------------------------------------------------------

def fit_beat_grid(beat_times: np.ndarray, fallback_bpm: float):
    """Least-squares constant-tempo grid through the tracked beats -> (period_s, origin_s)."""
    if len(beat_times) < 8:
        period = 60.0 / fallback_bpm
        return period, float(beat_times[0]) if len(beat_times) else 0.0

    diffs = np.diff(beat_times)
    period = float(np.median(diffs))
    # Assign each beat an integer index relative to the first beat (robust to missed beats)
    idx = np.round((beat_times - beat_times[0]) / period)
    A = np.vstack([idx, np.ones_like(idx)]).T
    slope, intercept = np.linalg.lstsq(A, beat_times, rcond=None)[0]
    period = float(slope)

    # Keep tempo in a playable 65-175 BPM range (beat trackers often double/halve)
    bpm = 60.0 / period
    while bpm > 175:
        period *= 2
        bpm = 60.0 / period
    while bpm < 65:
        period /= 2
        bpm = 60.0 / period
    return period, float(intercept)


def clamp_to_bass_range(midi: int) -> int:
    lo = BASS_STRINGS[-1][1]
    hi = BASS_STRINGS[0][1] + 15
    while midi < lo:
        midi += 12
    while midi > hi:
        midi -= 12
    return midi


def to_monophonic(notes):
    """Bass lines are (almost always) monophonic: resolve overlapping detections."""
    notes = sorted(notes, key=lambda n: (n["start"], n["pitch"]))
    out = []
    for n in notes:
        if out and n["start"] - out[-1]["start"] < 0.045:
            prev = out[-1]
            interval = abs(n["pitch"] - prev["pitch"])
            lower, higher = (n, prev) if n["pitch"] < prev["pitch"] else (prev, n)
            # Upper octave/fifth is usually a harmonic of the real (lower) bass note
            if interval in (7, 12, 19, 24) and lower["amp"] >= 0.5 * higher["amp"]:
                out[-1] = lower
            elif n["amp"] > prev["amp"]:
                out[-1] = n
            continue
        out.append(n)
    # Cut each note at the next onset
    for i in range(len(out) - 1):
        out[i]["end"] = min(out[i]["end"], out[i + 1]["start"])
    return [n for n in out if n["end"] - n["start"] >= 0.04]


def split_repeated_notes(notes, onset_times):
    """Basic Pitch can merge fast repeated same-pitch notes (e.g. driving 8ths); split on stem onsets."""
    result = []
    for n in notes:
        inner = [t for t in onset_times if n["start"] + 0.08 < t < n["end"] - 0.06]
        if not inner:
            result.append(n)
            continue
        cuts = [n["start"]] + inner + [n["end"]]
        for a, b in zip(cuts[:-1], cuts[1:]):
            result.append({**n, "start": a, "end": b})
    return result


def fix_octave_jumps(notes, window=4):
    """Pull isolated octave jumps (typical harmonic errors) back to the local register."""
    pitches = [n["pitch"] for n in notes]
    for i, n in enumerate(notes):
        lo, hi = max(0, i - window), min(len(notes), i + window + 1)
        neigh = pitches[lo:i] + pitches[i + 1:hi]
        if not neigh:
            continue
        med = float(np.median(neigh))
        if n["pitch"] - med >= 10 and n["pitch"] - 12 >= BASS_STRINGS[-1][1]:
            n["pitch"] -= 12
        elif med - n["pitch"] >= 10:
            n["pitch"] += 12
    return notes


def drop_leading_noise(notes, bar_len):
    """Skip sparse/isolated detections before the bass actually comes in."""
    starts = [n["start"] for n in notes]
    for i, s in enumerate(starts):
        dense = sum(1 for t in starts[i:i + 12] if t <= s + 2 * bar_len)
        if dense >= 6:
            return notes[i:]
    return notes


def drop_isolated_weak(notes, beat):
    """Remove weak notes with no neighbour within one beat (bleed / noise)."""
    if not notes:
        return notes
    amps = np.array([n["amp"] for n in notes])
    weak = float(np.percentile(amps, 30))
    out = []
    for i, n in enumerate(notes):
        prev_gap = n["start"] - notes[i - 1]["end"] if i > 0 else 1e9
        next_gap = notes[i + 1]["start"] - n["end"] if i < len(notes) - 1 else 1e9
        if n["amp"] < weak and prev_gap > beat and next_gap > beat:
            continue
        out.append(n)
    return out
def choose_positions(midis):
    """Viterbi fingering optimizer minimizing hand movement. Returns [(string, fret)]."""
    if not midis:
        return []

    def candidates(m):
        opts = [(s, m - o) for (s, o, _, _) in BASS_STRINGS if 0 <= m - o <= MAX_FRET]
        if not opts:
            s, o, _, _ = BASS_STRINGS[-1]
            opts = [(s, max(0, min(MAX_FRET, m - o)))]
        return opts

    cands = [candidates(m) for m in midis]
    dp = [[f * 0.3 for (_, f) in cands[0]]]
    back = [[-1] * len(cands[0])]
    for k in range(1, len(cands)):
        row, brow = [], []
        for s2, f2 in cands[k]:
            best, bj = float("inf"), 0
            for j, (s1, f1) in enumerate(cands[k - 1]):
                fret_dist = 0.0 if (f1 == 0 or f2 == 0) else abs(f2 - f1)
                cost = dp[k - 1][j] + fret_dist + abs(s2 - s1) * 0.5 + max(0, f2 - 12) * 0.4
                if cost < best:
                    best, bj = cost, j
            row.append(best)
            brow.append(bj)
        dp.append(row)
        back.append(brow)

    idx = int(np.argmin(dp[-1]))
    chosen = [None] * len(cands)
    for k in range(len(cands) - 1, -1, -1):
        chosen[k] = cands[k][idx]
        idx = back[k][idx]
    return chosen


def midi_to_pitch(midi: int):
    step, alter = NOTE_STEPS[midi % 12]
    return step, alter, (midi // 12) - 1


def split_segment(pos: int, length: int):
    """Split a segment inside a bar into standard (optionally dotted) note values."""
    pieces = []
    while length > 0:
        for d, ntype, dotted in DURATIONS:
            if d > length:
                continue
            if d == 16 and pos != 0:
                continue
            if d in (8, 12) and pos % 4 != 0:
                continue
            if d in (4, 6) and pos % 2 != 0:
                continue
            if d in (2, 3) and pos % 2 != 0 and d != 2:
                continue
            pieces.append((d, ntype, dotted))
            pos += d
            length -= d
            break
    return pieces


# ---------------------------------------------------------------------------
# MusicXML export
# ---------------------------------------------------------------------------

def build_musicxml(events, total_slots, bpm, title, artist):
    """
    events: list of dicts {start, dur, midi, string, fret} in 16th slots (non-overlapping, sorted).
    """
    total_slots = max(SLOTS_PER_BAR, int(math.ceil(total_slots / SLOTS_PER_BAR)) * SLOTS_PER_BAR)
    num_bars = total_slots // SLOTS_PER_BAR

    root = ET.Element("score-partwise", version="3.1")
    ET.SubElement(ET.SubElement(root, "work"), "work-title").text = title or "AI Bass Tab"
    ident = ET.SubElement(root, "identification")
    ET.SubElement(ident, "creator", type="composer").text = artist or "BassTab AI"

    part_list = ET.SubElement(root, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    ET.SubElement(score_part, "part-name").text = "Electric Bass"
    midi_inst = ET.SubElement(score_part, "midi-instrument", id="P1-I1")
    ET.SubElement(midi_inst, "midi-channel").text = "1"
    ET.SubElement(midi_inst, "midi-program").text = "34"

    part = ET.SubElement(root, "part", id="P1")

    # Split events at bar lines -> per-bar segments with tie flags
    per_bar = [[] for _ in range(num_bars)]
    for ev in events:
        s, remaining = ev["start"], ev["dur"]
        first = True
        while remaining > 0:
            bar = s // SLOTS_PER_BAR
            if bar >= num_bars:
                break
            pos = s % SLOTS_PER_BAR
            seg = min(remaining, SLOTS_PER_BAR - pos)
            per_bar[bar].append({**ev, "pos": pos, "len": seg, "tie_in": not first, "tie_out": remaining - seg > 0})
            s += seg
            remaining -= seg
            first = False

    def add_rest(measure, d, ntype, dotted):
        note = ET.SubElement(measure, "note")
        ET.SubElement(note, "rest")
        ET.SubElement(note, "duration").text = str(d)
        ET.SubElement(note, "type").text = ntype
        if dotted:
            ET.SubElement(note, "dot")

    def add_note(measure, ev, d, ntype, dotted, tie_start, tie_stop):
        note = ET.SubElement(measure, "note")
        step, alter, octave = midi_to_pitch(ev["midi"])
        pitch = ET.SubElement(note, "pitch")
        ET.SubElement(pitch, "step").text = step
        if alter:
            ET.SubElement(pitch, "alter").text = str(alter)
        ET.SubElement(pitch, "octave").text = str(octave)
        ET.SubElement(note, "duration").text = str(d)
        if tie_stop:
            ET.SubElement(note, "tie", type="stop")
        if tie_start:
            ET.SubElement(note, "tie", type="start")
        ET.SubElement(note, "type").text = ntype
        if dotted:
            ET.SubElement(note, "dot")
        notations = ET.SubElement(note, "notations")
        if tie_stop:
            ET.SubElement(notations, "tied", type="stop")
        if tie_start:
            ET.SubElement(notations, "tied", type="start")
        technical = ET.SubElement(notations, "technical")
        ET.SubElement(technical, "string").text = str(ev["string"])
        ET.SubElement(technical, "fret").text = str(ev["fret"])

    for b in range(num_bars):
        measure = ET.SubElement(part, "measure", number=str(b + 1))
        if b == 0:
            attrs = ET.SubElement(measure, "attributes")
            ET.SubElement(attrs, "divisions").text = str(DIVISIONS)
            ET.SubElement(ET.SubElement(attrs, "key"), "fifths").text = "0"
            time_el = ET.SubElement(attrs, "time")
            ET.SubElement(time_el, "beats").text = "4"
            ET.SubElement(time_el, "beat-type").text = "4"
            clef = ET.SubElement(attrs, "clef")
            ET.SubElement(clef, "sign").text = "TAB"
            ET.SubElement(clef, "line").text = "5"
            staff_details = ET.SubElement(attrs, "staff-details")
            ET.SubElement(staff_details, "staff-lines").text = str(len(BASS_STRINGS))
            for line_num, (_, _, step, octave) in enumerate(reversed(BASS_STRINGS), start=1):
                st = ET.SubElement(staff_details, "staff-tuning", line=str(line_num))
                ET.SubElement(st, "tuning-step").text = step[0]
                if len(step) > 1 and step[1] == "#":
                    ET.SubElement(st, "tuning-alter").text = "1"
                ET.SubElement(st, "tuning-octave").text = str(octave)

            direction = ET.SubElement(measure, "direction", placement="above")
            metronome = ET.SubElement(ET.SubElement(direction, "direction-type"), "metronome")
            ET.SubElement(metronome, "beat-unit").text = "quarter"
            ET.SubElement(metronome, "per-minute").text = str(int(round(bpm)))
            ET.SubElement(direction, "sound", tempo=f"{bpm:.3f}")

        cursor = 0
        for seg in sorted(per_bar[b], key=lambda x: x["pos"]):
            if seg["pos"] > cursor:
                for d, ntype, dotted in split_segment(cursor, seg["pos"] - cursor):
                    add_rest(measure, d, ntype, dotted)
            pieces = split_segment(seg["pos"], seg["len"])
            for i, (d, ntype, dotted) in enumerate(pieces):
                tie_stop = seg["tie_in"] or i > 0
                tie_start = seg["tie_out"] or i < len(pieces) - 1
                add_note(measure, seg, d, ntype, dotted, tie_start, tie_stop)
            cursor = seg["pos"] + seg["len"]
        if cursor < SLOTS_PER_BAR:
            for d, ntype, dotted in split_segment(cursor, SLOTS_PER_BAR - cursor):
                add_rest(measure, d, ntype, dotted)

    raw = ET.tostring(root, encoding="utf-8")
    return minidom.parseString(raw).toprettyxml(indent="  ", encoding="utf-8").decode("utf-8")


# ---------------------------------------------------------------------------
# Step 3: transcription
# ---------------------------------------------------------------------------

def transcribe(bass_path: str, mix_path: str, output_xml: str, title: str, artist: str):
    import librosa
    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch.inference import predict

    emit("transcribe", 5, "Detectando tempo y pulsos de la canción...")
    y_mix, sr = librosa.load(mix_path, sr=22050, mono=True)
    duration = len(y_mix) / sr
    if duration < 2.0:
        raise RuntimeError("El audio es demasiado corto para transcribir")
    tempo, beat_times = librosa.beat.beat_track(y=y_mix, sr=sr, units="time", start_bpm=110, tightness=120)
    tempo = float(np.atleast_1d(tempo)[0]) if tempo is not None else 120.0
    period, origin = fit_beat_grid(np.asarray(beat_times, dtype=float), tempo or 120.0)
    bpm = 60.0 / period

    emit("transcribe", 25, f"Detectando notas del bajo con Basic Pitch ({bpm:.0f} BPM)...")
    _, _, note_events = predict(
        bass_path,
        ICASSP_2022_MODEL_PATH,
        onset_threshold=0.45,
        frame_threshold=0.28,
        minimum_note_length=60,
        minimum_frequency=27.0,
        maximum_frequency=420.0,
        multiple_pitch_bends=False,
        melodia_trick=True,
    )
    if not note_events:
        raise RuntimeError("No se detectaron notas de bajo en esta canción")

    amps = np.array([float(e[3]) for e in note_events])
    amp_floor = max(0.12, float(np.percentile(amps, 15)) * 0.8)
    notes = [
        {"start": float(e[0]), "end": float(e[1]), "pitch": clamp_to_bass_range(int(e[2])), "amp": float(e[3])}
        for e in note_events
        if float(e[3]) >= amp_floor
    ]

    emit("transcribe", 60, "Separando notas repetidas y limpiando armónicos...")
    y_bass, sr_b = librosa.load(bass_path, sr=22050, mono=True)
    onset_times = librosa.onset.onset_detect(y=y_bass, sr=sr_b, units="time", backtrack=True, delta=0.08)
    notes = to_monophonic(notes)
    notes = split_repeated_notes(notes, list(onset_times))
    notes = fix_octave_jumps(notes)
    notes = drop_isolated_weak(notes, period)
    notes = drop_leading_noise(notes, 4 * period)
    if not notes:
        raise RuntimeError("No se detectaron notas de bajo claras en esta canción")

    emit("transcribe", 75, "Cuantizando ritmo al compás...")
    sixteenth = period / 4.0

    # Downbeat phase: bass usually lands on beat 1 -> pick the phase with most on-beat energy
    phase_score = np.zeros(4)
    for n in notes:
        k = (n["start"] - origin) / period
        if abs(k - round(k)) < 0.15:
            phase_score[int(round(k)) % 4] += n["amp"] * (n["end"] - n["start"])
    phase = int(np.argmax(phase_score))

    first_start = notes[0]["start"]
    bar_len = 4 * period
    phase_origin = origin + phase * period
    # Latest bar line at (or just before) the first bass note
    m = math.floor((first_start + 0.05 - phase_origin) / bar_len)
    bar_start = phase_origin + m * bar_len
    if bar_start < 0:
        bar_start += bar_len

    slots = {}
    for n in notes:
        s = int(round((n["start"] - bar_start) / sixteenth))
        e = int(round((n["end"] - bar_start) / sixteenth))
        if s < 0:
            continue
        e = max(e, s + 1)
        if s not in slots or n["amp"] > slots[s]["amp"]:
            slots[s] = {"start": s, "end": e, "midi": n["pitch"], "amp": n["amp"]}

    ordered = [slots[k] for k in sorted(slots)]
    for i in range(len(ordered) - 1):
        nxt = ordered[i + 1]["start"]
        cur = ordered[i]
        # Bass is mostly legato: fill small gaps (up to a quarter) up to the next note,
        # otherwise keep at least an eighth so rhythms read cleanly.
        if nxt - cur["start"] <= 4:
            cur["end"] = nxt
        else:
            cur["end"] = min(max(cur["end"], cur["start"] + 2), nxt)
    ordered = [ev for ev in ordered if ev["end"] > ev["start"]]
    for ev in ordered:
        ev["dur"] = min(ev["end"] - ev["start"], 32)

    emit("transcribe", 88, "Calculando digitación óptima en el mástil...")
    positions = choose_positions([ev["midi"] for ev in ordered])
    for ev, (string, fret) in zip(ordered, positions):
        ev["string"], ev["fret"] = string, fret

    total_slots = (ordered[-1]["start"] + ordered[-1]["dur"]) if ordered else SLOTS_PER_BAR
    emit("transcribe", 95, "Generando tablatura MusicXML...")
    xml = build_musicxml(ordered, total_slots, bpm, title, artist)
    with open(output_xml, "w", encoding="utf-8") as f:
        f.write(xml)

    emit(
        "done",
        100,
        f"Tablatura generada: {len(ordered)} notas a {bpm:.0f} BPM",
        bpm=round(bpm, 2),
        notesCount=len(ordered),
        offsetMs=int(round(bar_start * 1000)),
    )


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_dl = sub.add_parser("download")
    p_dl.add_argument("--youtube", required=True)
    p_dl.add_argument("--output", required=True)

    p_tr = sub.add_parser("transcribe")
    p_tr.add_argument("--bass", required=True, help="Isolated bass stem audio file")
    p_tr.add_argument("--mix", help="Full mix (for beat tracking). Defaults to --bass")
    p_tr.add_argument("--output", required=True)
    p_tr.add_argument("--title", default="AI Bass Tab")
    p_tr.add_argument("--artist", default="")
    p_tr.add_argument("--tuning", default="standard4", choices=list(TUNINGS.keys()))

    args = parser.parse_args()

    if args.cmd == "download":
        download_youtube_audio(args.youtube, args.output)
        return

    global BASS_STRINGS
    BASS_STRINGS = TUNINGS[args.tuning]
    transcribe(args.bass, args.mix or args.bass, args.output, args.title, args.artist)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        emit("error", 0, str(exc))
        sys.exit(1)
