<script>
import { defineComponent } from "vue";
import Vue3Dropzone from "@jaxtheprime/vue3-dropzone";
import "@jaxtheprime/vue3-dropzone/dist/style.css";
import { notify } from "@kyvg/vue3-notification";
import { baseURL } from "../app.js";
import { extractYoutubeVideoID } from "../util.ts";
import YoutubeSearch from "../components/YoutubeSearch.vue";
import { supportedFormatCommaString } from "../../../backend/common.js";

const alphaTab = await import("@coderline/alphatab");

export default defineComponent({
    components: { Vue3Dropzone, YoutubeSearch },
    data() {
        return {
            files: [],
            supportedFormatCommaString,
            isUploading: false,
            youtubeURL: "",
            youtubeTitle: "",
            youtubeArtist: "",
            isCreatingYoutube: false,
        };
    },
    methods: {
        async upload() {
            if (this.files.length === 0) {
                notify({ text: "Please select at least one file to upload", type: "error" });
                return;
            }

            this.isUploading = true;

            const uploadPromises = this.files.map(async (f) => {
                try {
                    const file = f.file;
                    // Try to parse the file with AlphaTab to ensure it's valid
                    const data = await file.arrayBuffer();

                    const score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(
                        new Uint8Array(data),
                        new alphaTab.Settings(),
                    );

                    // Upload to /api/new-tab
                    const formData = new FormData();
                    formData.append("file", file);
                    formData.append("title", score.title);
                    formData.append("artist", score.artist);

                    const res = await fetch(baseURL + "/api/new-tab", {
                        method: "POST",
                        credentials: "include",
                        body: formData,
                    });

                    if (!res.ok) {
                        const errorData = await res.json();
                        throw new Error(errorData.msg || "Upload failed");
                    }

                    const respData = await res.json();
                    notify({ text: `Uploaded: ${score.artist} - ${score.title}`, type: "success" });
                    return respData.id;
                } catch (err) {
                    notify({ text: `Error with ${f.name}: ${err.message}`, type: "error" });
                    return null;
                }
            });

            const results = await Promise.all(uploadPromises);

            const firstId = results.find((id) => id !== null);
            if (firstId) {
                this.$router.push(`/tab/${firstId}`);
            }

            // Reset Dropzone
            this.isUploading = false;
        },
        dropzoneError(err) {
            console.log(err);
            notify({ text: err.type || "Dropzone error", type: "error" });
        },

        async createEmpty(type) {
            this.isUploading = true;
            try {
                const res = await fetch(baseURL + `/api/new-tab/template/${type}`, {
                    method: "POST",
                    credentials: "include",
                });

                if (!res.ok) {
                    const err = await res.json().catch(() => ({}));
                    throw new Error(err.msg || "Failed to create tab from template");
                }

                const data = await res.json();
                notify({ text: `Created ${type} tab`, type: "success" });
                if (data.id) {
                    this.$router.push(`/tab/${data.id}`);
                }
            } catch (e) {
                notify({ text: e.message || "Unknown error", type: "error" });
            } finally {
                this.isUploading = false;
            }
        },

        async selectYoutubeResult(item) {
            this.youtubeURL = item.videoID;
            this.youtubeTitle = item.title;
            this.youtubeArtist = item.channel;
            await this.createFromYoutube();
        },

        async createFromYoutube() {
            this.isCreatingYoutube = true;
            try {
                const videoID = extractYoutubeVideoID(this.youtubeURL);
                const res = await fetch(baseURL + "/api/new-tab/youtube", {
                    method: "POST",
                    credentials: "include",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        videoID,
                        title: this.youtubeTitle.trim() || "YouTube Bass Tab",
                        artist: this.youtubeArtist.trim(),
                    }),
                });

                if (!res.ok) {
                    const err = await res.json().catch(() => ({}));
                    throw new Error(err.msg || "Failed to create song from YouTube");
                }

                const data = await res.json();
                notify({ text: "YouTube song saved to your library!", type: "success" });
                if (data.id) {
                    this.$router.push(`/tab/${data.id}?audio=youtube-${videoID}`);
                }
            } catch (e) {
                notify({ text: e.message || "Invalid YouTube URL", type: "error" });
            } finally {
                this.isCreatingYoutube = false;
            }
        },
    },
});
</script>

<template>
    <div class="container my-container">
        <div class="display-6 mb-4 mt-5">Upload Guitar Pro or MusicXML files</div>

        <Vue3Dropzone
            v-model="files"
            :maxFileSize="500"
            :multiple="true"
            :maxFiles="10"
            @error="dropzoneError"
        >
            <template #title>Drop your tabs here</template>
            <template #description>Supports {{ supportedFormatCommaString }}</template>
        </Vue3Dropzone>

        <button
            @click="upload"
            class="btn btn-primary w-100 mt-4"
            :disabled="isUploading"
        >
            {{ isUploading ? "Uploading..." : "Upload" }}
        </button>

        <div class="card bg-dark border-secondary mt-4 p-3">
            <h5 class="mb-3">Add Song from YouTube (Search or Link)</h5>
            <YoutubeSearch action-label="Save & Play" @select="selectYoutubeResult" class="mb-3" />
            <div class="text-secondary small mb-2">Or paste a YouTube URL directly:</div>
            <div class="row g-2">
                <div class="col-12">
                    <input
                        v-model="youtubeURL"
                        type="text"
                        class="form-control"
                        placeholder="https://www.youtube.com/watch?v=... or https://youtu.be/..."
                        @keyup.enter="createFromYoutube"
                    />
                </div>
                <div class="col-md-6">
                    <input v-model="youtubeTitle" type="text" class="form-control" placeholder="Song Title (optional, auto-fetched)" />
                </div>
                <div class="col-md-6">
                    <input v-model="youtubeArtist" type="text" class="form-control" placeholder="Artist (optional, auto-fetched)" />
                </div>
                <div class="col-12">
                    <button @click="createFromYoutube" class="btn btn-outline-primary w-100" :disabled="isCreatingYoutube || !youtubeURL.trim()">
                        {{ isCreatingYoutube ? "Saving..." : "Save YouTube Song & Open Player" }}
                    </button>
                </div>
            </div>
        </div>

        <ul class="mt-3">
            <li>
                <a href="#" @click.prevent='createEmpty("bass")' class="me-3">Create Empty Bass Tab</a>
            </li>
            <li>
                <a href="#" @click.prevent='createEmpty("guitar")'>Create Empty Guitar Tab</a>
            </li>
        </ul>

        <div></div>

        <h4 class="mt-5">Free Resources</h4>

        <ul class="free-resources">
            <li><a href="https://www.ultimate-guitar.com/" target="_blank" rel="noopener">Ultimate Guitar</a><br />Some free tabs in *.gp format</li>
            <li><a href="https://www.911tabs.com/" target="_blank" rel="noopener">911Tabs</a><br />Search engine for tabs</li>
            <li>
                <a href="https://musescore.com/sheetmusic?instrument=72%2C73&recording_type=free-download" target="_blank" rel="noopener">MuseScore (Free Download filtered)</a><br />Some free tabs in
                MusicXML format
            </li>
            <li><a href="https://gprotab.net/" target="_blank" rel="noopener">GProTab</a><br />Free Guitar Pro tabs in *.gp format</li>
        </ul>
    </div>
</template>

<style lang="scss">
.img-details {
    opacity: 1 !important;
    visibility: visible !important;
}

.free-resources li {
    margin-bottom: 15px;
}
</style>
