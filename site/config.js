// Explorer configuration. When you change the witness list, also update
// connect-src in the Content-Security-Policy of site/page.html: the browser
// refuses requests to origins that are not listed there.
window.EXPLORER_CONFIG = Object.freeze({
  // The network whose witnesses are listed below. A witness that reports a
  // different network is ignored.
  network: "mainnet",

  // Witness status endpoints (GET <url>/status, CORS enabled).
  witnesses: [
    "https://witness-01.tier.org",
    "https://witness-02.tier.org",
    "https://witness-03.tier.org",
  ],

  // The validator registry: <repo>/<path>/<network>/<node_id>.toml on <branch>.
  registry: {
    repo: "tier-org/tier-core",
    branch: "main",
    path: "validators",
  },

  // Links in the header.
  guideUrl: "https://github.com/tier-org/tier-core/blob/main/docs/validator.md",
  sourceUrl: "https://github.com/tier-org/explorer",

  refreshSeconds: 30, // witness poll interval
  timeoutSeconds: 5, // per witness request
  registryRefreshMinutes: 10,
});
