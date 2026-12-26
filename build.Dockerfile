# The site is built by build.py (standard library only) from site/; the export
# stage is the built site. Built by the IPFS deploy the same way as
# tier-website (docker build -f build.Dockerfile --target export --output <dir> .).
FROM python:3.13-alpine AS build
WORKDIR /src
COPY build.py ./
COPY site/ site/
RUN python3 build.py --out /out

FROM scratch AS export
COPY --from=build /out/ /
