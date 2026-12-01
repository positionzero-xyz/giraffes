# docker build -t giraffes-box:mvp box
# The renderer's browser bundles come from the dev dependencies; only those files reach the image, not their packages.
FROM node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c AS vendor
COPY package.json package-lock.json /opt/box/
RUN cd /opt/box && npm ci --ignore-scripts --omit=optional --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c

# bubblewrap and socat run Claude Code's Bash sandbox and wall off the browser; the Thai font draws Thai text in screenshots.
RUN apt-get update \
 && apt-get upgrade -y --with-new-pkgs \
 && apt-get install -y --no-install-recommends ca-certificates bubblewrap socat fonts-tlwg-loma-otf \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 1001 agent && useradd --uid 1001 --gid agent --no-create-home --home-dir /data/home --shell /usr/sbin/nologin agent

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
COPY package.json package-lock.json /opt/box/
RUN cd /opt/box && npm ci --omit=dev && npm cache clean --force \
 && ln -s /opt/box/node_modules/.bin/claude /usr/local/bin/claude \
 && apt-get update \
 && node node_modules/@playwright/mcp/cli.js install-browser --with-deps --only-shell chromium \
 && ln -s "$(echo /opt/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell)" /usr/local/bin/chrome-headless-shell \
 && chrome-headless-shell --version \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
 && claude --version \
 && rm -rf /tmp/* /var/tmp/* /root/.cache
COPY --from=vendor /opt/box/node_modules/mermaid/LICENSE /opt/box/node_modules/mermaid/dist/mermaid.min.js /opt/box/node_modules/mermaid/dist/
COPY --from=vendor /opt/box/node_modules/chart.js/LICENSE.md /opt/box/node_modules/chart.js/dist/chart.umd.min.js /opt/box/node_modules/chart.js/dist/
COPY entrypoint.sh lockdown.sh /opt/box/
COPY src/ /opt/box/src/
RUN printf '#!/bin/sh\nexec node /opt/box/src/render.ts "$@"\n' > /usr/local/bin/render && chmod 755 /usr/local/bin/render

ENV HOME=/data/home \
    CLAUDE_CONFIG_DIR=/data/claude \
    BOX_STATE_DIR=/data/box-state \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    BOX_PORT=8789

EXPOSE 8789
CMD ["sh", "/opt/box/entrypoint.sh"]
