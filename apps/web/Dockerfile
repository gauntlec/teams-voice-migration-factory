# ---- build ----
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
# --ignore-scripts: skip native builds (argon2 etc.) we don't need here.
# esbuild / rollup resolve their platform binaries via optional deps.
RUN npm install --ignore-scripts
COPY packages ./packages
COPY apps/web ./apps/web
RUN npm run build --workspace @tvmf/shared && npm run build --workspace @tvmf/web

# ---- serve ----
# The current stable nginx branch, slim variant (without the image-filter/XSLT modules we do not use, which pull in libx11 and libexpat), plus any Alpine fixes published since the image was built.
FROM nginx:stable-alpine-slim AS runtime
# Alpine's package index: BuildKit re-fetches a remote ADD and only reuses the layer when the file is unchanged, so this line makes the
# upgrade below run again whenever Alpine publishes a fix (a cached upgrade layer would otherwise keep old packages, as the api and worker
# images found with Debian).
ADD https://dl-cdn.alpinelinux.org/alpine/latest-stable/main/x86_64/APKINDEX.tar.gz /tmp/alpine-APKINDEX.tar.gz
# --ignore nginx: apk-tools 3.0.11 swaps the image's nginx.org build for Alpine's own nginx package of the same version, whose nginx.conf
# includes conf.d outside the http block, so nginx then rejects our config ("map" directive is not allowed here). Upgrade everything else.
RUN apk upgrade --no-cache --ignore nginx && rm -f /tmp/alpine-APKINDEX.tar.gz
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/web/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
# Which release this is (yyyy.mm.N, set by CI; "dev" when built by hand), served as /version.json so a deploy can be checked with curl.
ARG APP_VERSION=dev
ARG GIT_SHA=unknown
RUN printf '{"version":"%s","commit":"%s"}\n' "$APP_VERSION" "$GIT_SHA" > /usr/share/nginx/html/version.json
LABEL org.opencontainers.image.version="${APP_VERSION}" org.opencontainers.image.revision="${GIT_SHA}"
EXPOSE 80
