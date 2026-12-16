# CareConsole companion site, ready to host.
#
#   docker build -t careconsole-companion .
#   docker run -p 8080:8080 \
#     -e CARECONSOLE_BASE_URL=https://www.cc.1vision.va.gov \
#     -e PUBLIC_URL=https://<your-host> -e ACCESS_CODE=<code for testers> \
#     careconsole-companion
#
# The Playwright image already has the browser that drives CareConsole; its version must match the
# playwright version in package-lock.json.
FROM mcr.microsoft.com/playwright:v1.66.0-noble

WORKDIR /app
COPY careconsole-runner/package.json careconsole-runner/package-lock.json careconsole-runner/
RUN cd careconsole-runner && npm ci --omit=dev
COPY careconsole-companion/package.json careconsole-companion/package-lock.json careconsole-companion/
RUN cd careconsole-companion && npm ci --omit=dev

COPY careconsole-runner/src careconsole-runner/src
# The mock CareConsole, so the image can also run a safe demo: docker run ... careconsole-companion node src/server.js --mock
COPY careconsole-runner/test/mock-server.js careconsole-runner/test/mock-server.js
COPY careconsole-companion/src careconsole-companion/src
COPY careconsole-companion/public careconsole-companion/public

ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
EXPOSE 8080
USER pwuser
WORKDIR /app/careconsole-companion
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.js"]
