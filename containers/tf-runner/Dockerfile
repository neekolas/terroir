FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg unzip git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /opt/runner /work && chown node:node /work \
    && curl --proto '=https' -fsSLo /tmp/hashicorp.asc https://www.hashicorp.com/.well-known/pgp-key.txt \
    && gpg --batch --import /tmp/hashicorp.asc \
    && gpg --batch --export C874011F0AB405110D02105534365D9472D7468F > /opt/runner/hashicorp.gpg \
    && test -s /opt/runner/hashicorp.gpg && rm /tmp/hashicorp.asc
WORKDIR /opt/runner
COPY packages/runner-port/src ./packages/runner-port/src
COPY containers/tf-runner/install.sh ./
COPY containers/tf-runner/src ./containers/tf-runner/src
# A private checkout can supply root-owned 0600 files. Keep code readable
# and immutable for the unprivileged daemon regardless of the build umask.
RUN chmod -R a=rX /opt/runner
USER node
ENV TERROIR_CONTAINER=1
EXPOSE 8080
ENTRYPOINT ["node", "containers/tf-runner/src/main.ts"]
