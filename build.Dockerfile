# Static site, no build step: the export stage is the content of site/.
# Built by the IPFS deploy the same way as tier-website
# (docker build -f build.Dockerfile --target export --output <dir> .).
FROM scratch AS export
COPY site/ /
