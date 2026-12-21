# Railway deployment image for the Room30 portal (API + built members portal + worker).
#
# One image, two services. Set SERVICE_ROLE per Railway service:
#   SERVICE_ROLE=api     (default) HTTP API + serves the portal at /members/
#   SERVICE_ROLE=worker  media/automation worker
FROM node:24-bookworm-slim

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV CI=true

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates git python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@10

WORKDIR /app
COPY . .

# The root preinstall script requires pnpm; --frozen-lockfile keeps versions pinned.
RUN pnpm install --frozen-lockfile

# Vite bakes the Clerk publishable key into the portal at build time, so Railway must pass it
# as a build arg (set VITE_CLERK_PUBLISHABLE_KEY as a service variable).
ARG VITE_CLERK_PUBLISHABLE_KEY
ARG VITE_CLERK_PROXY_URL
ENV VITE_CLERK_PUBLISHABLE_KEY=$VITE_CLERK_PUBLISHABLE_KEY
ENV VITE_CLERK_PROXY_URL=$VITE_CLERK_PROXY_URL

# Build the members portal (vite needs PORT + BASE_PATH only at build time) and the API bundle.
RUN PORT=3000 BASE_PATH=/members/ NODE_ENV=production pnpm --filter @workspace/room30-portal run build
RUN NODE_ENV=production pnpm --filter @workspace/api-server run build

ENV NODE_ENV=production
ENV PORTAL_DIST_DIR=/app/artifacts/room30-portal/dist/public

# Railway injects PORT. The API binds to it; the worker ignores it.
CMD ["sh", "-c", "node --enable-source-maps artifacts/api-server/dist/index.${SERVICE_ROLE:-api}.mjs"]
