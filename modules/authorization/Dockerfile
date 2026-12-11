FROM conduit-builder

WORKDIR /app/modules/authorization

COPY --chown=node:node --from=conduit-base /app/modules/authorization/bundle /app/modules/authorization/bundle
COPY --chown=node:node --from=conduit-base /app/modules/authorization/package.bundle.json /app/modules/authorization/package.json
COPY --chown=node:node --from=conduit-base /app/modules/authorization/package.bundle-lock.json /app/modules/authorization/package-lock.json

RUN apk update && \
    apk add --no-cache --virtual .gyp python3 make g++ && \
    npm ci --omit=dev --ignore-scripts && \
    npm rebuild bcrypt && \
    npm cache clean --force && chown node:node . && chown -R node:node node_modules && \
    apk del .gyp

ENV NODE_ENV=production
ENV CONDUIT_SERVER=conduit_server
ENV SERVICE_URL=0.0.0.0:5000
ENV GRPC_PORT=5000

EXPOSE 5000

USER node

CMD ["node", "bundle/index.js"]
