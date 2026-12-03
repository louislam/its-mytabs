export interface YoutubeSearchResult {
    videoID: string;
    title: string;
    channel: string;
    duration: string;
    thumbnail: string;
}

/**
 * Search YouTube videos by keyword without requiring an API key,
 * by parsing `ytInitialData` from YouTube's search results page.
 */
export async function searchYoutubeVideos(query: string, limit = 12): Promise<YoutubeSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) {
        return [];
    }

    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(trimmed)}`;
    const res = await fetch(url, {
        headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
        },
        signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
        throw new Error(`YouTube search failed with status ${res.status}`);
    }

    const html = await res.text();
    const marker = "var ytInitialData = ";
    const startIdx = html.indexOf(marker);
    if (startIdx === -1) {
        throw new Error("Could not parse YouTube search results");
    }

    const jsonStart = startIdx + marker.length;
    const endIdx = html.indexOf(";</script>", jsonStart);
    if (endIdx === -1) {
        throw new Error("Could not find end of YouTube search data");
    }

    const data = JSON.parse(html.slice(jsonStart, endIdx));
    const sections =
        data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ?? [];

    const results: YoutubeSearchResult[] = [];
    for (const section of sections) {
        const items = section?.itemSectionRenderer?.contents ?? [];
        for (const item of items) {
            const v = item?.videoRenderer;
            if (!v || !v.videoId) {
                continue;
            }
            const title = v.title?.runs?.map((r: { text?: string }) => r.text ?? "").join("") || "Untitled";
            const channel = v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || "";
            const duration = v.lengthText?.simpleText || "LIVE";
            const thumbs = v.thumbnail?.thumbnails ?? [];
            const thumbnail = thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`;

            results.push({
                videoID: v.videoId,
                title,
                channel,
                duration,
                thumbnail,
            });

            if (results.length >= limit) {
                return results;
            }
        }
    }

    return results;
}
