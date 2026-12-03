import * as path from "@std/path";
import * as fs from "@std/fs";
import { getSourceDir, tabDir } from "./util.ts";
import { getConfigJSON, getTab, replaceTab, updateYoutube } from "./tab.ts";

export interface AiTabJob {
    tabID: string;
    phase: "starting" | "download" | "analyze" | "transcribe" | "export" | "done" | "error";
    progress: number;
    message: string;
    bpm?: number;
    notesCount?: number;
    offsetMs?: number;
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

async function resolvePythonExecutable(): Promise<string> {
    const venvPython = "/opt/ai-venv/bin/python3";
    if (await fs.exists(venvPython)) {
        return venvPython;
    }
    return "python3";
}

export function startAiBassTab(tabID: string, videoID?: string, audioFilename?: string, tuning = "standard4"): AiTabJob {
    if (isAiTabBusy()) {
        throw new Error("Ya hay una generación de tablatura con IA en curso");
    }

    currentJob = {
        tabID,
        phase: "starting",
        progress: 2,
        message: "Iniciando generador IA de bajo...",
        startedAt: Date.now(),
    };

    // Run asynchronously in the background
    (async () => {
        const tmpOut = path.join(await Deno.makeTempDir({ prefix: "basstab_xml_" }), "ai-bass.musicxml");
        try {
            const tab = await getTab(tabID);
            const config = await getConfigJSON(tabID);
            const pythonBin = await resolvePythonExecutable();
            const scriptPath = path.join(getSourceDir(), "backend", "ai_bass_tab.py");

            const args = [
                scriptPath,
                "--output", tmpOut,
                "--title", tab.title || "AI Bass Tab",
                "--artist", tab.artist || "",
                "--tuning", tuning,
            ];

            // Prefer separated _bass stem if available locally, otherwise explicit audio, otherwise YouTube
            let usedYoutubeID = videoID;
            if (audioFilename) {
                args.push("--audio", path.join(tabDir, tabID, audioFilename));
                usedYoutubeID = undefined;
            } else if (!videoID && config?.audio?.length) {
                const bassStem = config.audio.find((a) => /_bass\.[^.]+$/i.test(a.filename));
                const pick = bassStem || config.audio[0];
                args.push("--audio", path.join(tabDir, tabID, pick.filename));
            } else if (videoID) {
                args.push("--youtube", videoID);
            } else if (config?.youtube?.length) {
                usedYoutubeID = config.youtube[0].videoID;
                args.push("--youtube", usedYoutubeID);
            } else {
                throw new Error("Esta canción no tiene ningún vídeo de YouTube ni archivo de audio vinculado");
            }

            const cmd = new Deno.Command(pythonBin, {
                args,
                env: {
                    ...Deno.env.toObject(),
                    NUMBA_CACHE_DIR: "/tmp/numba_cache",
                },
                stdout: "piped",
                stderr: "piped",
            });

            const child = cmd.spawn();
            const decoder = new TextDecoder();
            let stdoutBuf = "";
            let lastOffsetMs: number | undefined;

            const reader = child.stdout.getReader();
            while (true) {
                const { value, done } = await reader.read();
                if (done) {
                    break;
                }
                stdoutBuf += decoder.decode(value, { stream: true });
                const lines = stdoutBuf.split("\n");
                stdoutBuf = lines.pop() ?? "";

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("{")) {
                        continue;
                    }
                    try {
                        const evt = JSON.parse(trimmed);
                        if (typeof evt.offsetMs === "number") {
                            lastOffsetMs = evt.offsetMs;
                        }
                        if (currentJob && currentJob.tabID === tabID) {
                            // Keep phase as "export" until replaceTab() finishes writing the file
                            const isPythonDone = evt.phase === "done";
                            currentJob = {
                                ...currentJob,
                                phase: isPythonDone ? "export" : (evt.phase || currentJob.phase),
                                progress: isPythonDone ? 98 : (typeof evt.progress === "number" ? evt.progress : currentJob.progress),
                                message: evt.message || currentJob.message,
                                bpm: evt.bpm ?? currentJob.bpm,
                                notesCount: evt.notesCount ?? currentJob.notesCount,
                                offsetMs: evt.offsetMs ?? currentJob.offsetMs,
                            };
                        }
                    } catch {
                        // ignore non-JSON stdout lines
                    }
                }
            }

            const status = await child.status;
            if (!status.success) {
                const errBytes = await new Response(child.stderr).text();
                const errMsg = currentJob?.phase === "error"
                    ? currentJob.message
                    : (errBytes.trim().split("\n").pop() || `Python exited with code ${status.code}`);
                throw new Error(errMsg);
            }

            const xmlBytes = await Deno.readFile(tmpOut);
            await replaceTab(tab, xmlBytes, "musicxml", "ai-bass.musicxml");

            // Auto-sync the YouTube video's simpleSync offset if we detected the first beat
            if (usedYoutubeID && typeof lastOffsetMs === "number") {
                try {
                    await updateYoutube(tabID, usedYoutubeID, {
                        syncMethod: "simple",
                        simpleSync: lastOffsetMs,
                        advancedSync: "",
                    });
                } catch {
                    // non-fatal
                }
            }

            if (currentJob && currentJob.tabID === tabID) {
                currentJob = {
                    ...currentJob,
                    phase: "done",
                    progress: 100,
                };
            }
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error("[ai-tab] error:", msg);
            if (currentJob && currentJob.tabID === tabID) {
                currentJob = {
                    ...currentJob,
                    phase: "error",
                    error: msg,
                    message: msg,
                };
            }
        } finally {
            try {
                await Deno.remove(path.dirname(tmpOut), { recursive: true });
            } catch {
                // ignore cleanup errors
            }
        }
    })();

    return currentJob;
}
