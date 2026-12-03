<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { baseURL, checkFetch, generalError } from "../app.js";
import { notify } from "@kyvg/vue3-notification";
import { supportedFormatCommaString } from "../../../backend/common.js";
import OnlineTabSearch, { type OnlineTabResult } from "./OnlineTabSearch.vue";

const props = defineProps<{
    tabId: string | number;
    title: string;
    artist: string;
}>();

const emit = defineEmits<{
    (e: "close"): void;
    (e: "replaced"): void;
}>();

/**
 * Strip noisy YouTube suffixes like "(Official Video)", "[Bass Cover]", "(HD)"
 * so tab search queries are clean.
 */
function cleanSongQuery(artist: string, title: string): string {
    const cleanTitle = (title || "")
        .replace(/\((official|music|lyric|audio|video|visualizer|hd|4k|live|bass\s*cover|bass\s*tab)[^)]*\)/gi, "")
        .replace(/\[(official|music|lyric|audio|video|visualizer|hd|4k|live|bass\s*cover|bass\s*tab)[^\]]*\]/gi, "")
        .replace(/\s+/g, " ")
        .trim();

    const cleanArtist = (artist || "").trim();
    const normTitle = cleanTitle.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const normArtist = cleanArtist.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

    // Avoid duplicating artist if title already contains it (e.g. "Soda Stereo - Entre Caníbales")
    const combined = cleanArtist && !normTitle.includes(normArtist)
        ? `${cleanArtist} - ${cleanTitle}`
        : cleanTitle;

    return combined.replace(/\s+/g, " ").trim();
}

const query = ref(cleanSongQuery(props.artist, props.title));
const localTabs = ref<{ id: string; title: string; artist: string }[]>([]);
const tabUrl = ref("");
const uploading = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

const encodedQuery = computed(() => encodeURIComponent(query.value.trim()));

const matchingLocalTabs = computed(() => {
    const q = query.value.trim().toLowerCase();
    if (!q) {
        return [];
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    return localTabs.value
        .filter((t) => String(t.id) !== String(props.tabId))
        .filter((t) => {
            const haystack = `${t.artist || ""} ${t.title || ""}`.toLowerCase();
            return tokens.every((tok) => haystack.includes(tok));
        })
        .slice(0, 6);
});

const externalProviders = computed(() => [
    {
        name: "GProTab (Gratis .gp)",
        url: `https://gprotab.net/en/search?q=${encodedQuery.value}`,
        badge: ".gp / .gp5",
    },
    {
        name: "Ultimate Guitar",
        url: `https://www.ultimate-guitar.com/search.php?search_type=title&value=${encodedQuery.value}`,
        badge: "Tabs / GP",
    },
    {
        name: "MuseScore (Bajo)",
        url: `https://musescore.com/sheetmusic?text=${encodedQuery.value}&instrument=72`,
        badge: "MusicXML",
    },
    {
        name: "Songsterr",
        url: `https://www.songsterr.com/?pattern=${encodedQuery.value}`,
        badge: "Referencia",
    },
]);

onMounted(async () => {
    try {
        const res = await fetch(baseURL + "/api/tabs", { credentials: "include" });
        const data = await res.json();
        if (Array.isArray(data.tabs)) {
            localTabs.value = data.tabs;
        }
    } catch {
        // Ignore if not logged in or offline
    }
});

async function uploadFile(file: File) {
    uploading.value = true;
    try {
        const formData = new FormData();
        formData.append("file", file);
        const res = await fetch(baseURL + `/api/tab/${props.tabId}/replace`, {
            method: "POST",
            credentials: "include",
            body: formData,
        });
        await checkFetch(res);
        notify({ text: "Tablatura cargada y guardada!", type: "success" });
        emit("replaced");
        emit("close");
    } catch (e) {
        generalError(e);
    } finally {
        uploading.value = false;
    }
}

function onFileChange(e: Event) {
    const input = e.target as HTMLInputElement;
    if (input.files && input.files[0]) {
        uploadFile(input.files[0]);
    }
}

function onDrop(e: DragEvent) {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) {
        uploadFile(file);
    }
}

async function importFromGProTab(item: OnlineTabResult) {
    uploading.value = true;
    try {
        const res = await fetch(baseURL + `/api/tab/${props.tabId}/import-gprotab`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: item.path }),
        });
        await checkFetch(res);
        notify({ text: `Tablatura "${item.title}" cargada y guardada!`, type: "success" });
        emit("replaced");
        emit("close");
    } catch (e) {
        generalError(e);
    } finally {
        uploading.value = false;
    }
}

