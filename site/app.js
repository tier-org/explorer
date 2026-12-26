// Tier network explorer: polls the witnesses' status documents, merges them
// with the validator registry and renders the result; reads the witnesses'
// coin lists (/coins/spent, /coins/unspent) on demand for the coin pages.
//
// Everything that comes from the network or the registry is untrusted: it is
// only ever put into the page as text (textContent), never as HTML, and node
// ids are checked against a strict pattern before they are used in links.
//
// Witness document schemas (version 1): see apps/node/src/witness_json.hpp in
// tier-org/tier-core.
"use strict";

(() => {
  const CFG = window.EXPLORER_CONFIG;
  const HEX64 = /^[0-9a-f]{64}$/;
  const FAMILIES = ["ipv4", "ipv6"];
  // A witness whose last good answer is older than this many poll rounds no
  // longer counts.
  const STALE_ROUNDS = 3;
  const MAX_REGISTRY_FILES = 1000;
  const REGISTRY_CONCURRENCY = 8;

  // Status values, in the order the table lists them by default (problems
  // first).
  const STATUS = {
    down: { label: "down", rank: 0, title: "No witness reaches the node." },
    degraded: {
      label: "degraded",
      rank: 1,
      title: "Some witnesses reach the node, but not a majority of those that probed it.",
    },
    missing: {
      label: "not seen",
      rank: 2,
      title: "Registered, but no witness knows the node: it is not in the network's membership.",
    },
    pending: { label: "pending", rank: 3, title: "Known, but not probed yet." },
    up: { label: "up", rank: 4, title: "A majority of the witnesses that probed it reach the node." },
  };

  const state = {
    witnesses: CFG.witnesses.map((url) => ({
      url: url.replace(/\/+$/, ""),
      host: hostOf(url),
      doc: null,
      fetchedAt: 0,
      error: null,
    })),
    registry: { status: "loading", entries: new Map(), error: null, loadedAt: 0 },
    filter: "",
    sort: { key: "status", dir: 1 },
    view: null, // the rendered view, see render()
  };

  // ---------------------------------------------------------------- helpers

  function hostOf(url) {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  }

  // Build an element. `attrs` keys: class, title, href, text, on<event>, or any
  // attribute name. Children are nodes or strings (added as text).
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "text") el.textContent = value;
      else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? "" : String(value));
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  function shortId(id) {
    return id.slice(0, 8) + "\u2026" + id.slice(-4);
  }

  // ----------------------------------------------------------------- routing
  //
  // Every page has a URL path of its own (/node/<id>, /utxo/, ...), served by
  // an HTML page of its own (see build.py); the pages of one site share this
  // script and switch between each other with the History API. <html
  // data-root> holds the site's root relative to the page. Where the site is
  // not the root of its origin (an IPFS gateway path, /ipfs/<cid>/), the
  // gateway cannot serve the dynamic paths, so links there point to the root
  // page with "#/<path>". Old "#/<path>" links work everywhere.

  const ROOT = new URL(document.documentElement.dataset.root || "./", location.href).pathname;
  const HASH_MODE = ROOT !== "/";

  // The URL of a page, from its path relative to the root ("", "utxo/",
  // "node/<id>", ...).
  function href(path) {
    return HASH_MODE ? ROOT + "#/" + path : ROOT + path;
  }

  // The current page's path relative to the root.
  function currentPath() {
    if (location.hash.startsWith("#/")) return location.hash.slice(2);
    const p = location.pathname;
    return p.startsWith(ROOT) ? p.slice(ROOT.length) : p.replace(/^\/+/, "");
  }

  function navigate(path, replace) {
    if (HASH_MODE) {
      // A new hash on the root page fires hashchange; on another page it loads
      // the root page.
      if (replace) location.replace(href(path));
      else location.assign(href(path));
      return;
    }
    if (replace) history.replaceState(null, "", href(path));
    else history.pushState(null, "", href(path));
    route();
  }

  function nodeHref(id) {
    return href("node/" + id);
  }

  function percent(ratio) {
    if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "-";
    const p = ratio * 100;
    return (p >= 99.95 || p === 0 ? p.toFixed(0) : p.toFixed(1)) + "%";
  }

  function ms(value) {
    return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) + " ms" : "-";
  }

  function duration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "-";
    const s = Math.floor(seconds);
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m";
    if (s < 86400) return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
    return Math.floor(s / 86400) + "d " + Math.floor((s % 86400) / 3600) + "h";
  }

  function ago(unix) {
    if (!unix) return "never";
    return duration(Date.now() / 1000 - unix) + " ago";
  }

  function dateTime(unix) {
    if (!unix) return "-";
    return new Date(unix * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  }

  function majority(values) {
    const counts = new Map();
    for (const v of values) {
      if (v === undefined || v === null || v === "") continue;
      counts.set(v, (counts.get(v) || 0) + 1);
    }
    let best = null;
    let bestCount = 0;
    for (const [v, c] of counts) {
      if (c > bestCount) {
        best = v;
        bestCount = c;
      }
    }
    return best;
  }

  function familyOf(address) {
    return address.startsWith("[") ? "ipv6" : "ipv4";
  }

  async function fetchWithTimeout(url, seconds) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), seconds * 1000);
    try {
      return await fetch(url, {
        signal: ctrl.signal,
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  function errorText(e) {
    if (e && e.name === "AbortError") return "timeout";
    return (e && e.message) || String(e);
  }

  // --------------------------------------------------------------- witnesses

  function isString(v) {
    return typeof v === "string";
  }

  // Keep only what the page uses, with the expected types; drop nodes and
  // addresses that do not fit.
  function sanitizeWitnessDoc(doc) {
    if (!doc || doc.schema !== 1) throw new Error("unsupported status schema");
    if (doc.network !== CFG.network) throw new Error("reports network " + JSON.stringify(doc.network));
    const self = doc.witness || {};
    if (!isString(self.id) || !HEX64.test(self.id)) throw new Error("bad witness id");
    const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const nodes = [];
    for (const n of Array.isArray(doc.nodes) ? doc.nodes : []) {
      if (!n || !isString(n.id) || !HEX64.test(n.id)) continue;
      const addresses = [];
      for (const a of Array.isArray(n.addresses) ? n.addresses : []) {
        if (!a || !isString(a.address)) continue;
        addresses.push({
          address: a.address,
          family: a.family === "ipv6" || a.family === "ipv4" ? a.family : familyOf(a.address),
          probed: a.probed === true,
          reachable: a.reachable === true,
          ok: num(a.ok),
          total: num(a.total),
          uptime: num(a.uptime),
          last_probe_unix: num(a.last_probe_unix),
          last_ok_unix: num(a.last_ok_unix),
          handshake_ms: num(a.handshake_ms),
          rtt_ms: num(a.rtt_ms),
          error: isString(a.error) ? a.error : null,
        });
      }
      nodes.push({
        id: n.id,
        roles: Array.isArray(n.roles) ? n.roles.filter(isString) : [],
        version: isString(n.version) ? n.version : null,
        liveness: isString(n.liveness) ? n.liveness : null,
        in_membership: n.in_membership === true,
        first_seen_unix: num(n.first_seen_unix),
        probed: n.probed === true,
        reachable: n.reachable === true,
        ok: num(n.ok),
        total: num(n.total),
        uptime: num(n.uptime),
        last_ok_unix: num(n.last_ok_unix),
        addresses,
      });
    }
    return {
      network: doc.network,
      generated_unix: num(doc.generated_unix),
      witness: {
        id: self.id,
        version: isString(self.version) ? self.version : null,
        started_unix: num(self.started_unix),
      },
      probe: {
        interval_s: num(doc.probe && doc.probe.interval_s),
        timeout_s: num(doc.probe && doc.probe.timeout_s),
      },
      nodes,
    };
  }

  async function pollWitness(w) {
    try {
      const res = await fetchWithTimeout(w.url + "/status", CFG.timeoutSeconds);
      if (!res.ok) throw new Error("HTTP " + res.status);
      w.doc = sanitizeWitnessDoc(await res.json());
      w.fetchedAt = Date.now();
      w.error = null;
    } catch (e) {
      w.error = errorText(e);
    }
  }

  function isFresh(w) {
    return w.doc !== null && Date.now() - w.fetchedAt < STALE_ROUNDS * CFG.refreshSeconds * 1000;
  }

  // ---------------------------------------------------------------- registry

  // The registry files are a small subset of TOML: `key = "string"`,
  // `key = 123` and `key = ["string", ...]`, plus comments.
  function parseTomlString(s) {
    return s.replace(/\\(["\\nt])/g, (_, c) => ({ n: "\n", t: "\t" })[c] || c);
  }

  function parseRegistration(text) {
    const out = {};
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      const m = /^([a-z_]+)\s*=\s*(.+)$/.exec(line);
      if (!m) continue;
      const [, key, value] = m;
      let s;
      if ((s = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(value))) {
        out[key] = parseTomlString(s[1]);
      } else if ((s = /^(\d+)\s*(#.*)?$/.exec(value))) {
        out[key] = Number(s[1]);
      } else if (value.startsWith("[")) {
        out[key] = [...value.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => parseTomlString(x[1]));
      }
    }
    return out;
  }

  async function loadRegistry() {
    const { repo, branch, path } = CFG.registry;
    const dir = path + "/" + CFG.network;
    const reg = state.registry;
    try {
      const res = await fetchWithTimeout(
        "https://api.github.com/repos/" + repo + "/contents/" + dir + "?ref=" + encodeURIComponent(branch),
        15,
      );
      let names = [];
      if (res.status === 404) {
        names = []; // no registrations for this network yet
      } else if (res.status === 403 || res.status === 429) {
        throw new Error("GitHub rate limit reached, try again later");
      } else if (!res.ok) {
        throw new Error("GitHub answered HTTP " + res.status);
      } else {
        const list = await res.json();
        names = (Array.isArray(list) ? list : [])
          .map((e) => e && e.name)
          .filter((n) => isString(n) && /^[0-9a-f]{64}\.toml$/.test(n))
          .slice(0, MAX_REGISTRY_FILES);
      }
      const entries = new Map();
      const queue = names.slice();
      const worker = async () => {
        while (queue.length > 0) {
          const name = queue.shift();
          const id = name.slice(0, 64);
          try {
            const r = await fetchWithTimeout(
              "https://raw.githubusercontent.com/" + repo + "/" + branch + "/" + dir + "/" + name,
              15,
            );
            if (!r.ok) continue;
            const rec = parseRegistration(await r.text());
            if (rec.node_id !== id || rec.network !== CFG.network) continue;
            entries.set(id, {
              id,
              addresses: Array.isArray(rec.addresses) ? rec.addresses.filter(isString) : [],
              signed_at: typeof rec.signed_at === "number" ? rec.signed_at : null,
              operator: isString(rec.operator) ? rec.operator : "",
              contact: isString(rec.contact) ? rec.contact : "",
            });
          } catch {
            // One unreadable file does not hide the rest.
          }
        }
      };
      await Promise.all(Array.from({ length: REGISTRY_CONCURRENCY }, worker));
      reg.entries = entries;
      reg.status = "ok";
      reg.error = null;
      reg.loadedAt = Date.now();
    } catch (e) {
      reg.status = reg.loadedAt ? "stale" : "error";
      reg.error = errorText(e);
    }
  }

  // ------------------------------------------------------------------- model

  // Merge the fresh witness documents and the registry into one entry per
  // node id.
  function buildModel() {
    const live = state.witnesses.filter(isFresh);
    const byId = new Map();
    const entry = (id) => {
      let e = byId.get(id);
      if (!e) {
        e = { id, reports: [], self: null, reg: null };
        byId.set(id, e);
      }
      return e;
    };
    for (const w of live) {
      for (const n of w.doc.nodes) entry(n.id).reports.push({ w, n });
      entry(w.doc.witness.id).self = w;
    }
    for (const [id, reg] of state.registry.entries) entry(id).reg = reg;

    const nodes = [];
    for (const e of byId.values()) nodes.push(summarize(e));
    return { live, nodes };
  }

  function summarize(e) {
    const probed = e.reports.filter((r) => r.n.probed);
    const up = probed.filter((r) => r.n.reachable);
    let status;
    if (probed.length > 0) {
      if (up.length * 2 > probed.length) status = "up";
      else if (up.length > 0) status = "degraded";
      else status = "down";
    } else if (e.self) {
      status = "up"; // a witness that answered us, with no other witness to probe it
    } else if (e.reports.length > 0) {
      status = "pending";
    } else {
      status = "missing";
    }

    const uptimes = probed.map((r) => r.n.uptime).filter((u) => u !== null);
    const uptime = uptimes.length ? uptimes.reduce((a, b) => a + b, 0) / uptimes.length : null;

    // Per address family: how many of the witnesses that probed an address of
    // that family reach the node over it.
    const families = {};
    for (const fam of FAMILIES) {
      let of = 0;
      let ok = 0;
      for (const r of e.reports) {
        const addrs = r.n.addresses.filter((a) => a.family === fam && a.probed);
        if (addrs.length === 0) continue;
        of += 1;
        if (addrs.some((a) => a.reachable)) ok += 1;
      }
      const advertised =
        e.reports.some((r) => r.n.addresses.some((a) => a.family === fam)) ||
        (e.reg && e.reg.addresses.some((a) => familyOf(a) === fam));
      families[fam] = { ok, of, advertised };
    }

    const roles = [];
    for (const r of e.reports) for (const role of r.n.roles) if (!roles.includes(role)) roles.push(role);

    return {
      id: e.id,
      status,
      version: majority(e.reports.map((r) => r.n.version)) || (e.self && e.self.doc.witness.version) || null,
      roles,
      liveness: majority(e.reports.map((r) => r.n.liveness)),
      uptime,
      families,
      probedBy: probed.length,
      upBy: up.length,
      seenBy: e.reports.length,
      isWitness: e.self !== null || roles.includes("witness"),
      reports: e.reports,
      self: e.self,
      reg: e.reg,
    };
  }

  // ------------------------------------------------------------------ render

  function statusBadge(status) {
    const s = STATUS[status];
    return h("span", { class: "status status-" + status, title: s.title, text: s.label });
  }

  function familyCell(f) {
    if (!f.advertised) return h("span", { class: "muted", text: "-" });
    if (f.of === 0) return h("span", { class: "muted", title: "Not probed yet", text: "..." });
    const cls = f.ok === f.of ? "ok" : f.ok === 0 ? "bad" : "warn";
    return h("span", {
      class: "fam fam-" + cls,
      title: f.ok + " of " + f.of + " witnesses reach it over this family",
      text: f.ok + "/" + f.of,
    });
  }

  function copyButton(text) {
    const btn = h("button", {
      class: "copy",
      type: "button",
      title: "Copy",
      text: "copy",
      onclick: async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = "copied";
        } catch {
          btn.textContent = "failed";
        }
        setTimeout(() => (btn.textContent = "copy"), 1500);
      },
    });
    return btn;
  }

  function witnessName(w) {
    return w.host.split(".")[0];
  }

  function renderWitnesses(container) {
    const items = state.witnesses.map((w) => {
      const fresh = isFresh(w);
      const doc = w.doc;
      const lines = [];
      if (doc) {
        lines.push(
          h("div", { class: "muted" }, "v" + (doc.witness.version || "?") + ", up " +
            duration(Date.now() / 1000 - (doc.witness.started_unix || Date.now() / 1000))),
        );
      }
      lines.push(
        h("div", { class: "muted" },
          w.error ? "error: " + w.error : "updated " + duration((Date.now() - w.fetchedAt) / 1000) + " ago"),
      );
      const name = doc
        ? h("a", { href: nodeHref(doc.witness.id), text: witnessName(w) })
        : h("span", { text: witnessName(w) });
      return h("li", { class: "witness" },
        h("div", {}, h("span", { class: "dot " + (fresh && !w.error ? "dot-ok" : fresh ? "dot-warn" : "dot-bad") }), name),
        lines);
    });
    container.replaceChildren(h("ul", { class: "witness-list" }, items));
  }

  function renderSummary(container, model) {
    const backbone = model.nodes.filter((n) => n.status !== "missing");
    const reachable = backbone.filter((n) => n.status === "up").length;
    const registered = model.nodes.filter((n) => n.reg).length;
    const card = (value, label, title) =>
      h("div", { class: "card", title }, h("div", { class: "card-value", text: String(value) }),
        h("div", { class: "card-label", text: label }));
    const reg = state.registry;
    container.replaceChildren(
      card(backbone.length, "backbone nodes", "Nodes in the network's membership that the witnesses track"),
      card(reachable, "reachable", "Reached by a majority of the witnesses that probed them"),
      card(reg.status === "error" ? "-" : registered, "registered", "Nodes in the public validator registry"),
      card(model.live.length + "/" + state.witnesses.length, "witnesses online", "Witnesses that answered recently"),
    );
  }

  function compareNodes(a, b) {
    const { key, dir } = state.sort;
    const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
    let r = 0;
    switch (key) {
      case "status":
        r = cmp(STATUS[a.status].rank, STATUS[b.status].rank);
        break;
      case "operator":
        r = cmp((a.reg && a.reg.operator) || "\uffff", (b.reg && b.reg.operator) || "\uffff");
        break;
      case "version":
        r = cmp(a.version || "", b.version || "");
        break;
      case "uptime":
        r = cmp(a.uptime === null ? -1 : a.uptime, b.uptime === null ? -1 : b.uptime);
        break;
      default:
        r = 0;
    }
    return r * dir || cmp(a.id, b.id);
  }

  function matchesFilter(n) {
    const q = state.filter.trim().toLowerCase();
    if (!q) return true;
    if (n.id.includes(q)) return true;
    if (n.reg && n.reg.operator.toLowerCase().includes(q)) return true;
    return n.reports.some((r) => r.n.addresses.some((a) => a.address.toLowerCase().includes(q))) ||
      (n.reg !== null && n.reg.addresses.some((a) => a.toLowerCase().includes(q)));
  }

  function renderTable(container, model) {
    const columns = [
      { key: "id", label: "Node" },
      { key: "operator", label: "Operator" },
      { key: "status", label: "Status" },
      { key: "version", label: "Version" },
      { key: null, label: "IPv4", title: "Witnesses that reach the node over IPv4" },
      { key: null, label: "IPv6", title: "Witnesses that reach the node over IPv6" },
      { key: "uptime", label: "Uptime", title: "Average over the witnesses, since each last started" },
      { key: null, label: "Roles" },
    ];
    const head = h("tr", {}, columns.map((c) => {
      if (!c.key) return h("th", { title: c.title, text: c.label });
      const active = state.sort.key === c.key;
      return h("th", { title: c.title },
        h("button", {
          type: "button",
          class: "sort" + (active ? " sort-active" : ""),
          onclick: () => {
            state.sort = { key: c.key, dir: active ? -state.sort.dir : 1 };
            update();
          },
          text: c.label + (active ? (state.sort.dir > 0 ? " \u25b4" : " \u25be") : ""),
        }));
    }));

    const rows = model.nodes.filter(matchesFilter).sort(compareNodes).map((n) =>
      h("tr", { class: "row", onclick: (ev) => ev.defaultPrevented || navigate("node/" + n.id) },
        h("td", { class: "mono" },
          h("a", { href: nodeHref(n.id), title: n.id, text: shortId(n.id) }),
          n.isWitness ? h("span", { class: "tag", title: "Witness node", text: "witness" }) : null),
        h("td", {}, n.reg
          ? h("span", { text: n.reg.operator || "registered" , class: n.reg.operator ? "" : "muted" })
          : h("span", { class: "muted", title: "Not in the validator registry", text: "-" })),
        h("td", {}, statusBadge(n.status)),
        h("td", { class: "mono", text: n.version || "-" }),
        h("td", {}, familyCell(n.families.ipv4)),
        h("td", {}, familyCell(n.families.ipv6)),
        h("td", { class: "num", text: percent(n.uptime) }),
        h("td", { class: "roles", text: n.roles.filter((r) => r !== "client").join(", ") || "-" }),
      ));

    const body = rows.length
      ? rows
      : [h("tr", {}, h("td", { colspan: columns.length, class: "muted",
        text: model.live.length === 0 ? "No witness has answered yet." : "No node matches." }))];

    container.replaceChildren(
      h("div", { class: "table-wrap" }, h("table", { class: "nodes" }, h("thead", {}, head), h("tbody", {}, body))),
    );
  }

  function renderRegistryNote(container) {
    const reg = state.registry;
    let text = "";
    if (reg.status === "loading") text = "Loading the validator registry...";
    else if (reg.status === "error") text = "Validator registry unavailable: " + reg.error;
    else if (reg.status === "stale") text = "Validator registry not refreshed: " + reg.error;
    container.replaceChildren(text ? h("p", { class: "muted", text }) : "");
  }

  function renderList() {
    const app = document.getElementById("app");
    const summary = h("div", { class: "cards" });
    const witnesses = h("section", { class: "witnesses" });
    const registryNote = h("div");
    const table = h("div");
    const search = h("input", {
      type: "search",
      class: "search",
      placeholder: "Search by node id, operator or address",
      "aria-label": "Search nodes",
      value: state.filter,
      oninput: (ev) => {
        state.filter = ev.target.value;
        update();
      },
    });
    app.replaceChildren(
      summary,
      h("h2", { text: "Witnesses" }),
      witnesses,
      h("h2", { text: "Nodes" }),
      search,
      registryNote,
      table,
    );
    return {
      kind: "list",
      update: () => {
        const model = buildModel();
        renderSummary(summary, model);
        renderWitnesses(witnesses);
        renderRegistryNote(registryNote);
        renderTable(table, model);
      },
    };
  }

  function probeCell(a) {
    if (!a) return h("td", { class: "muted", text: "-" });
    if (!a.probed) return h("td", { class: "muted", title: "Not probed yet", text: "pending" });
    const counts = a.total ? a.ok + "/" + a.total : "";
    if (a.reachable) {
      return h("td", { class: "probe probe-ok" },
        h("div", { text: "reachable" }),
        h("div", { class: "muted", title: "handshake " + ms(a.handshake_ms) + ", RTT " + ms(a.rtt_ms) },
          "RTT " + ms(a.rtt_ms)),
        h("div", { class: "muted", title: "Successful probes / all probes" }, percent(a.uptime) + " (" + counts + ")"));
    }
    return h("td", { class: "probe probe-bad" },
      h("div", { text: a.error || "unreachable" }),
      h("div", { class: "muted" }, "last ok " + ago(a.last_ok_unix)),
      h("div", { class: "muted", title: "Successful probes / all probes" }, percent(a.uptime) + " (" + counts + ")"));
  }

  function renderNode(id) {
    const app = document.getElementById("app");
    const content = h("div");
    app.replaceChildren(h("p", {}, h("a", { href: href(""), text: "\u2190 All nodes" })), content);
    return {
      kind: "node",
      id,
      update: () => {
        const model = buildModel();
        const n = model.nodes.find((x) => x.id === id);
        if (!n) {
          content.replaceChildren(
            h("h1", { class: "mono id-full", text: id }),
            h("p", { text: model.live.length === 0
              ? "No witness has answered yet."
              : "No witness knows this node, and it is not in the validator registry. A node shows up here once it runs as a validator and the network's membership has it; a registration appears once its pull request is merged." }),
          );
          return;
        }

        const facts = h("table", { class: "facts" },
          h("tbody", {},
            fact("Status", statusBadge(n.status),
              n.probedBy ? " reached by " + n.upBy + " of " + n.probedBy + " witnesses" : ""),
            fact("Version", n.version || "-"),
            fact("Roles", n.roles.join(", ") || "-"),
            fact("Membership", n.liveness ? n.liveness + " (SWIM, majority of witnesses)" : "-"),
            fact("Uptime", percent(n.uptime), " average over the witnesses, since each last started"),
            fact("Registered", n.reg
              ? "yes, signed " + dateTime(n.reg.signed_at)
              : h("span", { class: "muted", text: "no" })),
            n.reg && n.reg.operator ? fact("Operator", n.reg.operator) : null,
            n.reg && n.reg.contact ? fact("Contact", n.reg.contact) : null,
          ));

        // Addresses: everything any witness reports, then registered ones no
        // witness reports.
        const addrs = [];
        for (const r of n.reports) for (const a of r.n.addresses) if (!addrs.includes(a.address)) addrs.push(a.address);
        const unadvertised = n.reg ? n.reg.addresses.filter((a) => !addrs.includes(a)) : [];
        addrs.sort((x, y) => (familyOf(x) === familyOf(y) ? (x < y ? -1 : 1) : familyOf(x) === "ipv4" ? -1 : 1));

        const reporters = n.reports.map((r) => r.w);
        let probes;
        if (reporters.length === 0) {
          probes = h("p", { class: "muted", text: n.self
            ? "No other witness is online to probe this witness."
            : "No witness reports this node." });
        } else {
          probes = h("div", { class: "table-wrap" }, h("table", { class: "probes" },
            h("thead", {}, h("tr", {}, h("th", { text: "Address" }),
              reporters.map((w) => h("th", {}, h("a", { href: nodeHref(w.doc.witness.id), text: witnessName(w) }))))),
            h("tbody", {},
              addrs.map((addr) => h("tr", {},
                h("td", { class: "mono" }, addr,
                  n.reg && !n.reg.addresses.includes(addr)
                    ? h("div", { class: "muted", text: "not in the registration" }) : null),
                n.reports.map((r) => probeCell(r.n.addresses.find((a) => a.address === addr))))),
              unadvertised.map((addr) => h("tr", {},
                h("td", { class: "mono" }, addr, h("div", { class: "muted", text: "registered, not advertised by the node" })),
                n.reports.map(() => h("td", { class: "muted", text: "-" })))),
            )));
        }

        content.replaceChildren(
          h("h1", { class: "mono id-full" }, id, copyButton(id)),
          facts,
          h("h2", { text: "Reachability by witness" }),
          probes,
        );
      },
    };
  }

  function fact(label, ...value) {
    return h("tr", {}, h("th", { text: label }), h("td", {}, value));
  }

  // ------------------------------------------------------------------- coins
  //
  // GET <witness>/coins/spent and /coins/unspent, read on demand (not polled).
  // Each witness answers from its own stores, in coin id order, a page at a
  // time (after=<last coin>, while "more"). The pages of all witnesses are
  // merged by coin; the merged list is shown only up to the smallest last coin
  // among the witnesses that still have more, since past it a witness may hold
  // coins not read yet. "Load more" reads the next page of those witnesses.
  //
  // A coin is spent if any witness lists it in /coins/spent. Each witness
  // already leaves out of /coins/unspent the coins its own validator has seen
  // spent; a coin listed as unspent is also looked up in /coins/spent of every
  // witness that did not list it, and hidden if one of them has it spent.

  const COIN_PAGE = 1000;
  const COIN_TIMEOUT = 20; // seconds, per page request
  const LOOKUP_CONCURRENCY = 4;
  const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  // A key or multisig address: 58 bech32m characters, optionally with the
  // visible "tier1" / "tierm1" prefix. The checksum is verified by the witness.
  const ADDRESS = new RegExp("^(?:tierm?1)?[" + BECH32 + "]{58}$");
  const OWNER_KINDS = ["key", "module", "other"];

  function normalizeAddress(s) {
    const t = String(s || "").trim();
    if (t !== t.toLowerCase() && t !== t.toUpperCase()) return null; // mixed case (BIP173)
    const a = t.toLowerCase();
    return ADDRESS.test(a) ? a : null;
  }

  function addressHref(address) {
    return href("address/" + address);
  }

  function shortAddress(a) {
    return a.length > 20 ? a.slice(0, 10) + "\u2026" + a.slice(-6) : a;
  }

  function groupDigits(s) {
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  // The coin id just below `coin`, for an exclusive `after` that starts at
  // `coin` itself; null for the zero id.
  function prevCoin(coin) {
    const n = BigInt("0x" + coin);
    return n === 0n ? null : (n - 1n).toString(16).padStart(64, "0");
  }

  async function fetchCoinDoc(w, path, params) {
    const qs = new URLSearchParams(params).toString();
    const res = await fetchWithTimeout(w.url + path + (qs ? "?" + qs : ""), COIN_TIMEOUT);
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      const detail = body && isString(body.error) ? body.error.slice(0, 200) : "";
      const err = new Error("HTTP " + res.status + (detail ? ": " + detail : ""));
      err.status = res.status;
      err.detail = detail;
      throw err;
    }
    if (!body || body.schema !== 1) throw new Error("unsupported schema");
    if (body.network !== CFG.network) throw new Error("reports network " + JSON.stringify(body.network));
    return body;
  }

  function sanitizeSpent(e) {
    if (!e || !isString(e.coin) || !HEX64.test(e.coin)) return null;
    return { coin: e.coin, tx: isString(e.tx) && HEX64.test(e.tx) ? e.tx : null };
  }

  function sanitizeUnspent(e) {
    if (!e || !isString(e.coin) || !HEX64.test(e.coin)) return null;
    // A u64 as a decimal string: parsed as BigInt, never as a Number.
    if (!isString(e.amount) || !/^\d{1,20}$/.test(e.amount)) return null;
    if (!Number.isSafeInteger(e.asset) || e.asset < 0) return null;
    if (!isString(e.owner) || !/^[0-9a-z]{1,64}$/.test(e.owner)) return null;
    const ownerKind = OWNER_KINDS.includes(e.owner_kind) ? e.owner_kind : "other";
    return {
      coin: e.coin,
      tx: isString(e.tx) && HEX64.test(e.tx) ? e.tx : null,
      genesis: Number.isSafeInteger(e.genesis) && e.genesis >= 0 ? e.genesis : null,
      owner: e.owner,
      ownerKind,
      // Only key and multisig owners are addresses /coins/unspent can filter by.
      ownerAddress: ownerKind !== "other" ? normalizeAddress(e.owner) : null,
      asset: e.asset,
      amount: BigInt(e.amount),
      locked: e.state === "locked",
    };
  }

  function createCoinList(kind, owner) {
    return {
      kind, // "spent" or "unspent"
      owner, // an address (unspent only) or null
      sources: state.witnesses.map((w) => ({
        w,
        started: false, // answered at least once (or failed)
        cursor: null, // the last coin read
        more: true,
        count: 0,
        error: null,
        status: 0,
      })),
      byCoin: new Map(), // coin -> {coin, reports: [{w, item}], spentAt: [w], unchecked: [w], checked}
      spentDown: new Set(), // witnesses whose /coins/spent failed with 404
      loading: false,
      loadedAt: 0,
      version: 0,
    };
  }

  // The last coin up to which the merged list is complete, or null when every
  // witness has been read to its end.
  function coinBound(list) {
    let bound = null;
    for (const s of list.sources) {
      if (s.error || !s.started || !s.more) continue;
      if (bound === null || s.cursor < bound) bound = s.cursor;
    }
    return bound;
  }

  function visibleCoins(list) {
    const bound = coinBound(list);
    const out = [];
    for (const e of list.byCoin.values()) if (bound === null || e.coin <= bound) out.push(e);
    return out.sort((a, b) => (a.coin < b.coin ? -1 : a.coin > b.coin ? 1 : 0));
  }

  async function readCoinPage(list, s) {
    const params = { limit: String(COIN_PAGE) };
    if (s.cursor) params.after = s.cursor;
    if (list.owner) params.owner = list.owner;
    try {
      const doc = await fetchCoinDoc(s.w, "/coins/" + list.kind, params);
      const raw = Array.isArray(doc[list.kind]) ? doc[list.kind] : [];
      let last = s.cursor;
      for (const r of raw) {
        if (r && isString(r.coin) && HEX64.test(r.coin) && (last === null || r.coin > last)) last = r.coin;
        const item = list.kind === "spent" ? sanitizeSpent(r) : sanitizeUnspent(r);
        if (!item) continue;
        let e = list.byCoin.get(item.coin);
        if (!e) {
          e = { coin: item.coin, reports: [], spentAt: [], unchecked: [], checked: false };
          list.byCoin.set(item.coin, e);
        }
        if (!e.reports.some((x) => x.w === s.w)) {
          e.reports.push({ w: s.w, item });
          s.count += 1;
        }
      }
      // A page that does not move the cursor forward ends the paging, whatever
      // "more" says.
      s.more = doc.more === true && last !== null && last !== s.cursor;
      s.cursor = last;
      s.error = null;
    } catch (e) {
      s.error = errorText(e);
      s.status = e.status || 0;
    }
    s.started = true;
  }

  // Look up each newly visible unspent coin in /coins/spent of the witnesses
  // that did not list it: after=<coin - 1>&limit=1 returns the first spend at
  // or past the coin.
  async function checkUnspent(list) {
    const bound = coinBound(list);
    const queue = [];
    for (const e of list.byCoin.values()) {
      if (e.checked || (bound !== null && e.coin > bound)) continue;
      e.checked = true;
      for (const s of list.sources) {
        if (!e.reports.some((r) => r.w === s.w)) queue.push({ e, w: s.w });
      }
    }
    const worker = async () => {
      while (queue.length > 0) {
        const { e, w } = queue.shift();
        if (list.spentDown.has(w)) {
          e.unchecked.push(w);
          continue;
        }
        const params = { limit: "1" };
        const after = prevCoin(e.coin);
        if (after) params.after = after;
        try {
          const doc = await fetchCoinDoc(w, "/coins/spent", params);
          const first = Array.isArray(doc.spent) ? doc.spent[0] : null;
          if (first && first.coin === e.coin) e.spentAt.push(w);
        } catch (err) {
          if (err.status === 404) list.spentDown.add(w);
          e.unchecked.push(w);
        }
      }
    };
    await Promise.all(Array.from({ length: LOOKUP_CONCURRENCY }, worker));
  }

  async function loadCoins(list) {
    if (list.loading) return;
    list.loading = true;
    list.version += 1;
    update();
    try {
      const bound = coinBound(list);
      const todo = list.sources.filter((s) => !s.error && s.more && (!s.started || s.cursor === bound));
      await Promise.all(todo.map((s) => readCoinPage(list, s)));
      if (list.kind === "unspent") await checkUnspent(list);
      list.loadedAt = Date.now();
    } finally {
      list.loading = false;
      list.version += 1;
    }
  }

  const COVERAGE_NOTE =
    "Only coins held by keepers are listed: multisig coins, payments sent with --keep and genesis coins. " +
    "A payment sent without --keep exists only in its recipient's wallet and is not listed, " +
    "so this is not a full list of the network's coins or of anyone's balance. Spent coins are all listed.";

  const SPENT_NOTE =
    "Final spends committed by the witnesses' validators, with the transaction that spent each coin. " +
    "Amounts and owners are not kept for spent coins, so they are not shown.";

  function answeredSources(list) {
    return list.sources.filter((s) => s.started && !s.error);
  }

  function renderCoinSources(list) {
    const path = "/coins/" + list.kind;
    return h("ul", { class: "coin-sources" }, list.sources.map((s) => {
      let text;
      let cls = "dot-ok";
      if (s.error) {
        cls = "dot-bad";
        text = s.status === 404 ? "does not serve " + path + " (HTTP 404)" : s.error;
      } else if (!s.started) {
        cls = "dot-warn";
        text = "loading...";
      } else {
        text = s.count + (s.count === 1 ? " coin" : " coins") + (s.more ? ", more to load" : "");
      }
      return h("li", {}, h("span", { class: "dot " + cls }), witnessName(s.w) + ": " + text);
    }));
  }

  function seenByCell(list, e) {
    const answered = answeredSources(list).length;
    const lines = ["Listed by: " + e.reports.map((r) => witnessName(r.w)).join(", ")];
    if (e.unchecked.length) lines.push("Not checked against: " + e.unchecked.map(witnessName).join(", "));
    return h("td", { class: "num", title: lines.join("\n") },
      e.reports.length + "/" + answered,
      e.unchecked.length ? h("span", { class: "muted", text: " ?" }) : null);
  }

  function coinCell(coin) {
    return h("td", { class: "mono" }, h("span", { title: coin, text: shortId(coin) }), copyButton(coin));
  }

  function txCell(tx) {
    return tx ? h("td", { class: "mono", title: tx, text: shortId(tx) }) : h("td", { class: "muted", text: "-" });
  }

  // One witness's entry for the coin: the first reporter, but a coin any
  // witness reports locked shows as locked.
  function unspentItem(e) {
    const item = e.reports[0].item;
    return e.reports.some((r) => r.item.locked) ? Object.assign({}, item, { locked: true }) : item;
  }

  function ownerCell(item) {
    const label = shortAddress(item.owner);
    return h("td", { class: "mono" },
      item.ownerAddress
        ? h("a", { href: addressHref(item.ownerAddress), title: item.owner, text: label })
        : h("span", { title: item.owner, text: label }),
      item.ownerKind === "module" ? h("span", { class: "tag", title: "Multisig (module) address", text: "multisig" }) : null);
  }

  function unspentRow(list, e, withOwner) {
    const item = unspentItem(e);
    return h("tr", {},
      coinCell(e.coin),
      withOwner ? ownerCell(item) : null,
      h("td", { class: "num", text: String(item.asset) }),
      h("td", { class: "num mono", text: groupDigits(item.amount.toString()) }),
      h("td", {}, item.locked
        ? h("span", { class: "status status-degraded", title: "A vote locked the coin to a spend that is not final yet", text: "locked" })
        : h("span", { text: "unspent" })),
      item.tx ? txCell(item.tx) : h("td", { class: "muted", text: item.genesis !== null ? "genesis #" + item.genesis : "-" }),
      seenByCell(list, e));
  }

  function spentRow(list, e) {
    return h("tr", {}, coinCell(e.coin), txCell(e.reports[0].item.tx), seenByCell(list, e));
  }

  function addressInput(initial) {
    const msg = h("span", { class: "form-error" });
    const input = h("input", {
      type: "search",
      class: "search",
      placeholder: "Coins of an address (key or multisig)",
      "aria-label": "Address",
      spellcheck: "false",
      autocomplete: "off",
      value: initial || "",
    });
    const go = () => {
      const a = normalizeAddress(input.value);
      if (!a) {
        msg.textContent = "Not a tier address";
        return;
      }
      msg.textContent = "";
      navigate("address/" + a);
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") go();
    });
    input.addEventListener("input", () => (msg.textContent = ""));
    return h("div", { class: "address-form" }, input, h("button", { type: "button", class: "btn", text: "Show", onclick: go }), msg);
  }

  // The coin pages: kind "unspent" or "spent" for the network, or "unspent"
  // with an owner address.
  function renderCoins(kind, owner) {
    const app = document.getElementById("app");
    let list = createCoinList(kind, owner);
    let rendered = -1;
    const sources = h("div");
    const totals = h("div");
    const table = h("div");
    const footer = h("div", { class: "coin-more" });

    const load = (l) => loadCoins(l).then(() => l === list && update());
    const refresh = h("button", {
      type: "button",
      class: "btn",
      text: "Refresh",
      onclick: () => {
        list = createCoinList(kind, owner);
        load(list);
      },
    });

    let head;
    if (owner) {
      head = [
        h("p", {}, h("a", { href: href("utxo/"), text: "\u2190 All UTXO" })),
        h("h1", { class: "mono id-full" }, owner, copyButton(owner)),
        addressInput(""),
      ];
    } else {
      const tab = (k, label) => h("a", { href: href(k === "spent" ? "utxo/spent/" : "utxo/"),
        class: "tab" + (k === kind ? " tab-active" : ""), text: label });
      head = [
        h("h1", { text: "UTXO" }),
        addressInput(""),
        h("nav", { class: "tabs" }, tab("unspent", "Unspent"), tab("spent", "Spent")),
      ];
    }
    app.replaceChildren(...head,
      h("p", { class: "note", text: kind === "unspent" ? COVERAGE_NOTE : SPENT_NOTE }),
      h("div", { class: "coin-toolbar" }, refresh, sources),
      totals, table, footer);

    const draw = () => {
      if (rendered === list.version) return;
      rendered = list.version;
      refresh.disabled = list.loading;
      sources.replaceChildren(renderCoinSources(list));

      const all = visibleCoins(list);
      const rows = kind === "unspent" ? all.filter((e) => e.spentAt.length === 0) : all;
      const hidden = all.length - rows.length;

      // A bad address: no witness answered, and one of them says 400.
      const badQuery = answeredSources(list).length === 0 ? list.sources.find((s) => s.status === 400) : null;
      if (badQuery) {
        totals.replaceChildren();
        table.replaceChildren(h("p", { class: "form-error", text: badQuery.error }));
        footer.replaceChildren();
        return;
      }

      if (owner) {
        const byAsset = new Map();
        for (const e of rows) {
          const it = unspentItem(e);
          const t = byAsset.get(it.asset) || { sum: 0n, locked: 0n, n: 0 };
          t.sum += it.amount;
          if (it.locked) t.locked += it.amount;
          t.n += 1;
          byAsset.set(it.asset, t);
        }
        const partial = coinBound(list) !== null;
        totals.replaceChildren(byAsset.size === 0 ? "" : h("div", { class: "cards coin-totals" },
          [...byAsset.entries()].sort((a, b) => a[0] - b[0]).map(([asset, t]) =>
            h("div", { class: "card", title: partial ? "Coins loaded so far" : "All unspent coins the keepers list for this address" },
              h("div", { class: "card-value mono", text: groupDigits(t.sum.toString()) }),
              h("div", { class: "card-label", text: "asset " + asset + ", " + t.n + (t.n === 1 ? " coin" : " coins") +
                (t.locked ? ", " + groupDigits(t.locked.toString()) + " locked" : "") + (partial ? ", loaded so far" : "") })))));
      }

      const columns = kind === "unspent"
        ? ["Coin", owner ? null : "Owner", "Asset", "Amount", "State", "Created by", "Seen by"].filter(Boolean)
        : ["Coin", "Spent by tx", "Seen by"];
      const numeric = new Set(["Asset", "Amount", "Seen by"]);
      let emptyText = null;
      if (rows.length === 0) {
        if (list.loading) emptyText = "Loading...";
        else if (answeredSources(list).length === 0) emptyText = "No witness answered.";
        else emptyText = owner ? "No unspent coin of this address is held by the keepers." : "No coins.";
      }
      table.replaceChildren(h("div", { class: "table-wrap" }, h("table", { class: "coins" },
        h("thead", {}, h("tr", {}, columns.map((c) => h("th", {
          class: numeric.has(c) ? "num" : null,
          title: c === "Seen by" ? "Witnesses that list the coin, of those that answered" : null,
          text: c,
        })))),
        h("tbody", {}, emptyText
          ? h("tr", {}, h("td", { colspan: columns.length, class: "muted", text: emptyText }))
          : rows.map((e) => (kind === "unspent" ? unspentRow(list, e, !owner) : spentRow(list, e)))))));

      const parts = [];
      if (rows.length) parts.push(rows.length + (rows.length === 1 ? " coin" : " coins"));
      if (hidden) parts.push(hidden + " hidden: listed as unspent by a witness, but another one has it spent");
      if (list.loadedAt) parts.push("loaded " + dateTime(Math.floor(list.loadedAt / 1000)));
      const canMore = coinBound(list) !== null;
      footer.replaceChildren(
        parts.length ? h("p", { class: "muted", text: parts.join("; ") }) : "",
        canMore ? h("button", { type: "button", class: "btn", disabled: list.loading,
          text: list.loading ? "Loading..." : "Load more", onclick: () => load(list) }) : "");
    };

    load(list);
    return { kind: "coins", key: kind + ":" + (owner || ""), update: draw };
  }

  function renderBadAddress(text) {
    const app = document.getElementById("app");
    app.replaceChildren(
      h("p", {}, h("a", { href: href("utxo/"), text: "\u2190 All UTXO" })),
      h("h1", { class: "mono id-full", text }),
      h("p", { class: "form-error", text: "Not a tier address." }),
      addressInput(""));
    return { kind: "bad-address", key: text, update: () => {} };
  }

  function renderNotFound(path) {
    const app = document.getElementById("app");
    app.replaceChildren(
      h("h1", { text: "Not found" }),
      h("p", {}, "There is no page at ", h("span", { class: "mono", text: "/" + path.slice(0, 200) }), "."),
      h("p", {}, h("a", { href: href(""), text: "\u2190 All nodes" })));
    return { kind: "not-found", key: path, update: () => {} };
  }

  // The view for a path, with its canonical path (where the URL is replaced
  // when it differs) and the page title.
  function resolve(path) {
    let m;
    if (path === "") {
      return { kind: "list", key: "", canonical: "", title: "Tier network explorer", make: renderList };
    }
    if ((m = /^node\/([0-9a-f]{64})\/?$/.exec(path))) {
      const id = m[1];
      return { kind: "node", key: id, canonical: "node/" + id, title: "Node " + shortId(id),
        make: () => renderNode(id) };
    }
    // "coins" is the old name of the UTXO pages.
    if ((m = /^(?:utxo|coins)\/?(spent\/?)?$/.exec(path))) {
      const kind = m[1] ? "spent" : "unspent";
      return { kind: "coins", key: kind + ":", canonical: kind === "spent" ? "utxo/spent/" : "utxo/",
        title: kind === "spent" ? "Spent coins" : "Unspent coins", make: () => renderCoins(kind, null) };
    }
    if ((m = /^address\/([^/]*)\/?$/.exec(path))) {
      let raw = m[1];
      try {
        raw = decodeURIComponent(raw);
      } catch {
        // keep it as it is
      }
      const a = normalizeAddress(raw);
      if (a) {
        return { kind: "coins", key: "unspent:" + a, canonical: "address/" + a,
          title: "Address " + shortAddress(a), make: () => renderCoins("unspent", a) };
      }
      const text = raw.slice(0, 100);
      return { kind: "bad-address", key: text, canonical: null, title: "Address", make: () => renderBadAddress(text) };
    }
    return { kind: "not-found", key: path, canonical: null, title: "Not found", make: () => renderNotFound(path) };
  }

  function route() {
    const path = currentPath();
    const want = resolve(path);
    // Old "#/..." links and non-canonical spellings become the canonical URL.
    if (want.canonical !== null && (want.canonical !== path || (!HASH_MODE && location.hash))) {
      if (HASH_MODE) {
        location.replace(href(want.canonical)); // hashchange routes again
        return;
      }
      history.replaceState(null, "", href(want.canonical));
    }
    const v = state.view;
    if (!(v && v.kind === want.kind && (v.key || v.id || "") === want.key)) {
      state.view = want.make();
      window.scrollTo(0, 0);
    }
    document.title = want.kind === "list" ? want.title : want.title + " - Tier explorer";
    markSection(want.kind === "list" || want.kind === "node" ? "nodes"
      : want.kind === "coins" || want.kind === "bad-address" ? "utxo" : null);
    update();
  }

  // Underline the header link of the current section.
  function markSection(section) {
    for (const a of document.querySelectorAll(".sections a[data-section]")) {
      const active = a.dataset.section === section;
      a.classList.toggle("active", active);
      if (active) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
  }

  function update() {
    if (state.view) state.view.update();
  }

  // -------------------------------------------------------------------- loop

  let polling = false;
  async function pollAll() {
    if (polling || document.hidden) return;
    polling = true;
    try {
      await Promise.all(state.witnesses.map(pollWitness));
    } finally {
      polling = false;
    }
    update();
  }

  let registryLoading = false;
  async function refreshRegistry() {
    if (registryLoading) return;
    registryLoading = true;
    try {
      await loadRegistry();
    } finally {
      registryLoading = false;
    }
    update();
  }

  // Follow a link to another page of the site without loading it again.
  function onLinkClick(ev) {
    if (HASH_MODE || ev.defaultPrevented || ev.button !== 0) return;
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target instanceof Element ? ev.target.closest("a[href]") : null;
    if (!a || a.target || a.hasAttribute("download")) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || url.search || !url.pathname.startsWith(ROOT)) return;
    if (/\.[a-z0-9]+$/i.test(url.pathname)) return; // a file of the site, not a page
    ev.preventDefault();
    if (url.pathname !== location.pathname || location.hash) navigate(url.pathname.slice(ROOT.length));
  }

  function start() {
    document.getElementById("network").textContent = CFG.network;
    document.getElementById("guide-link").href = CFG.guideUrl;
    document.getElementById("source-link").href = CFG.sourceUrl;
    // The header's links are relative to the page the site was opened at;
    // make them absolute before the History API changes the URL.
    for (const a of document.querySelectorAll(".site-header a[href]")) {
      a.href = new URL(a.getAttribute("href"), location.href).href;
    }
    window.addEventListener("hashchange", route);
    window.addEventListener("popstate", route);
    document.addEventListener("click", onLinkClick);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) pollAll();
    });
    route();
    pollAll();
    refreshRegistry();
    setInterval(pollAll, CFG.refreshSeconds * 1000);
    setInterval(refreshRegistry, CFG.registryRefreshMinutes * 60 * 1000);
    // Keep the "ago" labels moving between polls.
    setInterval(update, 5000);
  }

  start();
})();
