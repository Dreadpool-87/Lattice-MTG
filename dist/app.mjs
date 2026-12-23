import {prepareSearch} from "./search.mjs";
import {showPrintingPanel} from "./printing-panel.mjs";
import {readGzipJson, scryfallUrl} from "./printings.mjs";

const el = id => document.getElementById(id);
const detail = el("detail");
const desktop = matchMedia("(min-width: 761px)");
const escape = value => String(value).replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]);
const nf = new Intl.NumberFormat("en-US");
const pageSize = 10;
const shards = new Map();
const rulingShards = new Map();
const tokenCards = new Map();
let searchCatalog, catalog, byId = new Map(), matches = [], oracle, commanderRanks, selected, card, face, page = 0;
let searchRequest = 0, cardRequest = 0;
let previewing = false;

async function read(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

async function showRulings(panel, oracleId) {
  const output = panel.querySelector("[data-ruling-notes]");
  const status = panel.querySelector("[role=status]");
  const prefix = oracleId.slice(0, 2);
  panel.dataset.loading = "true";
  status.textContent = "Loading official rulings…";
  try {
    if (!rulingShards.has(prefix)) {
      rulingShards.set(prefix, read(`/data/rulings/${prefix}.json`).catch(error => {
        rulingShards.delete(prefix);
        throw error;
      }));
    }
    const notes = (await rulingShards.get(prefix))[oracleId] ?? [];
    status.textContent = notes.length ? "" : "No official rulings in this snapshot.";
    for (const [date, comment] of notes) {
      const entry = document.createElement("li");
      const time = document.createElement("time");
      time.dateTime = date;
      time.textContent = date;
      entry.append(time, " · ", comment);
      output.append(entry);
    }
    panel.dataset.loaded = "true";
  } catch {
    status.textContent = "Could not load rulings. Close and reopen to retry.";
  } finally {
    delete panel.dataset.loading;
  }
}

function loadCatalog() {
  catalog ??= Promise.all([read("/data/index.json"), readGzipJson("/data/tokens.json.gz")]).then(([rows, tokens]) => {
    const start = rows.reduce((max, row) => Math.max(max, row[0]), -1) + 1;
    const tokenRows = tokens.map((token, offset) => {
      const id = start + offset;
      tokenCards.set(id, token);
      const types = [...new Set(token.faces.map(face => face.type.split(" — ")[0]).filter(Boolean))];
      const alias = token.layout === "emblem" ? "emblem" : "token";
      return [id, token.name, token.oracleId, types, alias];
    });
    const index = [...rows, ...tokenRows];
    byId = new Map(index.map(row => [row[0], row]));
    return index;
  }).catch(error => {
    catalog = undefined;
    throw error;
  });
  return catalog;
}

function showWorkspace(visible) {
  el("workspace").hidden = !visible;
  el("start").hidden = visible;
  el("examples").hidden = visible;
}

function searchScope() {
  return el("scope-oracle").checked ? "oracle" : "name";
}

function setSearchScope(scope) {
  const byOracleText = scope === "oracle";
  el("scope-name").checked = !byOracleText;
  el("scope-oracle").checked = byOracleText;
  el("query").placeholder = byOracleText ? "Oracle rules text…" : "Card name or Oracle ID…";
}

function updateCollectionLink() {
  let hasCollection = false;
  try {
    hasCollection = Boolean(sessionStorage.getItem("lattice.collection.v1"));
  } catch {
    // The import link still works when session storage is blocked.
  }
  el("collection-title").textContent = hasCollection ? "Open collection" : "Import collection";
  el("collection-description").textContent = hasCollection
    ? "Continue browsing your imported cards."
    : "Open a Delver Lens CSV and export your cards with Oracle data.";
}

function shareUrl() {
  const params = new URLSearchParams();
  const query = el("query").value.trim();
  if (query) {
    params.set("q", query);
    if (searchScope() === "oracle") params.set("scope", "oracle");
    if (el("sort").value !== "relevance") params.set("sort", el("sort").value);
  }
  if (selected !== undefined && !previewing) params.set("card", byId.get(selected)[2]);
  history.replaceState({}, "", location.pathname + (params.size ? "?" + params : ""));
}

function renderResults() {
  const total = matches.length;
  el("status").textContent = `${nf.format(total)} ${total===1?"result":"results"}`;
  el("results").innerHTML = matches.slice(page*pageSize,(page+1)*pageSize).map(([id,name,oid,types]) =>
    `<li><button type="button" class="result" data-card="${id}" aria-current="${id===selected}"><strong>${escape(name)}</strong><small>${escape(types.join(" / "))} · ${escape(oid.slice(0,8))}</small></button></li>`
  ).join("") || '<li class="empty">No cards found.</li>';
  const count = Math.ceil(total/pageSize);
  el("paging").hidden = count<=1;
  el("page").textContent = `${page+1} / ${count}`;
  el("prev").disabled = !page;
  el("next").disabled = page+1>=count;
}

function renderPage({preview = true} = {}) {
  const first = matches[page * pageSize];
  if (preview && desktop.matches && first && (selected === undefined || previewing)) {
    void openCard(first[0], 0, {updateUrl: false, preview: true});
  } else {
    renderResults();
  }
}

async function find({updateUrl = true, preview = true} = {}) {
  const run = ++searchRequest;
  const query = el("query").value.trim();
  const scope = searchScope();
  const order = el("sort").value;
  const popularity = order === "commander";
  ++cardRequest;
  selected = undefined;
  previewing = false;
  detail.hidden = true;
  showWorkspace(Boolean(query));
  el("result-sort").hidden = !query;
  if (!query) {
    if (updateUrl) shareUrl();
    return;
  }
  el("results").replaceChildren();
  el("paging").hidden = true;
  el("status").textContent = "Searching…";
  try {
    const rowsPromise = loadCatalog();
    if (scope === "oracle") {
      oracle ??= Promise.all([rowsPromise, read("/data/oracle.json")]).then(([, rows]) => {
        const tokenText = Array.from(tokenCards, ([id, token]) => [id, token.faces.map(face => face.oracleText ?? "").join(" ")]);
        return new Map([...rows, ...tokenText]);
      }).catch(error => {
        oracle = undefined;
        throw error;
      });
    }
    if (popularity) {
      commanderRanks ??= readGzipJson("/data/commander-ranks.json.gz").then(entries => new Map(entries)).catch(() => {
        commanderRanks = undefined;
      });
    }
    const [rows, text, ranks] = await Promise.all([
      rowsPromise, scope === "oracle" ? oracle : undefined, popularity ? commanderRanks : undefined,
    ]);
    if (run !== searchRequest) return;
    searchCatalog ??= prepareSearch(rows);
    matches = searchCatalog(query, text, ranks, order);
    page = 0;
    renderPage({preview});
    if (popularity && !ranks) {
      el("sort").value = "relevance";
      el("status").textContent += " · EDHREC rankings unavailable. Sorted by relevance.";
    }
    if (updateUrl) shareUrl();
  } catch {
    if (run === searchRequest) el("status").textContent = "Could not load the catalog. Try searching again.";
  }
}

const commanderColors = {W: "White", U: "Blue", B: "Black", R: "Red", G: "Green"};

const tags = list => list.map(value=>`<span class="tag">${escape(value)}</span>`).join("");

function renderLegality(snapshot) {
  const variants = snapshot.legalityVariants ?? [snapshot.legality ?? {}];
  return variants.map((group, index) => {
    const labels = Object.entries(group).flatMap(([status, formats]) =>
      formats.map(format => format + " · " + status.replaceAll("_", " ")));
    const heading = variants.length > 1 ? "<p>Source legality variant " + (index+1) + "</p>" : "";
    return heading + (labels.length ? '<div class="tags">'+tags(labels)+'</div>'
      : '<p class="hint">No format status reported by this snapshot.</p>');
  }).join("");
}

function renderCard() {
  const f = card.faces[face];
  const mana = f.cost.map(cost=>{const ch=cost.slice(1,-1);return `<span class="${escape(ch)}">${escape(ch)}</span>`;}).join("");
  const links = f.edge.filter(edge=>edge.kind==="curated");
  const observations = f.edge.filter(edge=>edge.kind!=="curated");
  const colorIdentity = Array.isArray(card.colorIdentity)
    ? Object.keys(commanderColors).filter(color => card.colorIdentity.includes(color))
      .map(color => commanderColors[color]).join(", ") || "Colorless"
    : "";
  const attributes = f.faceManaValue === null ? [] : [`Mana value (face) ${f.faceManaValue}`];
  if (f.power!==null) attributes.push(`${escape(f.power)}/${escape(f.toughness)}`);
  if (f.loyalty!==null) attributes.push(`Loyalty ${escape(f.loyalty)}`);
  if (f.defense!==null) attributes.push(`Defense ${escape(f.defense)}`);
  detail.innerHTML = `<header class="hero"><div class="herobar"><span class="layout">${escape(card.layout)}</span><button class="copy" data-copy>Copy JSON</button></div><h2>${escape(card.name)}</h2><p class="oid">Oracle-ID · ${escape(card.oracleId)}</p></header>
    <div class="body">
    <div class="facebuttons" aria-label="Card view">
      <button type="button" data-view="rules" aria-pressed="true">Card details</button>
      <button type="button" data-view="printings" aria-pressed="false">Printings</button>
    </div>
    <section data-card-rules aria-label="Card details">
    ${card.isGameChanger ? `<p class="hint"><strong>Commander Game Changer</strong>${card.gameChangerCategory ? ` · ${escape(card.gameChangerCategory)}` : ""}</p>` : ""}
    ${colorIdentity ? `<p class="hint"><strong>Commander color identity</strong> · ${colorIdentity}</p>` : ""}
    ${card.faces.length>1 ? `<div class="facebuttons" aria-label="Card faces">${card.faces.map((entry,i)=>`<button data-face="${i}" aria-pressed="${i===face}">${escape(entry.name)}</button>`).join("")}</div>` : ""}
    <article class="face"><div class="facedata"><h3>${escape(f.type)}</h3><div class="mana" aria-label="Mana cost">${mana}</div></div>
    <div class="rules">${f.text.map(line=>`<p>${escape(line)}</p>`).join("")}</div>${f.keywords.length ? `<details><summary>Source labels</summary><div class="tags">${tags(f.keywords)}</div></details>` : ""}<p class="hint">${attributes.join(" · ")}</p></article>
    ${links.length ? `<section class="block"><h3>Interactions</h3>${links.map(({target,note})=>`<div class="rel"><button data-related="${target.card}" data-position="${target.face}">${escape(target.name)}</button><p class="hint">${escape(note)}</p></div>`).join("")}</section>` : ""}
    ${card.relatedCards?.length ? `<details class="block"><summary>Related cards (${card.relatedCards.length})</summary><ul>
      ${card.relatedCards.map(({name, component, oracleId, printingId}) => {
        const url = oracleId ? "/?card=" + encodeURIComponent(oracleId) : scryfallUrl(printingId);
        const label = {token: "Token or emblem", meld_part: "Meld part", meld_result: "Meld result", combo_piece: "Related card"}[component];
        return `<li>${url ? `<a href="${escape(url)}">${escape(name)}</a>` : escape(name)} · ${escape(label)}</li>`;
      }).join("")}</ul></details>` : ""}
    ${observations.length ? `<details class="block"><summary>Heuristic tags (${observations.length})</summary><p class="hint">Unverified text matches. Check the Oracle text.</p><div class="tags">${tags(observations.map(e=>e.kind+" · "+e.target))}</div></details>` : ""}
    <details class="block"><summary>Set codes (${card.setCodes.length})</summary><div class="tags">${tags(card.setCodes.map(code=>code.toUpperCase()))}</div></details>
    ${card.isToken ? '<p class="hint">Tokens and emblems are tracked separately from deck inventory.</p>' :
      `<details class="block"><summary>Format legality in this snapshot</summary>${renderLegality(card.snapshotLegality)}<p class="hint">Formats absent from the source status lists are unreported.</p></details>`}
    <details class="block" data-rulings>
      <summary>Official rulings</summary>
      <p class="hint">Wizards of the Coast, via Scryfall.</p>
      <p class="hint" role="status"></p>
      <ul data-ruling-notes></ul>
    </details>
    </section>
    <section data-printing-panel aria-label="Printings" aria-live="polite" hidden></section></div>`;
  const rulings = detail.querySelector("[data-rulings]");
  const oracleId = card.oracleId;
  rulings.addEventListener("toggle", () => {
    if (rulings.open && !rulings.dataset.loaded && !rulings.dataset.loading) {
      showRulings(rulings, oracleId);
    }
  });
}

async function openCard(id, position=0, {move = false, updateUrl = true, preview = false} = {}) {
  if (!byId.has(id)) return;
  const run = ++cardRequest;
  selected = id;
  previewing = preview;
  renderResults();
  if (updateUrl) shareUrl();
  detail.hidden = false;
  detail.innerHTML = '<p class="empty">Loading card…</p>';
  try {
    const token = tokenCards.get(id);
    if (token) {
      card = {...token, faces: token.faces.map(entry => ({
        ...entry, cost: entry.manaCost?.match(/\{[^{}]+\}/g) ?? [],
        text: entry.oracleText?.split("\n") ?? [], faceManaValue: entry.catalogFaceManaValue ?? null,
        edge: [], keywords: [], power: entry.power ?? null, toughness: entry.toughness ?? null,
        loyalty: entry.loyalty ?? null, defense: entry.defense ?? null,
      }))};
    } else {
      const bucket = Math.floor(id/128);
      if (!shards.has(bucket)) {
        shards.set(bucket, read(`/data/cards-${bucket}.json`).catch(error => { shards.delete(bucket); throw error; }));
      }
      const items = await shards.get(bucket);
      if (run !== cardRequest) return;
      card = items[id];
    }
    face = position;
    renderCard();
    if (move && matchMedia("(max-width:760px)").matches) detail.focus();
  } catch {
    if (run===cardRequest) detail.innerHTML = '<p class="empty">Could not load the card. Select it again to retry.</p>';
  }
}

el("search").addEventListener("submit", event=>{event.preventDefault();find();});
el("scope").addEventListener("change", () => {
  setSearchScope(searchScope());
  if (el("query").value.trim()) find();
});
el("examples").addEventListener("click", event => {
  const example = event.target.closest("[data-query]");
  if (!example) return;
  setSearchScope(example.dataset.scope);
  el("query").value = example.dataset.query;
  void find();
  el("results-heading").focus({preventScroll: true});
});
el("sort").addEventListener("change", () => {
  if (el("query").value.trim()) find();
});
el("results").addEventListener("click", event=>{
  const button = event.target.closest("[data-card]");
  if (button) openCard(Number(button.dataset.card),0,{move: true});
});
el("prev").addEventListener("click",()=>{page--;renderPage();});
el("next").addEventListener("click",()=>{page++;renderPage();});
detail.addEventListener("click",async event=>{
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.view) {
    const printings = button.dataset.view === "printings";
    const panel = detail.querySelector("[data-printing-panel]");
    detail.querySelector("[data-card-rules]").hidden = printings;
    panel.hidden = !printings;
    for (const tab of detail.querySelectorAll("[data-view]")) {
      tab.setAttribute("aria-pressed", String(tab === button));
    }
    if (printings && !panel.dataset.loaded) await showPrintingPanel(panel, card.oracleId, card.isToken ? card.setCodes : null);
  } else if (button.dataset.face !== undefined) {
    face = Number(button.dataset.face);
    renderCard();
    detail.querySelector("[aria-pressed=true]")?.focus();
  } else if (button.dataset.related !== undefined) {
    openCard(Number(button.dataset.related),Number(button.dataset.position),{move: true});
  } else if (button.hasAttribute("data-copy")) {
    const json = JSON.stringify(card,null,2);
    try {
      await navigator.clipboard.writeText(json);
      button.textContent = "Copied";
    } catch {
      const output = document.createElement("textarea");
      output.setAttribute("aria-label","Card JSON");
      output.readOnly = true;
      output.style.cssText = "width:100%;min-height:12rem";
      output.value = json;
      detail.querySelector(".body").prepend(output);
      output.select();
    }
  }
});

const params = new URLSearchParams(location.search);
const initialQuery = params.get("q")?.trim();
const initialCard = params.get("card");
const initialSort = params.get("sort");
el("query").value = initialQuery ?? "";
setSearchScope(params.get("scope"));
el("sort").value = [...el("sort").options].some(option => option.value === initialSort) ? initialSort : "relevance";
updateCollectionLink();
window.addEventListener("pageshow", updateCollectionLink);
el("examples").hidden = Boolean(initialQuery || initialCard);
const initialSearch = initialQuery ? find({updateUrl: false, preview: !initialCard}) : undefined;
const initialRequest = searchRequest;
await initialSearch;
if (initialCard && initialRequest === searchRequest) {
  const run = initialRequest;
  showWorkspace(true);
  try {
    const rows = await loadCatalog();
    if (run === searchRequest) {
      const entry = rows.find(row => row[2] === initialCard);
      if (entry) {
        if (!initialQuery) matches = [entry];
        await openCard(entry[0], 0, {updateUrl: false});
      } else if (initialQuery) {
        renderPage();
      } else {
        el("status").textContent = "This Oracle ID was not found.";
      }
    }
  } catch {
    if (run === searchRequest) el("status").textContent = "Could not load the catalog. Try searching again.";
  }
}
