FROM python:3.13.12-slim-bookworm@sha256:a58daefb915e1e03ad48f3ca4df8832065412c5c35cacb9d39f4229184de12b6
ENV PYTHONDONTWRITEBYTECODE=1
COPY relay/requirements.lock /tmp/requirements.lock
RUN --mount=type=secret,id=build_ca \
    if [ -f /run/secrets/build_ca ]; then export PIP_CERT=/run/secrets/build_ca; fi && \
    python -m pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/requirements.lock
USER 65534:65534
ENTRYPOINT ["twistd", "--nodaemon", "--pidfile="]
CMD ["wormhole-mailbox", "--port=tcp:4000:interface=0.0.0.0", "--channel-db=:memory:", "--blur-usage=60", "--websocket-protocol-option=maxMessagePayloadSize=16384", "--websocket-protocol-option=maxFramePayloadSize=16384"]
