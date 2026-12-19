# The sandbox image (design 12.1): Claude Code for agents, plus the toolchain the
# gate commands need. Runs as the host user, so the home folder is world-writable.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.353 && npm cache clean --force
RUN mkdir -p /home/agent && chmod 1777 /home/agent
ENV HOME=/home/agent
WORKDIR /work
