FROM python:3.13.12-slim-bookworm@sha256:a58daefb915e1e03ad48f3ca4df8832065412c5c35cacb9d39f4229184de12b6 AS bindgen
ARG TARGETARCH
RUN --mount=type=secret,id=build_ca \
    set -eu; \
    if [ -f /run/secrets/build_ca ]; then export SSL_CERT_FILE=/run/secrets/build_ca; fi; \
    case "$TARGETARCH" in \
      amd64) arch=x86_64; sha=ce21be002bdbc22ede2a5cf250cb801d2106956fc3c529c75d9452729db3490c ;; \
      arm64) arch=aarch64; sha=39103878ad3c0016f2d04b7b4a6206c974240286852abac5736d017a43703958 ;; \
      *) exit 1 ;; \
    esac; \
    python -c 'import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], "/tmp/bindgen.tar.gz")' \
      "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/0.2.114/wasm-bindgen-0.2.114-$arch-unknown-linux-musl.tar.gz?download=1"; \
    echo "$sha  /tmp/bindgen.tar.gz" | sha256sum -c -; \
    mkdir /out; \
    tar -xf /tmp/bindgen.tar.gz -C /out --strip-components=1 --wildcards '*/wasm-bindgen'; \
    rm /tmp/bindgen.tar.gz


FROM rust:1.94.0-slim-bookworm@sha256:a86cada82e36ebd7a9bffed7548792c55a952fdb20718eea9278a936bcb76e62 AS build
RUN --mount=type=bind,target=/src \
    --mount=type=bind,from=bindgen,source=/out,target=/tmp/tools \
    --mount=type=secret,id=build_ca \
    --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/tmp/target \
    set -eu; \
    cd /src; \
    export CARGO_TARGET_DIR=/tmp/target; \
    if [ -f /run/secrets/build_ca ]; then \
      export SSL_CERT_FILE=/run/secrets/build_ca CARGO_HTTP_SSL_CAINFO=/run/secrets/build_ca; \
    fi; \
    rustup target add wasm32-unknown-unknown; \
    cargo test --locked --release -p kuriergepaeck-poc; \
    cargo build --locked --release -p kuriergepaeck-native --features e2e; \
    cargo build --locked --release -p kuriergepaeck-web --target wasm32-unknown-unknown; \
    mkdir -p /out/web/pkg; \
    cp "$CARGO_TARGET_DIR"/release/kuriergepaeck-native /out/; \
    cp web/index.html web/app.js web/worker.js /out/web/; \
    /tmp/tools/wasm-bindgen --target web --out-dir /out/web/pkg "$CARGO_TARGET_DIR"/wasm32-unknown-unknown/release/kuriergepaeck_web.wasm; \
    cp /usr/local/cargo/registry/src/*/magic-wormhole-0.8.1/LICENSE /out/web/EUPL-1.2.txt; \
    cp LICENSE /out/web/MIT.txt

FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS test-deps
COPY --from=build /out/ /opt/
RUN --mount=type=bind,source=tests/e2e,target=/src \
    --mount=type=secret,id=build_ca \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi && \
    mkdir -p /opt/tests /opt/report && \
    cp /src/package*.json /src/*.mjs /opt/tests/ && \
    cp /usr/local/bin/node /opt/node && \
    cd /opt/tests && npm ci --ignore-scripts --no-audit --no-fund

FROM chromedp/headless-shell:145.0.7632.117@sha256:43d8b0d7980c76aa9d9f8a8556d2d994073fdb9c755744cc27667e351e2fe9d5 AS e2e
ENV CHROMIUM_PATH=/headless-shell/headless-shell HOME=/tmp
COPY --chown=65534:65534 --from=test-deps /opt/ /opt/
USER 65534:65534
ENTRYPOINT ["/opt/node", "/opt/tests/run.mjs"]
