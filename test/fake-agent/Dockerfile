# A stand-in for the agent image in tests: `claude` is a script, no provider is called.
FROM node:24-alpine
COPY claude /usr/local/bin/claude
RUN chmod +x /usr/local/bin/claude && mkdir -p /home/agent && chmod 1777 /home/agent
ENV HOME=/home/agent
WORKDIR /work
