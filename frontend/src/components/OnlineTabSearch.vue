<script setup lang="ts">
import { onMounted, ref } from "vue";
import { baseURL } from "../app.js";
import { notify } from "@kyvg/vue3-notification";

export interface OnlineTabResult {
    artist: string;
    title: string;
    path: string;
    source: string;
}

const props = withDefaults(
    defineProps<{
        initialQuery?: string;
        actionLabel?: string;
        autoSearch?: boolean;
        busy?: boolean;
    }>(),
    {
        initialQuery: "",
        actionLabel: "Cargar Tab",
        autoSearch: false,
        busy: false,
    },
);

const emit = defineEmits<{
    (e: "select", item: OnlineTabResult): void;
}>();

const query = ref(props.initialQuery);
const searching = ref(false);
const searched = ref(false);
const results = ref<OnlineTabResult[]>([]);

async function search() {
    const q = query.value.trim();
    if (!q) {
        return;
    }
    searching.value = true;
    searched.value = true;
    try {
        const res = await fetch(baseURL + `/api/tabs/search-online?q=${encodeURIComponent(q)}`, {
            credentials: "include",
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
            throw new Error(data.msg || "Tab search failed");
        }
        results.value = Array.isArray(data.results) ? data.results : [];
    } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : "Search failed";
        notify({ text: msg, type: "error" });
    } finally {
        searching.value = false;
    }
}

onMounted(() => {
    if (props.autoSearch && query.value.trim()) {
        search();
    }
});
</script>

<template>
    <div class="online-tab-search">
        <div class="input-group mb-2">
            <input
                v-model="query"
                type="text"
                class="form-control"
                placeholder="Buscar tablatura Guitar Pro (ej: Muse Hysteria)..."
                @keyup.enter="search"
            />
            <button class="btn btn-primary" @click="search" :disabled="searching || !query.trim()">
                {{ searching ? "Buscando..." : "Buscar Tab" }}
            </button>
        </div>

        <div v-if="results.length > 0" class="tab-results">
            <div
                v-for="item in results"
                :key="item.path"
                class="tab-result-item"
                @click="!busy && emit('select', item)"
            >
                <div class="tab-info">
                    <div class="tab-title">{{ item.title }}</div>
                    <div class="tab-meta">
                        <span>{{ item.artist || "Unknown Artist" }}</span>
                        <span class="badge bg-secondary ms-2">{{ item.source }}</span>
                    </div>
                </div>
                <button class="btn btn-sm btn-outline-info flex-shrink-0" :disabled="busy">
                    {{ busy ? "Cargando..." : actionLabel }}
                </button>
            </div>
        </div>
        <div v-else-if="searched && !searching" class="text-secondary small py-2">
            No se encontraron tablaturas con ese texto. Prueba solo con el nombre de la canción o del artista.
        </div>
    </div>
</template>

<style scoped lang="scss">
.tab-results {
    max-height: 250px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 8px;
}

.tab-result-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    background: #2b3035;
    border: 1px solid #3c4248;
    cursor: pointer;
    transition: background-color 0.15s, border-color 0.15s;

    &:hover {
        background: #343a40;
        border-color: #0dcaf0;
    }
}

.tab-info {
    flex: 1;
    min-width: 0;

    .tab-title {
        font-size: 0.9rem;
        font-weight: 600;
        color: #f8f9fa;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .tab-meta {
        font-size: 0.78rem;
        color: #adb5bd;
        margin-top: 2px;
    }
}
</style>
