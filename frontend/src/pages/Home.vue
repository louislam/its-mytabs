<script>
import { defineComponent } from "vue";
import { notify } from "@kyvg/vue3-notification";
import { baseURL, getSetting } from "../app.js";
import { isLoggedIn } from "../auth-client.js";
import TabItem from "../components/TabItem.vue";

export default defineComponent({
    components: {
        TabItem,
    },

    data() {
        return {
            tabList: [],
            ready: false,
            isLoggedIn: false,
            searchQuery: "",
            selectedPlaylist: "",
            setting: {},
            recentLimit: 20,
        };
    },

    async mounted() {
        this.isLoggedIn = await isLoggedIn();
        this.setting = getSetting();

        if (!this.isLoggedIn) {
            this.$router.push("/login");
            return;
        }

        try {
            const res = await fetch(baseURL + "/api/tabs", { credentials: "include" });
            const data = await res.json();
            // The API can return { ok: false } without a tabs array (e.g. an
            // expired session), so guard against assigning undefined.
            this.tabList = Array.isArray(data.tabs) ? data.tabs : [];
            this.ready = true;

            await this.$nextTick();
            this.$refs.searchInput?.focus();
        } catch (error) {
            notify({
                text: error.message,
                type: "error",
            });
        }
    },

    computed: {
        allPlaylists() {
            const set = new Set();
            for (const tab of this.tabList) {
                if (Array.isArray(tab.playlists)) {
                    for (const p of tab.playlists) {
                        if (p) set.add(p);
                    }
                }
            }
            return Array.from(set).sort((a, b) => a.localeCompare(b));
        },

        filteredTabList() {
            let list = this.tabList;
            if (this.selectedPlaylist) {
                list = list.filter((tab) => Array.isArray(tab.playlists) && tab.playlists.includes(this.selectedPlaylist));
            }
            if (!this.searchQuery.trim()) return list;

            const query = this.searchQuery.trim().toLowerCase();

            return list.filter((tab) => {
                const title = (tab.title || "").toLowerCase();
                const artist = (tab.artist || "").toLowerCase();
                return title.includes(query) || artist.includes(query);
            });
        },

        favoritedTabs() {
            return this.tabList.filter((tab) => tab.fav);
        },

        // Tabs the user opened most recently (tracked via lastAccessAt in KV).
        recentTabs() {
            const opened = this.tabList
                .filter((tab) => tab.lastAccessAt)
                .sort((a, b) => new Date(b.lastAccessAt).getTime() - new Date(a.lastAccessAt).getTime());
            return opened.slice(0, this.recentLimit);
        },

        groupedTabs() {
            const groups = {};

            for (const tab of this.filteredTabList) {
                const rawArtist = tab.artist || "Unknown Artist";

                // Normalize for grouping (ignore case + trim)
                const key = rawArtist.trim().toLowerCase();

                if (!groups[key]) {
                    groups[key] = {
                        displayName: rawArtist.trim() || "Unknown Artist",
                        tabs: [],
                    };
                }

                groups[key].tabs.push(tab);
            }

            // Sort artists alphabetically
            const sortedArtists = Object.values(groups).sort((a, b) => a.displayName.localeCompare(b.displayName));

            // Sort songs alphabetically inside each artist
            sortedArtists.forEach((group) => {
                group.tabs.sort((a, b) => (a.title || "").localeCompare(b.title || ""));
            });

            return sortedArtists;
        },
    },

    methods: {
        handleFavToggled() {
            // Force re-render by creating a new array reference
            this.tabList = [...this.tabList];
        },

        async deleteTab(id, title, artist) {
            if (!confirm(`Are you sure you want to delete ${artist} - ${title}?`)) return;

            try {
                const res = await fetch(baseURL + `/api/tab/${id}`, {
                    method: "DELETE",
                    credentials: "include",
                });

                if (res.status === 200) {
                    this.tabList = this.tabList.filter((tab) => tab.id !== id);

                    notify({
                        text: "Tab deleted successfully",
                        type: "success",
                    });
                } else {
                    const data = await res.json();
                    throw new Error(data.message || "Failed to delete tab");
                }
            } catch (error) {
                notify({
                    text: error.message,
                    type: "error",
                });
            }
        },
    },
});
</script>

