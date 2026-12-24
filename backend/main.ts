import { serve, ServerType } from "@hono/node-server";
import { Context, Hono } from "@hono/hono";
import * as fs from "@std/fs";
import { auth, checkLogin, getCurrentSession, isFinishSetup, isLoggedIn } from "./auth.ts";
import { LibraryBrowseQuerySchema, SetPreferredTabSchema, SignUpSchema, SyncRequestSchema, UpdateTabFavSchema, UpdateTabInfoSchema, YoutubeAddDataSchema } from "./zod.ts";
import { db, hasUser, isInitDB, kv, migrate } from "./db.ts";
import { cors } from "@hono/hono/cors";
import { serveStatic } from "@hono/hono/deno";
import { appVersion, checkFilename, dataDir, devOriginList, getFrontendDir, getSourceDir, host, isAuthDisabled, isDemoMode, isDev, port, start, tabDir } from "./util.ts";
import * as path from "@std/path";
import { supportedAudioFormatList, supportedFormatList } from "./common.ts";
import {
    addAudio,
    addYoutube,
    checkTabExists,
    createTab,
    deleteTab,
    fixMissingTab,
    getAllTabs,
    getConfigJSON,
    getTab,
    getTabFilePath,
    getTabFolderPath,
    getTabFullFilePath,
    recordTabAccess,
    removeAudio,
    removeYoutube,
    replaceTab,
    updateAudio,
    updateConfigJSON,
    updateTab,
    updateTabFav,
    updateYoutube,
} from "./tab.ts";
import { ZodError } from "zod";
import sanitize from "sanitize-filename";
import "@std/dotenv/load";
import { socketIO } from "./socket.ts";
import * as cheerio from "cheerio";
import { registerImportRoutes } from "./import-routes.ts";
import { reconcileInterruptedImportJobs } from "./import.ts";
import { registerLibraryMaintenanceRoutes } from "./library-maintenance-routes.ts";
import { applySongMetadata } from "./library-maintenance.ts";
import {
    canReadLibraryTab,
    deleteLibraryTab,
    getLibraryBrowse,
    getLibraryConfigJSON,
    getLibrarySongVersionsForTab,
    getLibraryTab,
    getLibraryTabInfo,
    getLibraryTabStoredPath,
    setPreferredSongTab,
    updateLibraryTabFav,
    updateLibraryTabVisibility,
} from "./library.ts";
import { resolveStoredPath } from "./storage.ts";
import { migrateLegacyTabsToLibrary } from "./legacy-migration.ts";
import { getSeparateJob, isModelInstalled, isOrtInstalled, isSeparateBusy, startMute, startSeparate } from "./separate.ts";

let httpServer: ServerType;

