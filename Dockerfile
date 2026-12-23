FROM node:22-alpine AS web-assets
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --system --uid 10001 tallyline \
    && mkdir -p /app/data \
    && chown tallyline:tallyline /app/data
COPY --chown=tallyline:tallyline server.py index.html styles.css app.js silent-check-sso.html silent-check-sso.js ./
COPY --from=web-assets --chown=tallyline:tallyline /build/node_modules/keycloak-js/lib/keycloak.js /app/node_modules/keycloak-js/lib/keycloak.js
COPY --from=web-assets --chown=tallyline:tallyline /build/node_modules/keycloak-js/lib/deprecations.js /app/node_modules/keycloak-js/lib/deprecations.js
USER tallyline
EXPOSE 8000
CMD ["python", "server.py", "--host", "0.0.0.0"]
