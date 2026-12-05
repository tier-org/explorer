// Tier network explorer: polls the witnesses' status documents, merges them
// with the validator registry and renders the result.
//
// Everything that comes from the network or the registry is untrusted: it is
// only ever put into the page as text (textContent), never as HTML, and node
// ids are checked against a strict pattern before they are used in links.
//
// Witness document schema (version 1): see apps/node/src/witness_json.hpp in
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

  function nodeHref(id) {
    return "#/node/" + id;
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
      h("tr", { class: "row", onclick: () => (location.hash = nodeHref(n.id)) },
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
    app.replaceChildren(h("p", {}, h("a", { href: "#/", text: "\u2190 All nodes" })), content);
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

  function route() {
    const m = /^#\/node\/([0-9a-f]{64})$/.exec(location.hash);
    if (m) {
      if (!(state.view && state.view.kind === "node" && state.view.id === m[1])) {
        state.view = renderNode(m[1]);
        window.scrollTo(0, 0);
      }
    } else if (!(state.view && state.view.kind === "list")) {
      state.view = renderList();
    }
    update();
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

  function start() {
    document.getElementById("network").textContent = CFG.network;
    document.getElementById("guide-link").href = CFG.guideUrl;
    document.getElementById("source-link").href = CFG.sourceUrl;
    window.addEventListener("hashchange", route);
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
