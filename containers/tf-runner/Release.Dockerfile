# cf publishes named images to the installation's Cloudflare registry.
# Use the signed linux/amd64 image without rebuilding its dependencies.
ARG RUNNER_IMAGE
FROM ${RUNNER_IMAGE}