<template>
    <div class="container-fluid home-container">
        <div class="row" v-if="ready">
            <!-- Column 1: Tab List with search -->
            <div class="col-md-12 col-lg-4 order-3 order-lg-0 home-col-tablist">
                <div class="search-section mb-3 pe-3 ps-3">
                    <div class="input-group">
                        <span class="input-group-text">
                            <font-awesome-icon icon="magnifying-glass" />
                        </span>

                        <input
                            type="text"
                            class="form-control search-input"
                            v-model="searchQuery"
                            placeholder="Search by title or artist..."
                            ref="searchInput"
                            aria-label="Search tabs"
                        />

                        <button
                            class="input-group-text bg-transparent border-0 cursor-pointer"
                            type="button"
                            @click='searchQuery = ""'
                            v-if="searchQuery"
                            aria-label="Clear search"
                        >
                            ✕
                        </button>
                    </div>
                </div>

                <div v-if="allPlaylists.length > 0" class="mb-2 ms-3 me-3 d-flex flex-wrap gap-1">
                    <button
                        class="btn btn-sm"
                        :class='selectedPlaylist === "" ? "btn-primary" : "btn-outline-secondary"'
                        @click='selectedPlaylist = ""'
                    >
                        All
                    </button>
                    <button
                        v-for="pl in allPlaylists"
                        :key="pl"
                        class="btn btn-sm"
                        :class='selectedPlaylist === pl ? "btn-primary" : "btn-outline-secondary"'
                        @click="selectedPlaylist = pl"
                    >
                        {{ pl }}
                    </button>
                </div>

                <div class="mb-2 ms-3">
                    Total Tabs: {{ tabList.length }}
                    <span v-if="searchQuery" class="text-muted">
                        ({{ filteredTabList.length }} shown)
                    </span>
                </div>

                <template v-if="this.setting.groupByArtist && groupedTabs">
                    <div v-for="group in groupedTabs" :key="group.displayName" class="mb-4 ms-3">
                        <h4>{{ group.displayName }}</h4>

                        <TabItem
                            v-for="tab in group.tabs"
                            :key="tab.id"
                            :tab="tab"
                            :show-artist="false"
                            @delete="deleteTab"
                            @favToggled="handleFavToggled"
                        />
                    </div>
                </template>

                <template v-else>
                    <TabItem
                        v-for="tab in filteredTabList"
                        :key="tab.id"
                        :tab="tab"
                        :show-artist="true"
                        @delete="deleteTab"
                        @favToggled="handleFavToggled"
                    />
                </template>

                <div
                    v-if="filteredTabList.length === 0 && searchQuery"
                    class="empty-state text-center py-5 mb-4 fs-5"
                >
                    <p class="text-muted">No tabs found for "{{ searchQuery }}"</p>

                    <button class="btn btn-sm btn-outline-secondary" @click='searchQuery = ""'>
                        Clear search
                    </button>
                </div>
            </div>

            <!-- Column 2: Recent Tabs -->
            <div class="col-md-12 col-lg-4 order-1 order-lg-0 box box-left">
                <div class="ms-3 mb-2">
                    <h4>Recent Tabs</h4>
                </div>

                <div v-if="recentTabs.length === 0" class="empty-msg">
                    No Recent Tabs
                </div>

                <TabItem
                    v-for="tab in recentTabs"
                    :key="`recent-${tab.id}`"
                    :tab="tab"
                    :show-artist="true"
                    @delete="deleteTab"
                    @favToggled="handleFavToggled"
                />
            </div>

            <!-- Column 3: Fav Tabs -->
            <div class="col-md-12 col-lg-4 order-2 order-lg-0 box box-right">
                <div class="ms-3 mb-2">
                    <h4>Favorite Tabs</h4>
                </div>

                <div v-if="favoritedTabs.length === 0" class="empty-msg">
                    No Favorite Tabs
                </div>

                <TabItem
                    v-for="tab in favoritedTabs"
                    :key="`fav-${tab.id}`"
                    :tab="tab"
                    :show-artist="true"
                    @delete="deleteTab"
                    @favToggled="handleFavToggled"
                />
            </div>
        </div>
    </div>
</template>

<style scoped lang="scss">
@import "../styles/vars.scss";

.artist-group {
    h3 {
        margin-bottom: 8px;
        margin-top: 20px;
    }
}

h4 {
    color: $color2-dark;
}

.box {
    background-color: rgba(0, 0, 0, 0.16);
    padding: 25px;

    // Not Mobile
    .desktop & {
        position: sticky;
        top: 20px;
        align-self: flex-start;
        height: calc(100vh - 160px);
        overflow-y: auto;

        &.box-left {
            border-radius: 25px 0 0 25px;
            border-right: 1px solid rgba(255, 255, 255, 0.04);
        }

        &.box-right {
            border-radius: 0 25px 25px 0;
        }
    }

    .mobile & {
        margin-bottom: 25px;
    }
}

.empty-msg {
    text-align: center;
    color: $color2-dark;
    font-size: 1.1rem;
    margin-top: 20px;
}

.desktop .home-container {
    padding-right: 26px;
}
</style>
