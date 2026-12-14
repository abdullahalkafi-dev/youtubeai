# Auto Video service: node + ffmpeg (libass) + Piper stand-in voice + fonts. Same base as the footage service.
FROM node:22-bookworm-slim
ARG PIPER_VOICE=en_US-ryan-high
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONUNBUFFERED=1 NODE_ENV=production VIDEO_ROOT=/vs
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates curl tini fonts-dejavu-core fonts-roboto \
 && pip install --no-cache-dir --break-system-packages piper-tts==1.9.1 \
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
# P0: no HTTP server yet; the container idles and jobs run with `docker exec ... node src/run.mjs`.
CMD ["sh","-c","echo 'video service idle (P0: run jobs with node src/run.mjs)'; exec sleep infinity"]
