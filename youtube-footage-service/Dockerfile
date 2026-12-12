# Footage service: node + ffmpeg + yt-dlp (+PO-token plugin, deno) + OpenCV face models + the v3 engine and its job server.
# Same tool versions as the footage lab (and the reel/podcast images) so results match what was tested.
FROM node:22-bookworm-slim
ARG YTDLP_VERSION=2026.11.23
ARG POT_PLUGIN_VERSION=2.0.2
ARG DENO_VERSION=v2.9.7
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONUNBUFFERED=1 NODE_ENV=production XDG_CACHE_HOME=/lab/work/.cache
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates curl unzip tini fonts-dejavu-core \
 && pip install --no-cache-dir --break-system-packages "yt-dlp[default]==${YTDLP_VERSION}" "bgutil-ytdlp-pot-provider==${POT_PLUGIN_VERSION}" opencv-python-headless numpy \
 && printf '%s\n' '--extractor-args "youtubepot-bgutilhttp:base_url=http://footage-pot:4416"' > /etc/yt-dlp-pot.conf \
 && curl -fsSL -o /tmp/deno.zip "https://github.com/denoland/deno/releases/download/${DENO_VERSION}/deno-x86_64-unknown-linux-gnu.zip" \
 && unzip -q /tmp/deno.zip -d /usr/local/bin && rm /tmp/deno.zip && chmod +x /usr/local/bin/deno \
 && mkdir -p /models \
 && curl -fsSL -o /models/yunet.onnx "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx" \
 && curl -fsSL -o /models/sface.onnx "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx" \
 && yt-dlp --version && ffmpeg -version | head -1 && rm -rf /var/lib/apt/lists/*
WORKDIR /lab
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY face ./face
COPY test ./test
EXPOSE 5005
ENTRYPOINT ["tini","--"]
CMD ["node","src/server.mjs"]
