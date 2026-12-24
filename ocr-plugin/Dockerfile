# Paperless-ngx with this plugin. run-tests.sh uses the same image.
ARG PAPERLESS_VERSION=3.6.3
FROM ghcr.io/paperless-ngx/paperless-ngx:${PAPERLESS_VERSION}
COPY . /opt/paperless-ocr-mistral
RUN pip install --no-cache-dir --no-deps /opt/paperless-ocr-mistral \
    && cd /usr/src/paperless/src \
    && DJANGO_SETTINGS_MODULE=paperless.settings PAPERLESS_SECRET_KEY=build-only python3 -c \
       "import django; django.setup(); from paperless_ocr_mistral.parser import MistralDocumentParser"
