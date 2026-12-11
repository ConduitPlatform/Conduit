FROM node:24

ARG BUILDING_SERVICE
ARG BUILD_BUNDLE=0

COPY . /app

WORKDIR /app

ARG PROTOC_VERSION=29.3
ARG PROTOC_SHA256_X86_64=3e866620c5be27664f3d2fa2d656b5f3e09b5152b42f1bedbf427b333e90021a
ARG PROTOC_SHA256_AARCH_64=6427349140e01f06e049e707a58709a4f221ae73ab9a0425bc4a00c8d0e1ab32
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) PROTOC_ARCH=x86_64; PROTOC_SHA256="${PROTOC_SHA256_X86_64}" ;; \
      arm64) PROTOC_ARCH=aarch_64; PROTOC_SHA256="${PROTOC_SHA256_AARCH_64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2 && exit 1 ;; \
    esac && \
    curl -fsSL -o /tmp/protoc.zip \
      "https://github.com/protocolbuffers/protobuf/releases/download/v${PROTOC_VERSION}/protoc-${PROTOC_VERSION}-linux-${PROTOC_ARCH}.zip" && \
    echo "${PROTOC_SHA256}  /tmp/protoc.zip" | sha256sum -c - && \
    unzip -o /tmp/protoc.zip -d /usr/local && \
    chmod +x /usr/local/bin/protoc && \
    rm -f /tmp/protoc.zip

RUN npm install -g node-gyp ts-proto pnpm@11.5.0

RUN pnpm install --frozen-lockfile --ignore-scripts && \
    pnpm rebuild @apollo/protobufjs @firebase/util bcrypt esbuild keccak msgpackr-extract protobufjs secp256k1 sqlite3 unrs-resolver vue-demi && \
    npx turbo run build --filter=@conduitplatform/grpc-sdk --filter=@conduitplatform/module-tools

# The build fails if package.bundle.json is out of date; it is never regenerated in the image.
# Compile first, then bundle. Router/authentication turbo branches must not skip
# build:bundle or COPY --from=conduit-base .../bundle fails in image CI.
# Standalone v1 (empty BUILDING_SERVICE) bundles core + database/router/authentication/
# authorization/communications/storage/chat only. Embeddings is a separate image.
RUN pnpm --filter @conduitplatform/service-bundle run build && \
    if [ -z "$BUILDING_SERVICE" ] ; then npx turbo run build ; \
    elif [ "$BUILDING_SERVICE" = "conduit" ] ; then npx turbo run build --filter=@conduitplatform/core --filter=@conduitplatform/hermes \
    --filter=@conduitplatform/node-2fa; \
    elif [ "$BUILDING_SERVICE" = "modules/router" ] ; then npx turbo run build --filter=@conduitplatform/router \
    --filter=@conduitplatform/hermes; \
    elif [ "$BUILDING_SERVICE" = "modules/authentication" ] ; then npx turbo run build --filter=@conduitplatform/authentication \
    --filter=@conduitplatform/node-2fa; \
    elif echo "$BUILDING_SERVICE" | grep -q '^modules/' ; then cd /app/$BUILDING_SERVICE && pnpm build && cd /app ; \
    elif echo "$BUILDING_SERVICE" | grep -q '^packages/' ; then npx turbo run build --filter=@conduitplatform/core --filter=@conduitplatform/hermes --filter=@conduitplatform/node-2fa ; \
    else cd /app/$BUILDING_SERVICE && pnpm build && cd /app ; fi && \
    if [ "$BUILD_BUNDLE" = "1" ] ; then \
      bundle_service() { \
        ( cd "/app/$1" && \
          cp package.bundle.json /tmp/package.bundle.committed.json && \
          node /app/libraries/service-bundle/dist/cli.js generate-manifest && \
          if ! cmp -s package.bundle.json /tmp/package.bundle.committed.json ; then \
            echo "package.bundle.json is out of date for $1; run build:bundle and commit the result" >&2 ; \
            cp /tmp/package.bundle.committed.json package.bundle.json ; exit 1 ; \
          fi && \
          rm -rf bundle && pnpm exec tsup && \
          node /app/libraries/service-bundle/dist/cli.js copy-assets ) ; \
      } && \
      if [ -z "$BUILDING_SERVICE" ] ; then \
        for dir in packages/core modules/database modules/router modules/authentication modules/authorization modules/communications modules/storage modules/chat ; do \
          if [ -d "/app/$dir" ] && grep -q '"build:bundle"' "/app/$dir/package.json" 2>/dev/null ; then \
            bundle_service "$dir" || exit 1 ; \
          fi ; \
        done ; \
      elif [ "$BUILDING_SERVICE" = "conduit" ] ; then \
        bundle_service packages/core ; \
      elif [ -f "/app/$BUILDING_SERVICE/package.json" ] && grep -q '"build:bundle"' "/app/$BUILDING_SERVICE/package.json" ; then \
        bundle_service "$BUILDING_SERVICE" ; \
      fi ; \
    fi

RUN pnpm store prune && pnpm -r exec rm -rf node_modules && rm -rf node_modules