async function importFromUrl() {
    if (!tabUrl.value.trim()) {
        return;
    }
    uploading.value = true;
    try {
        const res = await fetch(baseURL + `/api/tab/${props.tabId}/replace-url`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: tabUrl.value.trim() }),
        });
        await checkFetch(res);
        notify({ text: "Tablatura importada desde URL!", type: "success" });
        emit("replaced");
        emit("close");
    } catch (e) {
        generalError(e);
    } finally {
        uploading.value = false;
    }
}
</script>

<template>
    <div class="tab-modal-backdrop" @click.self="emit('close')">
        <div class="tab-modal-card">
            <div class="d-flex justify-content-between align-items-center mb-3">
                <h5 class="mb-0">Buscar Tablatura para esta Canción</h5>
                <button class="btn-close btn-close-white" @click="emit('close')"></button>
            </div>

            <OnlineTabSearch
                :initial-query="query"
                :auto-search="true"
                :busy="uploading"
                action-label="Cargar Tab"
                @select="importFromGProTab"
                class="mb-3"
            />

            <!-- Local matches -->
            <div v-if="matchingLocalTabs.length > 0" class="mb-3">
                <div class="small text-info fw-semibold mb-1">En tu biblioteca local:</div>
                <div class="list-group">
                    <a
                        v-for="t in matchingLocalTabs"
                        :key="t.id"
                        :href="`/tab/${t.id}`"
                        class="list-group-item list-group-item-action bg-dark text-light border-secondary d-flex justify-content-between align-items-center"
                    >
                        <span>{{ t.artist ? `${t.artist} - ` : "" }}{{ t.title }}</span>
                        <span class="badge bg-primary">Abrir</span>
                    </a>
                </div>
            </div>

            <!-- External search portals -->
            <div class="mb-3">
                <div class="small text-secondary mb-2">Buscar archivo Guitar Pro / MusicXML en portales:</div>
                <div class="row g-2">
                    <div class="col-6" v-for="p in externalProviders" :key="p.name">
                        <a
                            :href="p.url"
                            target="_blank"
                            rel="noopener"
                            class="btn btn-outline-light btn-sm w-100 d-flex justify-content-between align-items-center"
                        >
                            <span>{{ p.name }}</span>
                            <span class="badge bg-secondary">{{ p.badge }}</span>
                        </a>
                    </div>
                </div>
            </div>

            <hr class="border-secondary" />

            <!-- Instant upload / replace without losing YouTube link -->
            <div
                class="drop-zone mb-3"
                @dragover.prevent
                @drop="onDrop"
                @click="fileInput?.click()"
            >
                <input
                    ref="fileInput"
                    type="file"
                    class="d-none"
                    :accept="supportedFormatCommaString"
                    @change="onFileChange"
                />
                <div class="fw-semibold">
                    {{ uploading ? "Cargando tablatura..." : "Arrastra aquí tu archivo .gp / .gp5 / .gpx / .musicxml (o haz clic)" }}
                </div>
                <div class="small text-secondary mt-1">
                    Se cargará en esta canción conservando tu vídeo de YouTube y sincronización.
                </div>
            </div>

            <!-- Direct URL import -->
            <div class="input-group input-group-sm">
                <input
                    v-model="tabUrl"
                    type="text"
                    class="form-control"
                    placeholder="O pega URL directa a un archivo .gp / .gp5 / .musicxml..."
                    @keyup.enter="importFromUrl"
                />
                <button class="btn btn-primary" @click="importFromUrl" :disabled="uploading || !tabUrl.trim()">
                    Importar URL
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped lang="scss">
.tab-modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.7);
    z-index: 2050;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
}

.tab-modal-card {
    background: #212529;
    color: #f8f9fa;
    border: 1px solid #3c4248;
    border-radius: 10px;
    padding: 20px;
    width: 100%;
    max-width: 580px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
}

.drop-zone {
    border: 2px dashed #495057;
    border-radius: 8px;
    padding: 16px;
    text-align: center;
    cursor: pointer;
    background: #1b1f23;
    transition: border-color 0.15s, background-color 0.15s;

    &:hover {
        border-color: #0d6efd;
        background: #252a30;
    }
}
</style>
