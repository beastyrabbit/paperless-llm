# Paperless-ngx with this plugin. run-tests.sh uses the same image.
ARG PAPERLESS_VERSION=3.6.3
FROM ghcr.io/paperless-ngx/paperless-ngx:${PAPERLESS_VERSION}
# Paperless' own OCR engine never runs, not even if this plugin could not be loaded.
ENV PAPERLESS_OCR_MODE=off
# paperless-llm decides when a new document is sent to Mistral. Without it, set this to false.
ENV PAPERLESS_MISTRAL_ON_REQUEST=true
COPY . /opt/paperless-ocr-mistral
RUN pip install --no-cache-dir --no-deps /opt/paperless-ocr-mistral \
    && cd /usr/src/paperless/src \
    && DJANGO_SETTINGS_MODULE=paperless.settings PAPERLESS_SECRET_KEY=build-only python3 -c \
       "import django; django.setup(); from paperless_ocr_mistral.parser import MistralDocumentParser"
