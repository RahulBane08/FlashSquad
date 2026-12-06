# FlashSquad cloud workers: the Aave and Morpho workers, demo cycle, Steward and worker feed under one supervisor.
# State (outbox, telemetry, captures) lives on a persistent disk mounted at /data (HOME=/data).
FROM node:22.19-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY script ./script
COPY demo ./demo
COPY deploy ./deploy
# Only the two compiled artifacts the cloud scripts read (out/ is not in git).
RUN mkdir -p out/PoolSwapTest.sol out/ModularLiquidationExecutor.sol \
 && cp deploy/artifacts/PoolSwapTest.json out/PoolSwapTest.sol/ \
 && cp deploy/artifacts/ModularLiquidationExecutor.json out/ModularLiquidationExecutor.sol/
CMD ["node", "script/cloud-supervisor.mjs"]
