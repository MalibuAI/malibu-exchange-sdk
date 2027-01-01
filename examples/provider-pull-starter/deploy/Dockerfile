# Build from examples/provider-pull-starter: docker build -f deploy/Dockerfile -t malibu-pull-starter .
FROM node:24-slim
WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
RUN mkdir data && chown node:node data
USER node
ENTRYPOINT ["node", "bin/provider-pull-starter.mjs"]
