<script setup lang="ts">
import { ref } from "vue";
import { baseURL } from "../app.js";
import { notify } from "@kyvg/vue3-notification";

export interface YoutubeSearchResult {
    videoID: string;
    title: string;
    channel: string;
    duration: string;
    thumbnail: string;
}

const props = withDefaults(
    defineProps<{
        initialQuery?: string;
        actionLabel?: string;
    }>(),
    {
        initialQuery: "",
        actionLabel: "Select",
    },
);

const emit = defineEmits<{
    (e: "select", item: YoutubeSearchResult): void;
}>();

const query = ref(props.initialQuery);
const searching = ref(false);
const results = ref<YoutubeSearchResult[]>([]);
const searched = ref(false);

async function search() {
    const q = query.value.trim();
    if (!q) {
        return;
    }
    searching.value = true;
    searched.value = true;
    try {
        const res = await fetch(baseURL + `/api/youtube/search?q=${encodeURIComponent(q)}`, {
            credentials: "include",
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
            throw new Error(data.msg || "YouTube search failed");
        }
        results.value = Array.isArray(data.results) ? data.results : [];
    } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : "Search failed";
        notify({ text: msg, type: "error" });
    } finally {
        searching.value = false;
    }
}
</script>

<template>
    <div class="yt-search">
        <div class="input-group mb-2">
            <input
                v-model="query"
                type="text"
                class="form-control"
                placeholder="Search YouTube (e.g. Muse Hysteria bass)..."
                @keyup.enter="search"
            />
            <button class="btn btn-primary" @click="search" :disabled="searching || !query.trim()">
                {{ searching ? "Searching..." : "Search" }}
            </button>
        </div>

        <div v-if="results.length > 0" class="yt-results">
            <div
                v-for="item in results"
                :key="item.videoID"
                class="yt-result-item"
                @click="emit('select', item)"
            >
                <img :src="item.thumbnail" :alt="item.title" class="yt-thumb" loading="lazy" />
                <div class="yt-info">
                    <div class="yt-title">{{ item.title }}</div>
                    <div class="yt-meta">{{ item.channel }} · {{ item.duration }}</div>
                </div>
                <button class="btn btn-sm btn-outline-primary flex-shrink-0">
                    {{ actionLabel }}
                </button>
            </div>
        </div>
        <div v-else-if="searched && !searching" class="text-secondary small py-2">
            No results found. Try different keywords or paste a YouTube URL directly.
        </div>
    </div>
</template>

<style scoped lang="scss">
.yt-results {
    max-height: 280px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 8px;
}

.yt-result-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px;
    border-radius: 8px;
    background: #2b3035;
    border: 1px solid #3c4248;
    cursor: pointer;
    transition: background-color 0.15s, border-color 0.15s;

    &:hover {
        background: #343a40;
        border-color: #0d6efd;
    }
}

.yt-thumb {
    width: 88px;
    height: 50px;
    object-fit: cover;
    border-radius: 4px;
    flex-shrink: 0;
}

.yt-info {
    flex: 1;
    min-width: 0;

    .yt-title {
        font-size: 0.88rem;
        font-weight: 600;
        color: #f8f9fa;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .yt-meta {
        font-size: 0.76rem;
        color: #adb5bd;
        margin-top: 2px;
    }
}
</style>
