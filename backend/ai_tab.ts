import * as path from "@std/path";
import * as fs from "@std/fs";
import { getSourceDir, tabDir } from "./util.ts";
import { getConfigJSON, getTab, replaceTab, updateConfigJSON, updateYoutube } from "./tab.ts";
import { separateBassStem } from "./separate.ts";

export interface AiTabJob {
    tabID: string;
    phase: "starting" | "download" | "separate" | "transcribe" | "export" | "done" | "error";
    progress: number;
    message: string;
    bpm?: number;
    notesCount?: number;
    offsetMs?: number;
    bassStem?: string;
    error?: string;
    startedAt: number;
}

let currentJob: AiTabJob | null = null;

export function getAiTabJob(): AiTabJob | null {
    return currentJob;
}

export function isAiTabBusy(): boolean {
    return currentJob !== null && currentJob.phase !== "done" && currentJob.phase !== "error";
}

function update(tabID: string, patch: Partial<AiTabJob>) {
    if (currentJob && currentJob.tabID === tabID) {
        currentJob = { ...currentJob, ...patch };
    }
}

async function resolvePythonExecutable(): Promise<string> {
    const venvPython = "/opt/ai-venv/bin/python3";
    return (await fs.exists(venvPython)) ? venvPython : "python3";
}

interface PyEvent {
    phase?: string;
    progress?: number;
    message?: string;
    bpm?: number;
    notesCount?: number;
    offsetMs?: number;
}

/**
 * Run ai_bass_tab.py, forwarding its JSON progress lines to `onEvent`.
 * Resolves with the final "done" event.
 */
async function runPython(args: string[], onEvent: (evt: PyEvent) => void): Promise<PyEvent> {
    const pythonBin = await resolvePythonExecutable();
    const scriptPath = path.join(getSourceDir(), "backend", "ai_bass_tab.py");
    const child = new Deno.Command(pythonBin, {
        args: [scriptPath, ...args],
        env: { ...Deno.env.toObject(), NUMBA_CACHE_DIR: "/tmp/numba_cache" },
        stdout: "piped",
        stderr: "piped",
    }).spawn();

    const stderrPromise = new Response(child.stderr).text();
    const decoder = new TextDecoder();
    let buf = "";
    let last: PyEvent = {};
    let errorMsg = "";

    const reader = child.stdout.getReader();
    while (true) {
        const { value, done } = await reader.read();
        if (done) {
            break;
        }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) {
                continue;
            }
            try {
                const evt = JSON.parse(trimmed) as PyEvent;
                if (evt.phase === "error") {
                    errorMsg = evt.message || "AI transcription failed";
                } else {
                    last = evt;
                    onEvent(evt);
                }
            } catch {
                // ignore non-JSON output
            }
        }
    }

    const status = await child.status;
    const stderrText = await stderrPromise;
    if (!status.success || errorMsg) {
        const fallback = stderrText.trim().split("\n").filter(Boolean).pop() || `Python exited with code ${status.code}`;
        throw new Error(errorMsg || fallback);
    }
    return last;
}

/**
 * AI bass tab pipeline:
 *   1. Extract audio (YouTube -> temp WAV, or use a local audio file)
 *   2. Demucs isolates the bass stem (saved in the tab folder as `<name>_bass.ogg`)
 *   3. Basic Pitch transcribes the isolated bass + beat-grid quantization -> MusicXML
 */
