FROM node:26-alpine
COPY shim.mjs transport.mjs /guest/
COPY node_modules /guest/node_modules
WORKDIR /guest
ENTRYPOINT ["node", "/guest/shim.mjs"]
