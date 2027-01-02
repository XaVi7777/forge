# The sandbox image (design 12.1): Claude Code for agents, plus the toolchain the
# gate commands need. Runs as the host user, so the home folder is world-writable.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git procps ripgrep \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.353 pnpm@10.34.10 playwright@1.66.1 && npm cache clean --force
# A browser, so that agents can look at mockups and at the product. Its own sandbox cannot start in
# a container without privileges; the container is the sandbox.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers NODE_PATH=/usr/local/lib/node_modules
RUN playwright install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 screenshot.cjs /usr/local/bin/screenshot
COPY --chmod=755 compare.cjs /usr/local/bin/compare
# pkill is a link to pgrep, which stays: without the removal the copy would go through the link.
RUN rm /usr/bin/pkill
COPY --chmod=755 pkill /usr/bin/pkill
COPY --chmod=755 pkill /usr/bin/killall
# Before pnpm itself in PATH.
COPY --chmod=755 pnpm /usr/local/sbin/pnpm
# Outside the worktree, or pnpm keeps its store there and it gets into the ticket's commit.
ENV npm_config_store_dir=/home/agent/.pnpm-store
RUN mkdir -p /home/agent && chmod 1777 /home/agent
ENV HOME=/home/agent
WORKDIR /work
