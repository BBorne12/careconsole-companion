# CareConsole companion site, ready to host.
#
#   docker build -t careconsole-companion .
#   docker run -p 8080:8080 \
#     -e CARECONSOLE_BASE_URL=https://www.cc.1vision.va.gov \
#     -e PUBLIC_URL=https://<your-host> \
#     careconsole-companion
#
# The companion talks to CareConsole with plain web requests (no browser), and needs no npm packages at
# run time: just Node and the source files. Playwright is only used by the tests.
FROM node:22-alpine

WORKDIR /app
COPY careconsole-runner/package.json careconsole-runner/
COPY careconsole-runner/src careconsole-runner/src
# The mock CareConsole, so the image can also run a safe demo: docker run ... careconsole-companion node src/server.js --mock
COPY careconsole-runner/test/mock-server.js careconsole-runner/test/mock-server.js
COPY careconsole-companion/package.json careconsole-companion/
COPY careconsole-companion/src careconsole-companion/src
COPY careconsole-companion/public careconsole-companion/public
# Same link npm makes for the "file:../careconsole-runner" dependency.
RUN mkdir -p careconsole-companion/node_modules && ln -s ../../careconsole-runner careconsole-companion/node_modules/careconsole-runner

ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
EXPOSE 8080
USER node
WORKDIR /app/careconsole-companion
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.js"]
