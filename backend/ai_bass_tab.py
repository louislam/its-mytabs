#!/usr/bin/env python3
"""
AI Electric Bass Tab Generator for BassTab.
Extracts audio (from YouTube or local audio file), isolates bass frequencies,
tracks BPM/onsets, estimates monophonic bass pitch via pYIN, optimizes
4-string bass fretboard fingering, and exports a valid MusicXML (.musicxml)
file ready for alphaTab.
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

# Ensure Numba (used by librosa) caches to a writable temp directory for non-root Docker users
os.environ.setdefault("NUMBA_CACHE_DIR", os.path.join(tempfile.gettempdir(), "numba_cache"))
os.makedirs(os.environ["NUMBA_CACHE_DIR"], exist_ok=True)

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt

TUNINGS = {
    "standard4": [
        (1, 43, "G", 2),
        (2, 38, "D", 2),
        (3, 33, "A", 1),
        (4, 28, "E", 1),
    ],
    "dropd": [
        (1, 43, "G", 2),
        (2, 38, "D", 2),
        (3, 33, "A", 1),
        (4, 26, "D", 1),
    ],
    "eb4": [
        (1, 42, "F#", 2),
        (2, 37, "C#", 2),
        (3, 32, "G#", 1),
        (4, 27, "D#", 1),
    ],
    "standard5": [
        (1, 43, "G", 2),
        (2, 38, "D", 2),
        (3, 33, "A", 1),
        (4, 28, "E", 1),
        (5, 23, "B", 0),
    ],
}
BASS_STRINGS = TUNINGS["standard4"]
MAX_FRET = 20

NOTE_STEPS = [
    ("C", 0), ("C", 1), ("D", 0), ("D", 1), ("E", 0), ("F", 0),
    ("F", 1), ("G", 0), ("G", 1), ("A", 0), ("A", 1), ("B", 0),
]


def emit(phase: str, progress: int, message: str, **extra):
    payload = {"phase": phase, "progress": progress, "message": message, **extra}
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def download_youtube_audio(video_id: str, out_wav: str):
    emit("download", 10, "Extrayendo audio de YouTube...")
    url = f"https://www.youtube.com/watch?v={video_id}"
    tmp_tpl = out_wav + ".%(ext)s"
    cmd = [
        "yt-dlp",
        "-f", "bestaudio/best",
        "--no-playlist",
        "--extract-audio",
        "--audio-format", "wav",
        "--postprocessor-args", "ffmpeg:-ac 1 -ar 22050",
        "-o", tmp_tpl,
        url,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "yt-dlp failed").strip().splitlines()
        raise RuntimeError(err[-1] if err else "yt-dlp failed")

    expected = out_wav + ".wav"
    if not os.path.exists(expected):
        raise RuntimeError("No se pudo generar el archivo de audio temporal")
    return expected


def convert_audio_to_wav(input_path: str, out_wav: str):
    emit("download", 15, "Preparando audio local...")
    cmd = [
        "ffmpeg", "-y", "-i", input_path,
        "-ac", "1", "-ar", "22050",
        out_wav,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError("ffmpeg failed to decode local audio")
    return out_wav


def bandpass_bass(y: np.ndarray, sr: int, low_hz=38.0, high_hz=185.0, order=6) -> np.ndarray:
    sos = butter(order, [low_hz, high_hz], btype="bandpass", fs=sr, output="sos")
    return sosfiltfilt(sos, y)


def clamp_to_bass_range(midi: float) -> int:
    min_midi = BASS_STRINGS[-1][1]
    max_midi = BASS_STRINGS[0][1] + MAX_FRET
    m = int(round(midi))
    while m < min_midi:
        m += 12
    while m > max_midi:
        m -= 12
    return m


def choose_fretboard_positions(midi_seq: list[int | None]) -> list[tuple[int, int] | None]:
    """
    Dynamic programming (Viterbi-style) fingering optimizer to minimize
    hand position jumps across the 4-string electric bass fretboard.
    Returns list of (musicxml_string, fret) or None for rests.
    """
    positions: list[tuple[int, int] | None] = [None] * len(midi_seq)
    note_indices = [i for i, m in enumerate(midi_seq) if m is not None]
    if not note_indices:
        return positions

    def candidates(midi: int) -> list[tuple[int, int]]:
        opts = []
        for s_num, open_midi, _, _ in BASS_STRINGS:
            fret = midi - open_midi
            if 0 <= fret <= MAX_FRET:
                opts.append((s_num, fret))
        if not opts:
            # Fallback to closest playable note
            s_num, open_midi, _, _ = BASS_STRINGS[-1]
            opts.append((s_num, max(0, min(MAX_FRET, midi - open_midi))))
        return opts

    cand_lists = [candidates(midi_seq[i]) for i in note_indices]  # type: ignore[arg-type]
    dp = []
    back = []

    # Initial cost: prefer lower frets (0..7)
    dp.append([fret * 0.35 + (0.0 if fret == 0 else 0.1) for (_, fret) in cand_lists[0]])
    back.append([-1] * len(cand_lists[0]))

    for k in range(1, len(cand_lists)):
        prev_cands = cand_lists[k - 1]
        curr_cands = cand_lists[k]
        curr_dp = []
        curr_back = []
        for s2, f2 in curr_cands:
            best_cost = float("inf")
            best_j = 0
            for j, (s1, f1) in enumerate(prev_cands):
                # Open string (fret 0) is cheap to jump from/to
                fret_dist = 0.0 if (f1 == 0 or f2 == 0) else abs(f2 - f1)
                string_dist = abs(s2 - s1) * 0.6
                high_fret_penalty = max(0, f2 - 12) * 0.4
                cost = dp[k - 1][j] + fret_dist + string_dist + high_fret_penalty
                if cost < best_cost:
                    best_cost = cost
                    best_j = j
            curr_dp.append(best_cost)
            curr_back.append(best_j)
        dp.append(curr_dp)
        back.append(curr_back)

    # Backtrack
    best_last = int(np.argmin(dp[-1]))
    chosen = [None] * len(cand_lists)
    idx = best_last
    for k in range(len(cand_lists) - 1, -1, -1):
        chosen[k] = cand_lists[k][idx]
        idx = back[k][idx]

    for pos_i, choice in zip(note_indices, chosen):
        positions[pos_i] = choice

    return positions


def midi_to_xml_pitch(midi: int) -> tuple[str, int, int]:
    step, alter = NOTE_STEPS[midi % 12]
    octave = (midi // 12) - 1
    return step, alter, octave


def build_musicxml(
    grid_midis: list[int | None],
    grid_positions: list[tuple[int, int] | None],
    bpm: int,
    title: str,
    artist: str,
) -> str:
    """
    Build a MusicXML 3.1 score with 4/4 time signature and 8th-note grid (divisions=2).
    """
    divisions = 2  # 2 divisions per quarter note -> 1 division = 8th note
    slots_per_measure = 8  # 4/4 in 8th notes

    # Pad to full measure
    rem = len(grid_midis) % slots_per_measure
    if rem != 0:
        pad = slots_per_measure - rem
        grid_midis = grid_midis + [None] * pad
        grid_positions = grid_positions + [None] * pad

    root = ET.Element("score-partwise", version="3.1")
    work = ET.SubElement(root, "work")
    ET.SubElement(work, "work-title").text = title or "AI Bass Tab"

    ident = ET.SubElement(root, "identification")
    creator = ET.SubElement(ident, "creator", type="composer")
    creator.text = artist or "BassTab AI"

    part_list = ET.SubElement(root, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    ET.SubElement(score_part, "part-name").text = "Electric Bass"
    midi_inst = ET.SubElement(score_part, "midi-instrument", id="P1-I1")
    ET.SubElement(midi_inst, "midi-channel").text = "1"
    ET.SubElement(midi_inst, "midi-program").text = "34"  # Electric Bass (finger)

    part = ET.SubElement(root, "part", id="P1")
    num_measures = max(1, len(grid_midis) // slots_per_measure)

    for m_idx in range(num_measures):
        measure = ET.SubElement(part, "measure", number=str(m_idx + 1))

        if m_idx == 0:
            attrs = ET.SubElement(measure, "attributes")
            ET.SubElement(attrs, "divisions").text = str(divisions)
            key = ET.SubElement(attrs, "key")
            ET.SubElement(key, "fifths").text = "0"
            time_el = ET.SubElement(attrs, "time")
            ET.SubElement(time_el, "beats").text = "4"
            ET.SubElement(time_el, "beat-type").text = "4"
            clef = ET.SubElement(attrs, "clef")
            ET.SubElement(clef, "sign").text = "TAB"
            ET.SubElement(clef, "line").text = "5"
            staff_details = ET.SubElement(attrs, "staff-details")
            ET.SubElement(staff_details, "staff-lines").text = str(len(BASS_STRINGS))
            # MusicXML staff-tuning line 1 = bottom string, line N = top string
            for line_num, (_, _, step, octave) in enumerate(reversed(BASS_STRINGS), start=1):
                st = ET.SubElement(staff_details, "staff-tuning", line=str(line_num))
                ET.SubElement(st, "tuning-step").text = step[0]
                if len(step) > 1 and step[1] == "#":
                    ET.SubElement(st, "tuning-alter").text = "1"
                ET.SubElement(st, "tuning-octave").text = str(octave)

            direction = ET.SubElement(measure, "direction", placement="above")
            dir_type = ET.SubElement(direction, "direction-type")
            metronome = ET.SubElement(dir_type, "metronome")
            ET.SubElement(metronome, "beat-unit").text = "quarter"
            ET.SubElement(metronome, "per-minute").text = str(bpm)
            ET.SubElement(direction, "sound", tempo=str(bpm))

        base = m_idx * slots_per_measure
        # Group consecutive rests or emit 8th notes cleanly
        slot = 0
        while slot < slots_per_measure:
            midi = grid_midis[base + slot]
            pos = grid_positions[base + slot]

            if midi is None or pos is None:
                # Merge consecutive rests within the measure (1, 2, 4, or 8 slots)
                run = 1
                while slot + run < slots_per_measure and grid_midis[base + slot + run] is None:
                    run += 1
                # Emit standard rest durations
                remaining = run
                while remaining > 0:
                    if remaining >= 8 and slot == 0:
                        dur, ntype = 8, "whole"
                    elif remaining >= 4 and (slot % 4 == 0):
                        dur, ntype = 4, "half"
                    elif remaining >= 2 and (slot % 2 == 0):
                        dur, ntype = 2, "quarter"
                    else:
                        dur, ntype = 1, "eighth"
                    note_el = ET.SubElement(measure, "note")
                    ET.SubElement(note_el, "rest")
                    ET.SubElement(note_el, "duration").text = str(dur)
                    ET.SubElement(note_el, "type").text = ntype
                    slot += dur
                    remaining -= dur
            else:
                # Merge consecutive sustained identical notes into quarter/half notes when aligned
                run = 1
                while (
                    slot + run < slots_per_measure
                    and grid_midis[base + slot + run] == midi
                    and grid_positions[base + slot + run] == pos
                    and run < 4
                ):
                    run += 1

                if run >= 4 and (slot % 4 == 0):
                    dur, ntype = 4, "half"
                elif run >= 2 and (slot % 2 == 0):
                    dur, ntype = 2, "quarter"
                else:
                    dur, ntype = 1, "eighth"

                s_num, fret = pos
                step, alter, octave = midi_to_xml_pitch(midi)
                note_el = ET.SubElement(measure, "note")
                pitch_el = ET.SubElement(note_el, "pitch")
                ET.SubElement(pitch_el, "step").text = step
                if alter != 0:
                    ET.SubElement(pitch_el, "alter").text = str(alter)
                ET.SubElement(pitch_el, "octave").text = str(octave)
                ET.SubElement(note_el, "duration").text = str(dur)
                ET.SubElement(note_el, "type").text = ntype

                notations = ET.SubElement(note_el, "notations")
                technical = ET.SubElement(notations, "technical")
                ET.SubElement(technical, "string").text = str(s_num)
                ET.SubElement(technical, "fret").text = str(fret)
                slot += dur

    raw_xml = ET.tostring(root, encoding="utf-8")
    pretty = minidom.parseString(raw_xml).toprettyxml(indent="  ", encoding="utf-8")
    return pretty.decode("utf-8")


def transcribe_bass(wav_path: str, output_xml: str, title: str, artist: str, is_bass_stem: bool = False):
    emit("analyze", 25, "Cargando audio y aislando frecuencias de bajo...")
    y, sr = librosa.load(wav_path, sr=22050, mono=True)
    duration_sec = len(y) / sr
    if duration_sec < 1.0:
        raise RuntimeError("El audio es demasiado corto para transcribir")

    # Detect tempo on full mix (more accurate than bass-only)
    emit("analyze", 38, "Detectando BPM y pulsos de la canción...")
    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
    if isinstance(tempo, np.ndarray):
        tempo = float(tempo.flat[0])
    bpm = int(round(max(50.0, min(200.0, float(tempo or 120.0)))))
    beat_times = librosa.frames_to_time(beat_frames, sr=sr)
    first_beat_sec = float(beat_times[0]) if len(beat_times) > 0 else 0.0

    # Isolate harmonic low-end:
    # On full mixes, use a steep 6th-order 38-185 Hz filter so piano/guitar chords
    # (which dominate 190-360 Hz) do not hijack pYIN an octave up.
    emit("transcribe", 52, f"Aislando bajo eléctrico (BPM: {bpm})...")
    high_cut = 300.0 if is_bass_stem else 185.0
    y_bass = bandpass_bass(y, sr, low_hz=38.0, high_hz=high_cut, order=6)
    y_harm, _ = librosa.effects.hpss(y_bass, margin=2.5)

    # Downsample to 11025 Hz for ~2.5x faster pYIN while keeping full bass fidelity
    emit("transcribe", 68, "Detectando notas del bajo con pYIN...")
    sr_low = 11025
    y_low = librosa.resample(y_harm, orig_sr=sr, target_sr=sr_low)
    hop_length = 256
    fmin_hz = float(librosa.midi_to_hz(BASS_STRINGS[-1][1] - 1))
    fmax_hz = 290.0 if is_bass_stem else 180.0
    f0, voiced_flag, voiced_probs = librosa.pyin(
        y_low,
        fmin=max(29.0, fmin_hz),
        fmax=fmax_hz,
        sr=sr_low,
        frame_length=2048,
        hop_length=hop_length,
    )
    frame_times = librosa.frames_to_time(np.arange(len(f0)), sr=sr_low, hop_length=hop_length)
    rms = librosa.feature.rms(y=y_low, frame_length=1024, hop_length=hop_length)[0]
    rms_thresh = float(np.percentile(rms, 35)) if len(rms) > 0 else 0.0

    # Quantize onto 8th-note grid starting from first_beat_sec
    emit("transcribe", 84, "Cuantizando ritmo y calculando trastes óptimos...")
    eighth_sec = (60.0 / bpm) / 2.0
    total_slots = max(8, int(math.ceil((duration_sec - first_beat_sec) / eighth_sec)))
    # Cap to ~12 minutes to avoid runaway files
    total_slots = min(total_slots, 2400)

    grid_midis: list[int | None] = []
    for s in range(total_slots):
        t0 = first_beat_sec + s * eighth_sec
        t1 = t0 + eighth_sec
        mask = (frame_times >= t0) & (frame_times < t1)
        if not np.any(mask):
            grid_midis.append(None)
            continue

        seg_f0 = f0[mask]
        seg_prob = voiced_probs[mask]
        seg_rms = rms[mask]
        valid = (~np.isnan(seg_f0)) & (seg_prob >= 0.25) & (seg_rms >= rms_thresh)
        if np.sum(valid) < 1:
            grid_midis.append(None)
            continue

        median_hz = float(np.median(seg_f0[valid]))
        midi_val = float(librosa.hz_to_midi(median_hz))
        grid_midis.append(clamp_to_bass_range(midi_val))

    # Optimize fretboard positions
    grid_positions = choose_fretboard_positions(grid_midis)

    emit("export", 94, "Generando tablatura MusicXML...")
    xml_content = build_musicxml(grid_midis, grid_positions, bpm, title, artist)
    with open(output_xml, "w", encoding="utf-8") as f:
        f.write(xml_content)

    notes_count = sum(1 for m in grid_midis if m is not None)
    offset_ms = int(round(-first_beat_sec * 1000))
    emit(
        "done",
        100,
        f"Tablatura generada: {notes_count} notas a {bpm} BPM",
        bpm=bpm,
        notesCount=notes_count,
        offsetMs=offset_ms,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--youtube", help="YouTube video ID")
    parser.add_argument("--audio", help="Local audio file path")
    parser.add_argument("--output", required=True, help="Output MusicXML file path")
    parser.add_argument("--title", default="AI Bass Tab")
    parser.add_argument("--artist", default="")
    parser.add_argument("--tuning", default="standard4", choices=list(TUNINGS.keys()))
    parser.add_argument("--is-bass-stem", action="store_true", help="Input audio is already an isolated bass stem")
    args = parser.parse_args()

    global BASS_STRINGS
    BASS_STRINGS = TUNINGS.get(args.tuning, TUNINGS["standard4"])

    if not args.youtube and not args.audio:
        raise SystemExit("Either --youtube or --audio is required")

    with tempfile.TemporaryDirectory(prefix="basstab_ai_") as tmpdir:
        base_wav = os.path.join(tmpdir, "audio")
        if args.audio:
            wav_path = convert_audio_to_wav(args.audio, base_wav + ".wav")
        else:
            wav_path = download_youtube_audio(args.youtube, base_wav)
        transcribe_bass(wav_path, args.output, args.title, args.artist, is_bass_stem=args.is_bass_stem)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        emit("error", 0, str(exc))
        sys.exit(1)
