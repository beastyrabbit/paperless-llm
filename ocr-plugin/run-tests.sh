#!/bin/sh
# Runs the tests inside the Paperless-ngx image, without network access.
set -eu
image=paperless-ocr-mistral:test
docker build --quiet --build-arg PAPERLESS_VERSION="${PAPERLESS_VERSION:-3.6.3}" --tag "$image" . >/dev/null
exec docker run --rm --network none --user paperless --workdir /usr/src/paperless/src \
  --entrypoint python3 "$image" -m pytest /opt/paperless-ocr-mistral/tests \
  --config-file /opt/paperless-ocr-mistral/pyproject.toml -p no:cacheprovider "$@"
