ARG DENO_VERSION=2.9.5

# Build dist
# Extremely slow on multi-arch builds
FROM denoland/deno:debian-${DENO_VERSION} AS builder
WORKDIR /app

RUN mkdir -p /app/data && chown -R deno:deno /app/data
RUN mkdir -p /app/dist && chown -R deno:deno /app/dist

USER deno
COPY --chown=deno:deno ./deno.jsonc /app/deno.jsonc
COPY --chown=deno:deno ./frontend/package.json /app/frontend/package.json
COPY --chown=deno:deno ./frontend/deno.jsonc /app/frontend/deno.jsonc
WORKDIR /app/frontend
RUN deno install
COPY --chown=deno:deno ./frontend /app/frontend
COPY --chown=deno:deno ./backend/common.ts /app/backend/common.ts
RUN deno task build

# Main image
FROM denoland/deno:debian-${DENO_VERSION} AS release
WORKDIR /app

EXPOSE 47777

RUN mkdir -p /app/data && chown -R deno:deno /app/data

RUN apt update && \
    apt --yes --no-install-recommends install gosu ffmpeg python3 python3-venv libsndfile1 && \
    rm -rf /var/lib/apt/lists/* && \
    python3 -m venv /opt/ai-venv && \
    /opt/ai-venv/bin/pip install --no-cache-dir yt-dlp librosa numpy scipy soundfile onnxruntime pretty_midi mir_eval resampy scikit-learn && \
    /opt/ai-venv/bin/pip install --no-cache-dir --no-deps basic-pitch

ENV PATH="/opt/ai-venv/bin:${PATH}"
ENV NUMBA_CACHE_DIR="/tmp/numba_cache"

USER deno

COPY --chown=deno:deno ./extra /app/extra
COPY --chown=deno:deno ./backend /app/backend
COPY --chown=deno:deno ./deno.jsonc /app/deno.jsonc

COPY --chown=deno:deno --from=builder /app/dist /app/dist

# Install and cache dependencies
RUN deno install && \
    deno cache ./backend/main.ts

# Switch back to root, I found that it will cause permission issues if the user does not set permissions correctly
# Use PUID / PGID to switch back to `deno` user instead
USER root

RUN sed -i 's/\r$//' /app/extra/docker-entrypoint.sh && chmod +x /app/extra/docker-entrypoint.sh

ENTRYPOINT ["/app/extra/docker-entrypoint.sh"]
CMD ["deno", "task", "start"]
