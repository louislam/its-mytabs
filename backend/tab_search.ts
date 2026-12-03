import * as cheerio from "cheerio";
import { supportedFormatList } from "./common.ts";

export interface OnlineTabResult {
    artist: string;
    title: string;
    path: string;
    source: string;
}

async function fetchGProSearch(type: "song" | "band", q: string): Promise<OnlineTabResult[]> {
    const url = `https://gprotab.net/en/search?type=${type}&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
        headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
        return [];
    }

    const html = await res.text();
    const $ = cheerio.load(html);
    const results: OnlineTabResult[] = [];
    const seen = new Set<string>();

    $("a.tab-name").each((_, el) => {
        const $name = $(el);
        const tabPath = ($name.attr("href") || "").trim();
        const title = $name.text().trim();
        if (!tabPath.startsWith("/en/tabs/") || !title || seen.has(tabPath)) {
            return;
        }
        // The matching band link is typically the preceding a.tab-band sibling/parent element
        const $band = $name.prevAll("a.tab-band").first();
        const artist = $band.text().trim() || tabPath.split("/")[3]?.replace(/-/g, " ") || "";
        seen.add(tabPath);
        results.push({
            artist,
            title,
            path: tabPath,
            source: "GProTab",
        });
    });

    return results;
}

function stripAccents(str: string): string {
    return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Search free Guitar Pro tabs on GProTab.net by song/artist query.
 */
export async function searchOnlineTabs(query: string, limit = 20): Promise<OnlineTabResult[]> {
    const trimmed = stripAccents(query.trim())
        .replace(/\((official|music|lyric|audio|video|visualizer|hd|4k|live|bass\s*cover|bass\s*tab)[^)]*\)/gi, "")
        .replace(/\[(official|music|lyric|audio|video|visualizer|hd|4k|live|bass\s*cover|bass\s*tab)[^\]]*\]/gi, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!trimmed) {
        return [];
    }

    const queriesToTry: Array<{ type: "song" | "band"; q: string }> = [];

    // If formatted as "Artist - Song", prioritize searching the Song part first
    const dashParts = trimmed.split(/\s+[-–—|]\s+/).map((p) => p.trim()).filter(Boolean);
    if (dashParts.length >= 2) {
        const songPart = dashParts.slice(1).join(" ");
        queriesToTry.push({ type: "song", q: songPart });
        queriesToTry.push({ type: "song", q: `${dashParts[0]} ${songPart}` });
    } else {
        queriesToTry.push({ type: "song", q: trimmed });
    }

    const words = trimmed.replace(/[-–—|]/g, " ").split(/\s+/).filter((w) => w.length >= 3);
    if (words.length >= 2) {
        queriesToTry.push({ type: "song", q: words.slice(-2).join(" ") });
        queriesToTry.push({ type: "song", q: words[words.length - 1] });
    }

    const combined: OnlineTabResult[] = [];
    const seen = new Set<string>();

    for (const attempt of queriesToTry) {
        if (combined.length >= limit) {
            break;
        }
        const batch = await fetchGProSearch(attempt.type, attempt.q);
        for (const item of batch) {
            if (!seen.has(item.path)) {
                seen.add(item.path);
                combined.push(item);
            }
        }
        if (combined.length >= 5) {
            break;
        }
    }

    // Rank results matching more query tokens + "bass" higher
    const lowerTokens = words.map((w) => w.toLowerCase());
    combined.sort((a, b) => {
        const hayA = stripAccents(`${a.artist} ${a.title}`).toLowerCase();
        const hayB = stripAccents(`${b.artist} ${b.title}`).toLowerCase();
        const scoreA = lowerTokens.filter((t) => hayA.includes(t)).length * 10 + (hayA.includes("bass") ? 3 : 0);
        const scoreB = lowerTokens.filter((t) => hayB.includes(t)).length * 10 + (hayB.includes("bass") ? 3 : 0);
        return scoreB - scoreA;
    });

    return combined.slice(0, limit);
}

/**
 * Download a Guitar Pro file from GProTab.net using its relative tab path (e.g. /en/tabs/muse/hysteria).
 */
export async function downloadOnlineTab(tabPath: string): Promise<{ bytes: Uint8Array; ext: string; filename: string }> {
    const cleanPath = (tabPath || "").trim();
    if (!cleanPath.startsWith("/en/tabs/") || cleanPath.includes("..") || cleanPath.includes("?")) {
        throw new Error("Invalid tab path");
    }

    const url = `https://gprotab.net${cleanPath}?download`;
    const res = await fetch(url, {
        headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
        throw new Error(`Failed to download tab (HTTP ${res.status})`);
    }

    const disposition = res.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const filename = match?.[1]?.trim() || `${cleanPath.split("/").pop() || "tab"}.gp5`;
    const ext = filename.split(".").pop()?.toLowerCase() || "gp5";

    if (!supportedFormatList.includes(ext)) {
        throw new Error(`Unsupported tab format: ${ext}`);
    }

    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
        throw new Error("Downloaded tab file is empty");
    }

    return {
        bytes: new Uint8Array(arrayBuffer),
        ext,
        filename,
    };
}
