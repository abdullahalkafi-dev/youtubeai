# Auto Video service: node + ffmpeg (libass) + Piper stand-in voice + fonts + yt-dlp for footage of new names. Same base
# and same downloader versions as the footage service.
FROM node:22-bookworm-slim
ARG PIPER_VOICE=en_US-ryan-high
ARG YTDLP_VERSION=2026.11.23
ARG POT_PLUGIN_VERSION=2.0.2
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONUNBUFFERED=1 NODE_ENV=production VIDEO_ROOT=/vs
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates curl tini fonts-dejavu-core fonts-roboto \
 && pip install --no-cache-dir --break-system-packages piper-tts==1.9.1 "yt-dlp[default]==${YTDLP_VERSION}" "bgutil-ytdlp-pot-provider==${POT_PLUGIN_VERSION}" \
 && printf '%s\n' '--extractor-args "youtubepot-bgutilhttp:base_url=http://footage-pot:4416"' > /etc/yt-dlp-pot.conf \
 && yt-dlp --version \
 && mkdir -p /models/piper /usr/share/fonts/truetype/uma \
 && curl -fsSL -o /models/piper/${PIPER_VOICE}.onnx "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/high/${PIPER_VOICE}.onnx" \
 && curl -fsSL -o /models/piper/${PIPER_VOICE}.onnx.json "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/high/${PIPER_VOICE}.onnx.json" \
 && curl -fsSL -o /usr/share/fonts/truetype/uma/Anton-Regular.ttf "https://github.com/google/fonts/raw/main/ofl/anton/Anton-Regular.ttf" \
 && fc-cache -f >/dev/null 2>&1 || true \
 && ffmpeg -hide_banner -filters 2>/dev/null | grep -q " ass " \
 && python3 -c "import piper; print('piper ok')" \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY voice ./voice
COPY test ./test
ENTRYPOINT ["tini","--"]
EXPOSE 5006
CMD ["node","src/server.mjs"]
