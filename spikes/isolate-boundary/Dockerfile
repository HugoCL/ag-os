# Throwaway. node is here only for the stdio relay of variant A and for the stand-in process.
FROM node:26-slim
# workerd refuses to start an open network service without system CA certificates. The control needs one.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY workerd relay.mjs standin.mjs probes.js /boundary/
