# The ticket service's image (a FIXTURE of the Surety sandbox journey, built
# by the operator's step build.mjs, never by Surety). The build context is
# the candidate's tree; the base image pinned by digest; `pg` installed here,
# at the image build. The candidate's artifact digest and the version are
# build arguments, served by /__surety/identity and carried as the labels
# io.surety.artifact_digest and io.surety.version the engine reads.
FROM docker.io/library/node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund --no-save pg@8.13.1 && npm cache clean --force
COPY src/ ./src/
ARG SURETY_ARTIFACT_DIGEST
ARG SURETY_VERSION
ENV SURETY_ARTIFACT_DIGEST=$SURETY_ARTIFACT_DIGEST SURETY_VERSION=$SURETY_VERSION NODE_ENV=production
LABEL io.surety.artifact_digest=$SURETY_ARTIFACT_DIGEST io.surety.version=$SURETY_VERSION
USER 65534:65534
EXPOSE 8080
CMD ["node", "src/server.mjs"]
