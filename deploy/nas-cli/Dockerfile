FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS cli
RUN npm install --global @openai/codex@0.177.4 && npm cache clean --force && codex --version
RUN npm install --global @tencent-ai/codebuddy-code@2.191.1 && npm cache clean --force && codebuddy --version
ARG TARGETARCH
RUN case "$TARGETARCH" in amd64) archive=linux-x64/cli_linux_x64.tar.gz; hash=de52a594377781005cf96e28736e15f9e198abec6c473a366ada3c96072798d37a6327c8af4e6297e9bada5f3a1419c686588d85d09ac59a38335525d99dc868 ;; arm64) archive=linux-arm/cli_linux_arm64.tar.gz; hash=9d8cd240217558b6bfd78d1128f61972266e2da8461f1c0a099e211042847863c50bc9873232f3927b123901585faa8513375b614cd4318817452b41562f0e83 ;; *) exit 1 ;; esac && node -e "fetch(process.argv[1]).then(r=>require('stream/promises').pipeline(r.body,require('fs').createWriteStream('/tmp/agy.tgz')))" https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/$archive && echo "$hash  /tmp/agy.tgz" | sha512sum -c - && tar -xzf /tmp/agy.tgz -C /usr/local/bin antigravity && ln -s /usr/local/bin/antigravity /usr/local/bin/agy && rm /tmp/agy.tgz && agy --version
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get -o Acquire::Retries=2 update && apt-get install -y --no-install-recommends git python3-yaml ripgrep && rm -rf /var/lib/apt/lists/*
COPY --from=cli /usr/local/ /usr/local/
ARG RUNTIME_UID=1026
RUN getent passwd "$RUNTIME_UID" >/dev/null || useradd --uid "$RUNTIME_UID" --no-create-home --no-log-init --no-user-group --home-dir /home/cli --shell /bin/sh cli
RUN mkdir -p /etc/ssl/certs && node -e "require('fs').writeFileSync('/etc/ssl/certs/ca-certificates.crt',require('tls').rootCertificates.join('\n'))"
COPY session.mjs /opt/nas-cli/session.mjs
LABEL org.nas.cli="1"
WORKDIR /work
USER ${RUNTIME_UID}
ENV HOME=/tmp
CMD ["codebuddy","--version"]