export function startAiBassTab(tabID: string, videoID?: string, audioFilename?: string, tuning = "standard4"): AiTabJob {
    if (isAiTabBusy()) {
        throw new Error("Ya hay una generación de tablatura con IA en curso");
    }

    currentJob = {
        tabID,
        phase: "starting",
        progress: 1,
        message: "Iniciando generador IA de bajo...",
        startedAt: Date.now(),
    };

    (async () => {
        const tmpDir = await Deno.makeTempDir({ prefix: "basstab_ai_" });
        try {
            const tab = await getTab(tabID);
            const config = await getConfigJSON(tabID);
            const tabFolder = path.join(tabDir, tabID);

            // ---- 1. Source audio -------------------------------------------------
            let usedYoutubeID: string | undefined;
            let sourceAudioName: string | undefined;
            let mixPath: string;
            let bassPath: string | undefined;

            if (audioFilename) {
                sourceAudioName = audioFilename;
            } else if (!videoID && config?.audio?.length) {
                const existingStem = config.audio.find((a) => /_bass\.[^.]+$/i.test(a.filename));
                sourceAudioName = (existingStem || config.audio[0]).filename;
            } else {
                usedYoutubeID = videoID || config?.youtube?.[0]?.videoID;
                if (!usedYoutubeID) {
                    throw new Error("Esta canción no tiene ningún vídeo de YouTube ni archivo de audio vinculado");
                }
            }

            if (usedYoutubeID) {
                // Reuse a previously separated bass stem for this video if it exists
                const cachedStem = path.join(tabFolder, `youtube-${usedYoutubeID}_bass.ogg`);
                mixPath = path.join(tmpDir, `youtube-${usedYoutubeID}.wav`);
                update(tabID, { phase: "download", progress: 3, message: "Extrayendo audio de YouTube..." });
                await runPython(["download", "--youtube", usedYoutubeID, "--output", mixPath], () => {});
                if (await fs.exists(cachedStem)) {
                    bassPath = cachedStem;
                }
            } else {
                mixPath = path.join(tabFolder, sourceAudioName!);
                if (/_bass\.[^.]+$/i.test(sourceAudioName!)) {
                    bassPath = mixPath;
                }
            }

            // ---- 2. Demucs bass isolation ----------------------------------------
            if (!bassPath) {
                update(tabID, { phase: "separate", progress: 12, message: "Aislando el bajo con Demucs (IA)..." });
                bassPath = await separateBassStem(mixPath, tabFolder, (p) => {
                    const frac = p.total > 0 ? p.current / p.total : 0;
                    if (p.phase === "download") {
                        const mb = p.total > 0 ? ` ${(p.current / 1e6).toFixed(0)}/${(p.total / 1e6).toFixed(0)} MB` : "";
                        update(tabID, {
                            phase: "separate",
                            progress: 12 + Math.round(frac * 8),
                            message: `Descargando modelo de separación (solo la primera vez)...${mb}`,
                        });
                    } else if (p.phase === "decode") {
                        update(tabID, { phase: "separate", progress: 20, message: "Decodificando audio..." });
                    } else if (p.phase === "separate") {
                        const eta = p.etaMs > 0 ? ` (~${Math.ceil(p.etaMs / 1000)} s)` : "";
                        update(tabID, {
                            phase: "separate",
                            progress: 20 + Math.round(frac * 50),
                            message: `Aislando el bajo con Demucs: bloque ${p.current}/${p.total}${eta}`,
                        });
                    } else if (p.phase === "encode") {
                        update(tabID, { phase: "separate", progress: 71, message: "Guardando pista de bajo aislada..." });
                    }
                });
            }
            update(tabID, { bassStem: path.basename(bassPath) });

            // ---- 3. Basic Pitch transcription ------------------------------------
            const outXml = path.join(tmpDir, "ai-bass.musicxml");
            update(tabID, { phase: "transcribe", progress: 72, message: "Transcribiendo notas del bajo..." });
            const result = await runPython(
                [
                    "transcribe",
                    "--bass", bassPath,
                    "--mix", mixPath,
                    "--output", outXml,
                    "--title", tab.title || "AI Bass Tab",
                    "--artist", tab.artist || "",
                    "--tuning", tuning,
                ],
                (evt) => {
                    if (evt.phase === "done") {
                        return;
                    }
                    update(tabID, {
                        phase: "transcribe",
                        progress: 72 + Math.round(((evt.progress ?? 0) / 100) * 24),
                        message: evt.message || "Transcribiendo...",
                    });
                },
            );

            update(tabID, { phase: "export", progress: 97, message: "Guardando tablatura..." });
            const xmlBytes = await Deno.readFile(outXml);
            await replaceTab(tab, xmlBytes, "musicxml", "ai-bass.musicxml");

            const offsetMs = typeof result.offsetMs === "number" ? result.offsetMs : 0;
            if (usedYoutubeID) {
                await updateYoutube(tabID, usedYoutubeID, {
                    syncMethod: "simple",
                    simpleSync: offsetMs,
                    advancedSync: "",
                }).catch(() => {});
            }

            // The isolated bass stem shares the source timeline -> same sync offset
            const stemName = path.basename(bassPath);
            if (path.dirname(bassPath) === tabFolder) {
                await updateConfigJSON(tabID, async (cfg) => {
                    const meta = { filename: stemName, syncMethod: "simple" as const, simpleSync: offsetMs, advancedSync: "" };
                    const existing = cfg.audio.find((a) => a.filename === stemName);
                    if (existing) {
                        Object.assign(existing, meta);
                    } else {
                        cfg.audio.push(meta);
                    }
                    if (sourceAudioName && sourceAudioName !== stemName) {
                        const src = cfg.audio.find((a) => a.filename === sourceAudioName);
                        if (src) {
                            Object.assign(src, { syncMethod: "simple", simpleSync: offsetMs, advancedSync: "" });
                        }
                    }
                }).catch(() => {});
            }

            update(tabID, {
                phase: "done",
                progress: 100,
                message: result.message || "Tablatura generada",
                bpm: result.bpm,
                notesCount: result.notesCount,
                offsetMs,
            });
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error("[ai-tab] error:", msg);
            update(tabID, { phase: "error", error: msg, message: msg });
        } finally {
            await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
        }
    })();

    return currentJob;
}
