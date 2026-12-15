FROM docker:27.5.1-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c AS cli
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get -o Acquire::Retries=2 update && apt-get install -y --no-install-recommends git python3-yaml ripgrep && rm -rf /var/lib/apt/lists/*
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
RUN docker --version
WORKDIR /opt/obsb
COPY core/ core/
COPY server/ server/
RUN if [ -d server/releases ]; then chmod -R a+rX server/releases; fi
COPY tools/ tools/
COPY tests/ tests/
COPY docs/ docs/
COPY .opencode/ .opencode/
LABEL org.obsb.service="nas-preview"
ENV HOME=/tmp
ENV OBSB_AGENT_TOOLS=codebuddy
USER node
ENTRYPOINT ["node"]
CMD ["server/main.mjs","serve"]