export async function main() {
    console.log(`It's MyTabs v${appVersion}`);

    if (isInitDB()) {
        console.log("Database initialized.");
    }

    await migrate();
    await runLegacyLibraryMigration();
    const interruptedImports = reconcileInterruptedImportJobs();
    if (interruptedImports > 0) {
        console.warn(`Marked ${interruptedImports} interrupted import job(s) as failed.`);
    }

    const frontendDir = getFrontendDir();

    if (!Deno.build.standalone) {
        // Check if the frontend directory exists
        // If dev, allow not to exist, but create it
        // If prod, check if it exists, if not, exit
        if (!fs.existsSync(frontendDir)) {
            if (isDev()) {
                console.error("You need to build the frontend first. Run `deno task build`.");
            } else {
                console.error(`${frontendDir} does not exist.`);
                console.error(`Please run \`deno task setup\` to build ${frontendDir}`);
            }
            Deno.exit(1);
        }
    }

    // Read index.html content
    const indexHTMLContent = await Deno.readTextFile(path.join(frontendDir, "index.html"));

    // Inject demo mode flag using cheerio
    const $ = cheerio.load(indexHTMLContent);
    $("head").append(
        `<script id="app-config" type="application/json">${JSON.stringify({ isDemo: isDemoMode, authDisabled: isAuthDisabled, defaultImportRoot: getDefaultImportRoot() })}</script>`,
    );
    const indexHTML = $.html();

    if (isDemoMode) {
        console.warn("Running in DEMO MODE.");
    }

    if (isAuthDisabled) {
        console.warn("Authentication is disabled. Make sure access is controlled by a trusted reverse proxy or private network.");
    }

    const app = new Hono();

    httpServer = serve({
        fetch: app.fetch,
        port,
        hostname: host,
    }, (info) => {
        let address = info.address;
        if (address == "0.0.0.0") {
            address = "localhost";
        }

        // Print DATA_DIR so it's visible on startup
        console.log(`Data Dir:`, dataDir);

        const url = `http://${address}:${info.port}`;
        console.log(`Server running on ${url}`);

        const launchBrowser = Deno.env.get("MYTABS_LAUNCH_BROWSER");

        if (Deno.build.standalone) {
            if (launchBrowser !== "false") {
                start(url);
            }
        }
    });

    // Socket Controller
    const io = socketIO(httpServer);

    // CORS for development
    if (isDev()) {
        app.use(
            "/api/*",
            cors({
                credentials: true,
                origin: devOriginList,
            }),
        );
    }

    // Better-Auth routes
    app.all("/api/auth/*", (c) => {
        return auth.handler(c.req.raw);
    });

    // Is Disable Sign Up
    app.get("/api/is-finish-setup", (c) => {
        return c.json(isFinishSetup());
    });

    // Register Admin account
    app.post("/register", async (c) => {
        try {
            if (isAuthDisabled) {
                return c.json({ error: "Authentication is disabled" }, 403);
            }

            if (hasUser()) {
                return c.json({ error: "User already exists" }, 400);
            }

            const body = SignUpSchema.parse(await c.req.json());

            const data = await auth.api.signUpEmail({
                body,
            });

            return c.json(data);
        } catch (e) {
            if (e instanceof Error) {
                return c.json({ error: e.message }, 400);
            } else {
                return c.json({ error: "Unknown error" }, 400);
            }
        }
    });

    // New Tab
    app.post("/api/new-tab", async (c) => {
        try {
            await checkLogin(c);

            const form = await c.req.formData();
            const file = form.get("file");

            if (!(file instanceof File)) {
                throw new Error("No file uploaded");
            }

            // Check file ext if in supportedFormatList
            const fileName = file.name;
            const ext = fileName.split(".").pop()?.toLowerCase();
            if (!ext) {
                throw new Error("File has no extension");
            }

            if (!supportedFormatList.includes(ext)) {
                throw new Error("Unsupported file format: " + ext);
            }

            let title = form.get("title") || fileName;
            let artist = form.get("artist") || "";

            // Check title and artist type is string
            if (typeof title !== "string" || typeof artist !== "string") {
                throw new Error("Invalid title or artist");
            }

            title = title.trim();
            artist = artist.trim();

            const arrayBuffer = await file.arrayBuffer();
            let id = await createTab(new Uint8Array(arrayBuffer), ext, title, artist, fileName);

            return c.json({
                ok: true,
                id,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Create Empty Tab
    app.post("/api/new-tab/template/:type", async (c) => {
        try {
            await checkLogin(c);

            const templateTypeList: Record<string, string> = {
                bass: "./extra/empty-bass.gp",
                guitar: "./extra/empty-guitar.gp",
            };

            const type = c.req.param("type");
            const srcDir = getSourceDir();
            const rel = templateTypeList[type];
            if (!rel) {
                return c.json({
                    ok: false,
                    msg: "Template not found",
                }, 400);
            }

            const templatePath = path.join(srcDir, rel);
            const bytes = await Deno.readFile(templatePath);
            const ext = templatePath.split(".").pop()?.toLowerCase() || "gp";
            const title = "Empty Tab";
            const artist = "";

            const id = await createTab(bytes, ext, title, artist, path.basename(templatePath));

            // Append the id to the title
            await updateConfigJSON(id, async (config) => {
                config.tab.title += " #" + id;
            });

            return c.json({
                ok: true,
                id,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Get Tab List
    app.get("/api/tabs", async (c) => {
        try {
            await checkLogin(c);

            const tabList = await getAllTabs();

            return c.json({
                ok: true,
                tabs: tabList,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    app.get("/api/library", async (c) => {
        try {
            await checkLogin(c);
            const query = LibraryBrowseQuerySchema.parse(c.req.query());
            return c.json({
                ok: true,
                library: getLibraryBrowse({
                    mode: query.mode,
                    search: query.search,
                    limit: query.limit,
                    offset: query.offset,
                    includePrivate: true,
                }),
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Get Tab
    app.get("/api/tab/:id", async (c) => {
        try {
            const id = c.req.param("id");

            let config = await getConfigJSON(id);
            const isLegacyTab = config !== null;
            if (!config) {
                config = getLibraryConfigJSON(id);
            }
            if (!config) {
                throw new Error("Config.json not found");
            }

            if (!config.tab.public) {
                await checkLogin(c);
            }

            if (isLegacyTab) {
                config = await fixMissingTab(config);
            }

            let filePath = "";
            if (await isLoggedIn(c)) {
                const storedPath = getLibraryTabStoredPath(id);
                filePath = storedPath ? resolveStoredPath(storedPath) : getTabFullFilePath(config.tab);
            }

            // Record the last time this tab was opened so the home page can show
            // a "recent tabs" list.
            await recordTabAccess(id);

            return c.json({
                ok: true,
                showOpenButtons: Deno.build.standalone && Deno.build.os === "windows",
                tab: config.tab,
                youtubeList: config.youtube,
                audioList: config.audio,
                filePath,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Edit Tab
    app.post("/api/tab/:id", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");

            const body = await c.req.json();
            const data = UpdateTabInfoSchema.parse(body);

            try {
                const tab = await getTab(id);
                await updateTab(tab, data);
            } catch (error) {
                const libraryTab = getLibraryTab(id);
                if (!libraryTab) {
                    throw error;
                }
                applySongMetadata(libraryTab.songId, {
                    artist: data.artist,
                    title: data.title,
                    album: data.album,
                });
                updateLibraryTabVisibility(id, data.public);
            }
            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Update Tab Favorite Status
    app.post("/api/tab/:id/fav", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");

            const body = await c.req.json();
            const data = UpdateTabFavSchema.parse(body);

            try {
                const tab = await getTab(id);
                await updateTabFav(tab, data);
            } catch (error) {
                if (!getLibraryTab(id)) {
                    throw error;
                }
                updateLibraryTabFav(id, data.fav);
            }
            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    app.get("/api/tab/:id/versions", async (c) => {
        try {
            const id = c.req.param("id");
            const loggedIn = await isLoggedIn(c);
            if (getLibraryTab(id)) {
                if (!canReadLibraryTab(id, loggedIn)) {
                    await checkLogin(c);
                }
                const song = getLibrarySongVersionsForTab(id, {
                    includePrivate: loggedIn,
                    publicOnly: !loggedIn,
                });
                return c.json({
                    ok: true,
                    song,
                });
            } else {
                const tab = await getTab(id);
                if (!tab.public) {
                    await checkLogin(c);
                }
                return c.json({
                    ok: true,
                    song: null,
                });
            }
        } catch (e) {
            return generalError(c, e);
        }
    });

    app.post("/api/songs/:songId/preferred-tab", async (c) => {
        try {
            await checkLogin(c);
            const songId = Number.parseInt(c.req.param("songId"), 10);
            if (!Number.isInteger(songId) || songId <= 0) {
                throw new Error("Invalid song id");
            }
            const body = SetPreferredTabSchema.parse(await c.req.json());
            const song = setPreferredSongTab(songId, body.tabId);
            return c.json({
                ok: true,
                song,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Replace Tab File
    app.post("/api/tab/:id/replace", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");

            const tab = await getTab(id);

            const form = await c.req.formData();
            const file = form.get("file");

            if (!(file instanceof File)) {
                throw new Error("No file uploaded");
            }

            // Check file ext if in supportedFormatList
            const fileName = file.name;
            const ext = fileName.split(".").pop()?.toLowerCase();
            if (!ext) {
                throw new Error("File has no extension");
            }

            if (!supportedFormatList.includes(ext)) {
                throw new Error("Unsupported file format: " + ext);
            }

            const arrayBuffer = await file.arrayBuffer();
            await replaceTab(tab, new Uint8Array(arrayBuffer), ext, fileName);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Delete Tab
    app.delete("/api/tab/:id", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");

            try {
                await deleteTab(id);
            } catch (error) {
                if (!getLibraryTab(id)) {
                    throw error;
                }
                deleteLibraryTab(id);
            }

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Add Audio
    app.post("/api/tab/:id/audio", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");

            const tab = await getTab(id);

            const form = await c.req.formData();
            const file = form.get("file");

            if (!(file instanceof File)) {
                throw new Error("No file uploaded");
            }

            const fileName = file.name;
            const ext = fileName.split(".").pop()?.toLowerCase();
            if (!ext) {
                throw new Error("File has no extension");
            }

            if (!supportedAudioFormatList.includes(ext)) {
                throw new Error("Unsupported file format: " + ext);
            }

            const arrayBuffer = await file.arrayBuffer();
            await addAudio(tab, new Uint8Array(arrayBuffer), fileName);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Save Audio (Metadata only)
    app.post("/api/tab/:id/audio/:filename", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");

            const body = await c.req.json();
            const data = SyncRequestSchema.parse(body);

            const tab = await getTab(id);
            const filename = c.req.param("filename");

            await updateAudio(tab, filename, data);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Remove Audio
    app.delete("/api/tab/:id/audio/:filename", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");
            const tab = await getTab(id);
            const filename = c.req.param("filename");
            await removeAudio(tab, filename);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Separate Audio into Stems (bass / drums / guitar)
    app.post("/api/tab/:id/audio/:filename/separate", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");
            const filename = c.req.param("filename");
            checkFilename(filename);

            const tab = await getTab(id);
            const sourcePath = path.join(tabDir, id, filename);

            if (!await fs.exists(sourcePath)) {
                throw new Error("Audio file not found");
            }

            let downloadModel = false;
            const body = await c.req.json().catch(() => ({}));
            if (typeof body === "object" && body !== null) {
                downloadModel = (body as { downloadModel?: unknown }).downloadModel === true;
            }

            startSeparate(tab.id, filename, sourcePath, downloadModel);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Mute a stem in an audio file (produce a mix with bass / guitar removed)
    app.post("/api/tab/:id/audio/:filename/mute", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");
            const filename = c.req.param("filename");
            checkFilename(filename);

            const tab = await getTab(id);
            const sourcePath = path.join(tabDir, id, filename);

            if (!await fs.exists(sourcePath)) {
                throw new Error("Audio file not found");
            }

            const body = await c.req.json().catch(() => ({}));
            const stem = typeof body === "object" && body !== null ? (body as { stem?: unknown }).stem : undefined;
            if (stem !== "bass" && stem !== "drums" && stem !== "guitar") {
                throw new Error("Invalid stem");
            }
            const downloadModel = typeof body === "object" && body !== null ? (body as { downloadModel?: unknown }).downloadModel === true : false;

            // Avoid overwriting an existing file, e.g. a previous mute output.
            const base = path.parse(filename).name;
            let outputPath = path.join(tabDir, id, `${base}_muted-${stem}.ogg`);
            while (await fs.exists(outputPath)) {
                const parsed = path.parse(outputPath);
                outputPath = path.join(parsed.dir, `new_${parsed.name}${parsed.ext}`);
            }

            startMute(tab.id, filename, sourcePath, stem, outputPath, downloadModel);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Separate Audio Status (used by the UI to poll progress)
    app.get("/api/separate/status", async (c) => {
        try {
            await checkLogin(c);
            const job = getSeparateJob();
            return c.json({
                ok: true,
                busy: isSeparateBusy(),
                modelInstalled: isModelInstalled(),
                ortInstalled: isOrtInstalled(),
                job,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Serve audio file
    app.get("/api/tab/:id/audio/:filename", async (c) => {
        try {
            const id = c.req.param("id");
            const tab = await getTab(id);
            if (!tab.public) {
                await checkLogin(c);
            }

            const filename = c.req.param("filename");
            checkFilename(filename);
            const filePath = path.join(tabDir, id, filename);

            // Check if file exists
            if (!await fs.exists(filePath)) {
                throw new Error("Audio file not found");
            }

            // serve the file
            const stat = await Deno.stat(filePath);
            const size = stat.size;
            const rangeHeader = c.req.header("range");

            // HTML audio/video needs HTTP range support to seek (e.g. jumping
            // the cursor to a highlighted bar), so serve partial content when
            // a Range header is present.
            const encodedFilename = encodeURIComponent(filename);
            let mime = "application/octet-stream";
            let mimeList: Record<string, string> = {
                "mp3": "audio/mpeg",
                "ogg": "audio/ogg",
                "m4a": "audio/mp4",
            };

            const ext = filename.split(".").pop()?.toLowerCase();
            if (ext && mimeList[ext]) {
                mime = mimeList[ext];
            }

            const baseHeaders = {
                "Content-Type": mime,
                "Accept-Ranges": "bytes",
                "Content-Disposition": `attachment; filename="${encodedFilename}"`,
            };

            if (rangeHeader) {
                const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
                if (m) {
                    let start = m[1] ? parseInt(m[1], 10) : 0;
                    let end = m[2] ? parseInt(m[2], 10) : size - 1;
                    if (isNaN(start)) {
                        start = 0;
                    }
                    if (isNaN(end) || end >= size) {
                        end = size - 1;
                    }
                    if (start > end || start >= size) {
                        return c.body(null, 416, { "Content-Range": `bytes */${size}` });
                    }
                    // Read only the requested slice instead of the whole file
                    const file = await Deno.open(filePath, { read: true });
                    const length = end - start + 1;
                    const buf = new Uint8Array(length);
                    await file.seek(start, Deno.SeekMode.Start);
                    const bytesRead = await file.read(buf);
                    file.close();
                    return c.body(bytesRead !== null ? buf.subarray(0, bytesRead) : buf, 206, {
                        ...baseHeaders,
                        "Content-Range": `bytes ${start}-${end}/${size}`,
                        "Content-Length": String(length),
                    });
                }
            }

            // No Range header: serve the whole file
            const file = await Deno.open(filePath, {
                read: true,
            });

            return c.body(file.readable, 200, {
                ...baseHeaders,
                "Content-Length": String(size),
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Add Youtube (/api/tab/${tabID}/youtube)
    app.post("/api/tab/:id/youtube", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");

            const body = await c.req.json();
            const data = YoutubeAddDataSchema.parse(body);

            await checkTabExists(id);
            await addYoutube(id, data.videoID);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Save Youtube config (POST /api/tab/${tabID}/youtube/${videoID})
    app.post("/api/tab/:id/youtube/:videoID", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");
            const videoID = c.req.param("videoID");

            const body = await c.req.json();
            const data = SyncRequestSchema.parse(body);

            await checkTabExists(id);
            await updateYoutube(id, videoID, data);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Remove Youtube (DELETE /api/tab/${tabID}/youtube/${videoID})
    app.delete("/api/tab/:id/youtube/:videoID", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");
            const videoID = c.req.param("videoID");

            await checkTabExists(id);
            await removeYoutube(id, videoID);

            return c.json({
                ok: true,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Serve tab file
    app.get("/api/tab/:id/file", async (c) => {
        try {
            const id = c.req.param("id");

            // Unfortunately AlphaTab does not support cookie auth, we need a short lived temp token to auth via query param
            const tempToken = c.req.query("tempToken");

            // Check kv for temp token
            if (tempToken) {
                const tokenData = await kv.get(["temp_token", tempToken]);
                if (!tokenData.value) {
                    throw new Error("Invalid or expired temp token");
                }

                if (tokenData.value !== id) {
                    throw new Error("Temp token does not match tab ID");
                }

                // Delete the token after use
                await kv.delete(["temp_token", tempToken]);
            } else {
                await checkLogin(c);
            }

            let originalFilename = "tab.gp";
            let filePath = "";
            const storedPath = getLibraryTabStoredPath(id);
            if (storedPath) {
                const tab = getLibraryTab(id);
                if (!tab) {
                    throw new Error("Tab not found");
                }
                filePath = resolveStoredPath(storedPath);
                originalFilename = tab.originalFilename;
            } else {
                const tab = await getTab(id);
                filePath = getTabFilePath(tab);
                originalFilename = tab.originalFilename;
            }

            // Check if file exists
            if (!await fs.exists(filePath)) {
                throw new Error("Tab file not found");
            }

            // serve the file
            const file = await Deno.open(filePath, {
                read: true,
            });

            const encodedOriginalFilename = encodeURIComponent(originalFilename);

            return c.body(file.readable, 200, {
                "Content-Type": "application/octet-stream",
                "Content-Disposition": `attachment; filename="${encodedOriginalFilename}"`,
            });
        } catch (e) {
            console.error(e);
            return generalError(c, e);
        }
    });

    // Generate temp token for tab file access
    app.get("/api/tab/:id/temp-token", async (c) => {
        try {
            const id = c.req.param("id");

            const tab = await getTabInfoForAccess(id);
            if (!tab) {
                throw new Error("Tab not found");
            }
            if (!tab.public) {
                await checkLogin(c);
            }

            const token = crypto.randomUUID();

            // expireIn 20 seconds

            await kv.set(["temp_token", token], tab.id, { expireIn: 20 * 1000 });
            return c.json({
                ok: true,
                token,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    app.get("/api/settings", async (c) => {
        try {
            const session = await getCurrentSession(c);
            const entry = await kv.get(["user_setting", session.user.id]);
            const setting = entry.value;
            if (!setting) {
                throw new Error("Settings not found on server");
            }
            return c.json({
                ok: true,
                setting,
            });
        } catch (e) {
            return generalError(c, e);
        }
    });

    app.post("/api/settings", async (c) => {
        try {
            const session = await getCurrentSession(c);
            const body = await c.req.json();
            await kv.set(["user_setting", session.user.id], body);
            return c.json({ ok: true });
        } catch (e) {
            return generalError(c, e);
        }
    });

    // Open folder and Open external (Windows only)
    app.post("/api/tab/:id/open-folder", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");
            const tab = await getTab(id);

            if (!Deno.build.standalone || Deno.build.os !== "windows") {
                throw new Error("Open folder is only supported on Windows");
            }
            const folder = getTabFolderPath(tab);
            const child = new Deno.Command("explorer.exe", {
                args: [folder],
                stdout: "null",
                stderr: "null",
            }).spawn();
            await child.status;
            return c.json({ ok: true });
        } catch (e) {
            return generalError(c, e);
        }
    });

    app.post("/api/tab/:id/open-external", async (c) => {
        try {
            await checkLogin(c);
            const id = c.req.param("id");
            const tab = await getTab(id);

            if (!Deno.build.standalone || Deno.build.os !== "windows") {
                throw new Error("Open external is only supported on Windows");
            }

            const fullPath = getTabFullFilePath(tab);
            const child = new Deno.Command("cmd", {
                args: ["/c", "start", "", fullPath],
                stdout: "null",
                stderr: "null",
            }).spawn();
            await child.status;
            return c.json({ ok: true });
        } catch (e) {
            return generalError(c, e);
        }
    });

    const musicBrainz = {
        userAgent: Deno.env.get("MYTABS_MUSICBRAINZ_USER_AGENT") ?? `its-mytabs/${appVersion} (${Deno.env.get("MYTABS_CONTACT_EMAIL") ?? "https://github.com/louislam/its-mytabs"})`,
        timeoutMs: Number(Deno.env.get("MYTABS_MUSICBRAINZ_TIMEOUT_MS") ?? 10_000),
    };
    registerImportRoutes(app, { musicBrainz });
    registerLibraryMaintenanceRoutes(app, { enabled: true, musicBrainz });

    app.get("/", (c) => {
        return c.html(indexHTML);
    });

    // Serve static files
    // @ts-ignore No idea why ts is complaining here
    app.get(
        "*",
        serveStatic({
            root: path.join(frontendDir),
        }),
    );

    // if /api/* not found, return 404
    app.all("/api/*", (c) => {
        return c.json({
            ok: false,
            msg: "Page Not found",
        }, 404);
    });

    // For SPA, always return index.html
    app.notFound((c) => {
        return c.html(indexHTML, 200);
    });

    const signalHandler = () => {
        closeServer();
        Deno.exit();
    };

    // Close Server event
    Deno.addSignalListener("SIGINT", signalHandler);

    if (Deno.build.os === "linux") {
        Deno.addSignalListener("SIGTERM", signalHandler);
    }

    // Unhandled Rejection
    globalThis.addEventListener("unhandledrejection", (e) => {
        console.log("unhandled rejection at:", e.promise, "reason:", e.reason);
        e.preventDefault();
    });
}

async function runLegacyLibraryMigration() {
    try {
        const result = await migrateLegacyTabsToLibrary();
        if (result.scanned > 0) {
            console.log(`Legacy library migration: ${result.migrated} migrated, ${result.skipped} skipped, ${result.failed} failed.`);
        }
        if (result.failed > 0) {
            for (const detail of result.details.filter((detail) => detail.status === "failed")) {
                console.warn(`Legacy library migration failed for tab ${detail.id}: ${detail.reason}`);
            }
        }
    } catch (error) {
        console.error("Legacy library migration failed:", error);
    }
}

export function closeServer() {
    if (httpServer) {
        httpServer.close();
    }
    kv.close();
    db.close();
    console.log("Server closed");
}

async function getTabInfoForAccess(id: string) {
    try {
        return await getTab(id);
    } catch (error) {
        const tab = getLibraryTabInfo(id);
        if (tab) {
            return tab;
        }
        throw error;
    }
}

function getDefaultImportRoot(): string {
    return (Deno.env.get("MYTABS_IMPORT_ROOTS") ?? "").split(path.DELIMITER).map((root) => root.trim()).find(Boolean) ?? "";
}

function generalError(c: Context, e: unknown) {
    if (e instanceof ZodError) {
        let message = "";
        for (const issue of e.issues) {
            message += `${issue.path.join(".")}: ${issue.message}\n`;
        }
        return c.json({
            ok: false,
            msg: message,
        }, 400);
    } else if (e instanceof Error) {
        return c.json({
            ok: false,
            msg: e.message,
        }, 400);
    } else {
        return c.json({
            ok: false,
            msg: "Unknown error",
        }, 400);
    }
}

if (import.meta.main) {
    await main();
}
