# Build context is this directory (unlike the TypeScript services, nothing
# from the pnpm workspace is needed):
#   docker build -t openreel/classifier services/classifier
#
# Three stages: export downloads the model and converts it to ONNX with
# PyTorch, build installs the runtime dependencies, and runtime holds only
# Python, ffmpeg, the ONNX file, and the virtualenv. Torch never reaches the
# runtime image, and no weights are committed to the repository.
ARG PYTHON_IMAGE=python:3.12.11-slim-bookworm

FROM ghcr.io/astral-sh/uv:0.13.15 AS uv


FROM ${PYTHON_IMAGE} AS export
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=0 UV_PYTHON_DOWNLOADS=never
WORKDIR /app
# pdqhash publishes x86_64 wheels only; elsewhere it compiles.
RUN if [ "$(uname -m)" != "x86_64" ]; then \
      apt-get update && apt-get install -y --no-install-recommends g++ && rm -rf /var/lib/apt/lists/*; \
    fi
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --group export --no-install-project
COPY scripts/export_model.py scripts/
RUN uv run --no-sync python scripts/export_model.py /models


FROM ${PYTHON_IMAGE} AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PYTHON_DOWNLOADS=never
WORKDIR /app
RUN if [ "$(uname -m)" != "x86_64" ]; then \
      apt-get update && apt-get install -y --no-install-recommends g++ && rm -rf /var/lib/apt/lists/*; \
    fi
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src src
RUN uv sync --frozen --no-dev --no-editable


FROM ${PYTHON_IMAGE} AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 1000 --create-home classifier
COPY --from=export /models /models
# Audio screening (CLASSIFIER_AUDIO=on, off by default) downloads its model
# and word list here on first start; nothing for it is baked in.
RUN mkdir -p /models/audio && chown classifier /models/audio
COPY --from=build /app/.venv /app/.venv
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 CLASSIFIER_MODEL_DIR=/models
USER classifier
EXPOSE 3007
HEALTHCHECK --interval=10s --timeout=5s --retries=5 --start-period=20s \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ.get('PORT', '3007'), timeout=4)"]
CMD ["python", "-m", "classifier"]
