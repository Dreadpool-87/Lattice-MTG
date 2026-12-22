import {
  parseCollection, matchCollection, exportText, exportMarkdown, exportTsv, exportHtml, exportJsonl, exportYaml, exportSQLite, states,
} from "./collection.mjs";
import {gathererPrintingUrl, gathererSearchUrl, loadPrintingIndex, nameKey, printingStates, readGzipJson, scryfallUrl} from "../printings.mjs";
import {printingVariantLabels} from "../printing-variants.mjs";

const el = id => document.getElementById(id);
const format = new Intl.NumberFormat("en");
const pageSize = 30;
const sessionKey = "lattice.collection.v1";
const viewKey = "lattice.collection.view.v1";
const file = el("csv-file");
const filterPanel = el("collection-filters");
const filterButton = el("filter-summary");
const filterSelects = Array.from(filterPanel.querySelectorAll("select"));
const viewControls = [el("filter"), el("sort-order"), ...filterSelects];
let catalog, sqlite, collection, groups = [], cards, page = 0, importId = 0, filename, retrySource;
let foilColumn = -1;

const isFoil = item => /^(foil|yes|true|1)$/i.test(item.fields[foilColumn]?.trim());
const variantsFor = item => {
  const {matches} = item.printingCheck;
  return item.printingStatus === "verified" && matches?.length === 1 ? matches[0].record.variants ?? [] : [];
};

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function loadSQLite() {
  sqlite ??= new Promise((resolve, reject) => {
    const script = node("script");
    script.src = "/collection/vendor/sql-wasm.js";
    script.onload = async () => {
      try {
        resolve(await globalThis.initSqlJs({locateFile: name => "/collection/vendor/" + name}));
      } catch (error) {
        reject(error);
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error("SQLite download failed."));
    };
    document.head.append(script);
  }).catch(error => { sqlite = undefined; throw error; });
  return sqlite;
}

function updateGroups() {
  foilColumn = collection.columns.findIndex(column => column.trim().toLowerCase() === "foil");
  const byName = new Map();
  for (const item of collection.items) {
    const key = item.name.normalize("NFC").toLowerCase() + "\0" + item.status;
    if (!byName.has(key)) byName.set(key, {name: item.name, status: item.status, quantity: 0, items: []});
    const group = byName.get(key);
    group.quantity += item.quantity;
    group.items.push(item);
  }
  groups = [...byName.values()].sort(compareName);
  cards = new Map(collection.cards.map(card => [card.oracleId, card]));
}

function renderFaces(card, target, showTitle, searchGatherer) {
  if (showTitle) target.append(node("h3", card.name));
  if (card.isGameChanger) target.append(node("p", `Commander Game Changer${card.gameChangerCategory ? ` · ${card.gameChangerCategory}` : ""}`, "hint"));
  for (const face of card.faces) {
    const details = node("article", undefined, "face");
    const label = [face.type, face.manaCost, face.power && `${face.power}/${face.toughness}`].filter(Boolean).join(" · ");
    details.append(node("h3", face.name), node("p", label, "hint"));
    if (face.oracleText) details.append(node("p", face.oracleText, "rules"));
    target.append(details);
  }
  const actions = node("div", undefined, "collection-links");
  const link = node("a", "Open in Card Explorer", "collection-card-link");
  link.setAttribute("aria-label", `Open ${card.name} in Card Explorer`);
  const appSearch = document.querySelector(".app-nav a");
  const cardQuery = "?card=" + encodeURIComponent(card.oracleId);
  link.href = appSearch ? new URL(cardQuery, appSearch.href).href : "/?card=" + encodeURIComponent(card.oracleId);
  actions.append(link);
  if (searchGatherer) {
    const gatherer = externalLink("Search Gatherer", gathererSearchUrl(card.name));
    gatherer.setAttribute("aria-label", `Search Gatherer for ${card.name}`);
    actions.append(gatherer);
  }
  target.append(actions);
}

function externalLink(label, url) {
  const link = node("a", label, "collection-card-link");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

function commanderRole(card) {
  if (card?.isToken || !card?.legality?.legal?.includes("commander")) return "";
  const front = card.faces[0];
  const [typeLine, subtypeLine = ""] = front.type.split(" — ", 2);
  const types = typeLine.split(" ");
  const subtypes = subtypeLine.split(" ");
  const hasPrintedStats = front.power != null && front.toughness != null;
  // Grist, the Hunger Tide is a legendary creature outside the battlefield.
  if (card.oracleId === "0efb0d7e-dea0-4817-a243-15066e9ef333"
    || front.oracleText?.split("\n").includes(`${front.name} can be your commander.`)
    || (types.includes("Legendary") && (types.includes("Creature")
      || (hasPrintedStats && (subtypes.includes("Vehicle") || subtypes.includes("Spacecraft")))))) {
    return "commander";
  }
  if (types.includes("Legendary") && types.includes("Enchantment") && subtypes.includes("Background")) {
    return "background";
  }
  return "";
}

function rowDetails(group) {
  const details = node("details");
  const summary = node("summary");
  summary.append(node("strong", group.name), node("span", `×${format.format(group.quantity)}`, "tag"));
  if (group.status !== "matched") {
    summary.append(node("span", states[group.status], "tag"));
  } else {
    const roles = new Set(group.items.flatMap(item => item.oracleIds.map(id => commanderRole(cards.get(id)))));
    if (roles.size === 1 && roles.has("commander")) {
      summary.append(node("span", "Commander", "tag commander-eligibility"));
    } else if (roles.size === 1 && roles.has("background")) {
      summary.append(node("span", "Background co-commander", "tag commander-eligibility"));
    } else if (roles.has("commander") || roles.has("background")) {
      summary.append(node("span", "Commander eligibility varies", "tag commander-eligibility"));
    }
  }
  details.append(summary);
  details.addEventListener("toggle", () => {
    if (!details.open) return;
    const ids = new Set(group.items.flatMap(item => item.oracleIds));
    const list = node("ul", undefined, "collection-entries");
    const directGatherer = new Set();
    for (const item of group.items) {
      const matches = item.printingCheck.matches ?? [];
      const verified = item.printingStatus === "verified";
      const primary = verified && matches.length === 1 ? matches[0].record : null;
      const set = primary?.setCode || item.setCode.toUpperCase() || item.editionName;
      const number = primary?.collectorNumber || item.collectorNumber;
      const printing = [set, number && "#" + number].filter(Boolean).join(" ");
      const row = node("li", undefined, "collection-printing");
      const heading = node("div", undefined, "collection-printing-header");
      heading.append(node("span", `×${format.format(item.quantity)}`, "collection-printing-quantity"));
      if (printing) heading.append(node("strong", printing));
      if (isFoil(item)) {
        heading.append(node("span", "Foil", "tag"));
      }
      for (const variant of variantsFor(item)) {
        const label = printingVariantLabels.get(variant);
        if (label) heading.append(node("span", label, "tag"));
      }
      if (item.printingId || (item.setCode && item.collectorNumber)) {
        const status = node("span", printingStates[item.printingStatus], "tag printing-status");
        status.dataset.status = item.printingStatus;
        heading.append(status);
      }
      row.append(heading);
      if (item.reason) row.append(node("p", item.reason, "hint"));
      for (const {record, conflicts} of matches) {
        const identity = primary ? "" : `Index match · ${record.setCode} #${record.collectorNumber}`;
        const printedName = record.printedName && (!primary || nameKey(record.printedName) !== nameKey(group.name))
          ? record.printedName : "";
        const description = [identity, printedName, record.language.toUpperCase()].filter(Boolean).join(" · ");
        const metadata = node("div", undefined, "printing-match");
        if (description) metadata.append(node("p", description, "hint"));
        if (conflicts.length) metadata.append(node("p", "Differs in " + conflicts.join(", "), "hint"));
        const links = node("div", undefined, "collection-links");
        const scryfall = scryfallUrl(record.printingId);
        if (scryfall) links.append(externalLink("Scryfall", scryfall));
        const gatherer = gathererPrintingUrl(record.multiverseId);
        if (gatherer && verified && item.oracleIds.includes(record.oracleId)) {
          links.append(externalLink("Gatherer", gatherer));
          directGatherer.add(record.oracleId);
        }
        if (links.childElementCount) metadata.append(links);
        if (metadata.childElementCount) row.append(metadata);
      }
      list.append(row);
    }
    const faces = node("div", undefined, "collection-faces");
    for (const id of ids) {
      const card = cards.get(id);
      renderFaces(card, faces, ids.size > 1, !card.isToken && !directGatherer.has(id));
    }
    if (faces.childElementCount) details.append(faces);
    if (group.status === "token") details.append(node("p", "Tracked separately from deck inventory.", "hint"));
    details.append(list);
  }, {once: true});
  return details;
}

const compareName = (a, b) => a.name.localeCompare(b.name, "en");
const supertypes = new Set(["Basic", "Legendary", "Ongoing", "Snow", "World"]);
const typesFor = card => card.faces.flatMap(face => face.type.split(" — ")[0].split(" "));
const setFor = item => item.printingStatus === "verified"
  ? item.printingCheck.matches[0].record.setCode.toUpperCase()
  : item.setCode.toUpperCase() || item.editionName || "";
const manaValue = card => card.isToken ? undefined : card.catalogManaValue;

function populateFilters(printing) {
  const availableTypes = new Set(Array.from(cards.values()).flatMap(typesFor));
  const manaValues = new Set(Array.from(cards.values(), manaValue).filter(Number.isFinite));
  const sets = new Set(collection.items.map(setFor).filter(Boolean));
  const options = [
    ["card-type", [...availableTypes].filter(type => type && !supertypes.has(type)).sort()],
    ["mana-value", [...manaValues].sort((a, b) => a - b).map(String)],
    ["card-set", [...sets].sort((a, b) => a.localeCompare(b, "en"))],
  ];
  for (const [id, values] of options) {
    const select = el(id);
    select.replaceChildren(select.options[0], ...values.map(value => new Option(value, value)));
  }
  const variants = el("printing-variant");
  variants.replaceChildren(variants.options[0], new Option("Special variants", "any"),
    ...Array.from(printingVariantLabels, ([key, label]) => new Option(label, key)));
  el("printing-variant-filter").hidden = !printing?.variantsVersion;
}

function colorOptions(card) {
  const colors = card.cardColors;
  if (!colors) return [];
  if (!colors.length) return ["colorless"];
  return colors.length > 1 ? [...colors, "multicolor"] : colors;
}

const itemFacets = new Map([
  ["match-status", (item, group) => [group.status]],
  ["printing-status", item => [item.printingStatus]],
  ["card-finish", item => isFoil(item) ? ["foil"] : []],
  ["printing-variant", item => {
    const variants = variantsFor(item);
    return variants.length ? ["any", ...variants] : [];
  }],
  ["card-set", item => [setFor(item)]],
]);
const cardFacets = new Map([
  ["card-type", typesFor],
  ["card-color", colorOptions],
  ["mana-value", card => {
    const value = manaValue(card);
    return Number.isFinite(value) ? [String(value)] : [];
  }],
]);

function matchesFacets(facets, filters, record, group) {
  for (const [id, valuesFor] of facets) {
    if (filters[id] && !valuesFor(record, group).includes(filters[id])) return false;
  }
  return true;
}

function matchingGroups(candidates, filters) {
  const filterCards = [...cardFacets.keys()].some(id => filters[id]);
  const found = [];
  for (const group of candidates) {
    const items = group.items.filter(item =>
      matchesFacets(itemFacets, filters, item, group) &&
      (!filterCards || item.oracleIds.some(id => matchesFacets(cardFacets, filters, cards.get(id)))));
    if (items.length) {
      found.push({...group, items, quantity: items.reduce((sum, item) => sum + item.quantity, 0)});
    }
  }
  return found;
}

function readFilters() {
  const search = el("filter").value.trim().normalize("NFC").toLowerCase();
  const candidates = search ? groups.filter(group => group.name.normalize("NFC").toLowerCase().includes(search)) : groups;
  const filters = Object.fromEntries(filterSelects.map(select => [select.id, select.value]));
  return {search, candidates, filters};
}

function updateFilterCounts(candidates, filters) {
  for (const select of filterSelects) {
    if (select.closest("label[hidden]")) continue;
    const otherFilters = {...filters, [select.id]: ""};
    const cardValues = cardFacets.get(select.id);
    const itemValues = itemFacets.get(select.id);
    const counts = new Map();
    let total = 0;
    for (const group of matchingGroups(candidates, otherFilters)) {
      total += group.quantity;
      for (const item of group.items) {
        const values = cardValues ? item.oracleIds.flatMap(id => {
          const card = cards.get(id);
          return matchesFacets(cardFacets, otherFilters, card) ? cardValues(card) : [];
        }) : itemValues(item, group);
        for (const value of new Set(values)) {
          counts.set(value, (counts.get(value) ?? 0) + item.quantity);
        }
      }
    }
    for (const option of select.options) {
      const copies = option.value ? (counts.get(option.value) ?? 0) : total;
      option.label = `${option.text} (${format.format(copies)})`;
    }
  }
}

function sortGroups(found, order) {
  if (order === "name-desc") return found.sort((a, b) => compareName(b, a));
  if (order.startsWith("quantity")) {
    const direction = order === "quantity-asc" ? 1 : -1;
    return found.sort((a, b) => direction * (a.quantity - b.quantity) || compareName(a, b));
  }
  if (order.startsWith("mana")) {
    const direction = order === "mana-asc" ? 1 : -1;
    const values = new Map(found.map(group => [group, group.items.flatMap(item => item.oracleIds)
      .map(id => manaValue(cards.get(id))).filter(Number.isFinite)
      .reduce((lowest, value) => Math.min(lowest, value), Infinity)]));
    return found.sort((a, b) => {
      const left = values.get(a), right = values.get(b);
      if (left === right) return compareName(a, b);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return left < right ? -1 : 1;
      return direction * (left - right);
    });
  }
  return found;
}

function render() {
  const {search, candidates, filters} = readFilters();
  const found = sortGroups(matchingGroups(candidates, filters), el("sort-order").value);
  const active = filterSelects.filter(select => select.value).length;
  filterButton.textContent = active ? `Filters (${active})` : "Filters";
  el("reset-filters").hidden = !active && !search;
  if (!filterPanel.hidden) updateFilterCounts(candidates, filters);
  const copies = found.reduce((sum, group) => sum + group.quantity, 0);
  el("filter-results").textContent = `${format.format(found.length)} card ${found.length === 1 ? "group" : "groups"} · ${format.format(copies)} ${copies === 1 ? "copy" : "copies"}`;
  page = Math.min(page, Math.max(0, Math.ceil(found.length / pageSize) - 1));
  const start = page * pageSize;
  const visible = found.slice(start, start + pageSize);
  el("cards").replaceChildren(...(visible.length ? visible.map(rowDetails) :
    [node("p", "No cards match your filters.", "empty")]));
  el("pages").hidden = found.length <= pageSize;
  el("page").textContent = `${start + 1}–${Math.min(start + pageSize, found.length)} of ${format.format(found.length)}`;
  el("previous").disabled = page === 0;
  el("next").disabled = start + pageSize >= found.length;
  saveCollectionView();
}

function resetFilters() {
  el("filter").value = "";
  for (const select of filterSelects) select.value = "";
  page = 0;
}

const importStatus = el("import-status");
const retryImport = el("retry-import");
const clearCollection = el("clear-collection");
const sessionStatus = el("session-status");
const rememberCollection = el("save-collection-on-device");
const deviceKey = "lattice.collection.device.v1";
let currentSource;

function rememberOnDevice() {
  if (!rememberCollection) return;
  try {
    if (rememberCollection.checked && currentSource) {
      localStorage.setItem(deviceKey, JSON.stringify(currentSource));
    } else if (!rememberCollection.checked) {
      localStorage.removeItem(deviceKey);
    }
  } catch {
    sessionStatus.textContent = "This browser could not update the copy saved on this device.";
  }
}

rememberCollection?.closest("label").removeAttribute("hidden");
rememberCollection?.addEventListener("change", () => {
  sessionStatus.textContent = "";
  rememberOnDevice();
});

function removeSavedCollection() {
  try {
    sessionStorage.removeItem(sessionKey);
    sessionStorage.removeItem(viewKey);
    return true;
  } catch {
    return false;
  }
}

function saveCollection(name, csv) {
  try {
    sessionStorage.setItem(sessionKey, JSON.stringify({name, csv}));
    return true;
  } catch {
    removeSavedCollection();
    return false;
  }
}

function saveCollectionView() {
  try {
    const values = Object.fromEntries(viewControls.map(control => [control.id, control.value]));
    sessionStorage.setItem(viewKey, JSON.stringify({values, page}));
  } catch {
    // Filtering still works when this tab cannot save its state.
  }
}

function restoreCollectionView() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(viewKey));
    if (!saved) return;
    for (const control of viewControls) {
      const value = saved.values?.[control.id];
      if (typeof value !== "string" || control.closest("label[hidden]")) continue;
      if (!control.options || Array.from(control.options).some(option => option.value === value)) {
        control.value = value;
      }
    }
    if (Number.isInteger(saved.page) && saved.page >= 0) page = saved.page;
  } catch {
    // The collection can still be restored with the default filters.
  }
}

async function importCollection(selected, restoring = false) {
  const run = ++importId;
  retrySource = {selected, restoring};
  clearCollection.hidden = false;
  retryImport.hidden = true;
  importStatus.classList.remove("warning");
  importStatus.textContent = `${restoring ? "Restoring" : "Reading"} ${selected.name}…`;
  try {
    const csv = await selected.text();
    if (run !== importId) return;
    const input = parseCollection(csv);
    importStatus.textContent = `Checking cards in ${selected.name}…`;
    catalog ??= Promise.all([readGzipJson("/Lattice-MTG/collection/catalog.json.gz"), readGzipJson("/Lattice-MTG/data/tokens.json.gz")])
      .then(([snapshot, tokens]) => ({...snapshot, cards: [...snapshot.cards, ...tokens]}))
      .catch(error => { catalog = undefined; throw error; });
    const snapshot = await catalog;
    if (run !== importId) return;
    const hasPrintingIds = input.items.some(item => item.printingId || (item.setCode && item.collectorNumber));
    const printing = hasPrintingIds ? await loadPrintingIndex(input.items).catch(() => null) : null;
    if (run !== importId) return;
    if (collection && hasPrintingIds && !printing) {
      throw new Error("The printing index could not be loaded. Try again.");
    }
    collection = matchCollection(input, snapshot, printing);
    filename = selected.name.replace(/\.csv$/i, "") + "-lattice";
    updateGroups();
    populateFilters(printing);
    resetFilters();
    el("sort-order").value = "";
    if (restoring) restoreCollectionView();
    const {rows, copies} = collection.summary;
    const confirmed = collection.items.reduce((count, item) => count + (item.status === "matched" ? item.quantity : 0), 0);
    el("summary").textContent = `${format.format(confirmed)} confirmed deck copies · ${format.format(copies)} submitted copies · ${format.format(rows)} rows`;
    el("snapshot").textContent = `Oracle snapshot · ${snapshot.snapshot}` +
      (printing ? ` · Printings snapshot · ${printing.snapshot}` : "");
    const verified = collection.items.filter(item => item.printingStatus === "verified").length;
    el("printing-summary").textContent = hasPrintingIds
      ? `${format.format(verified)} of ${format.format(collection.items.filter(item => item.printingId || (item.setCode && item.collectorNumber)).length)} printing rows verified` : "";
    const issues = collection.items.filter(item => item.status === "review").length;
    const tokens = groups.filter(group => group.status === "token").length;
    const notes = [];
    if (issues) notes.push(`${issues} ${issues === 1 ? "row needs" : "rows need"} review.`);
    if (tokens) notes.push(`${tokens} token or emblem ${tokens === 1 ? "name" : "names"} included separately.`);
    if (hasPrintingIds && !printing) notes.push("The printing index could not be loaded. Import again to retry.");
    el("warning").textContent = notes.join(" ");
    el("warning").hidden = !notes.length;
    retrySource = undefined;
    if (!restoring) {
      sessionStatus.textContent = saveCollection(selected.name, csv)
        ? ""
        : "This browser could not save the collection for reloads in this tab.";
    }
    currentSource = {name: selected.name, csv};
    if (!restoring && rememberCollection?.checked) rememberOnDevice();
    importStatus.textContent = `Imported ${selected.name}`;
    el("export-status").textContent = "";
    render();
    el("collection").hidden = false;
  } catch (error) {
    if (run !== importId) return;
    importStatus.classList.add("warning");
    importStatus.textContent = `Could not ${restoring ? "restore" : "import"} ${selected.name}. ${error.message || "Try opening the file again."}`
      + (collection ? " Your previous collection is still loaded." : "");
    retryImport.hidden = false;
  }
}

file.addEventListener("change", () => {
  const selected = file.files[0];
  if (!selected) return;
  file.value = "";
  void importCollection(selected);
});

retryImport.addEventListener("click", () => {
  if (retrySource) void importCollection(retrySource.selected, retrySource.restoring);
});

function download(bytes, suffix, type) {
  const url = URL.createObjectURL(new Blob(Array.isArray(bytes) ? bytes : [bytes], {type}));
  const anchor = node("a");
  anchor.href = url;
  anchor.download = filename + suffix;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const exportsByFormat = {
  txt: ["text/plain;charset=utf-8", exportText],
  md: ["text/markdown;charset=utf-8", exportMarkdown],
  tsv: ["text/tab-separated-values;charset=utf-8", exportTsv],
  "tsv-oracle": ["text/tab-separated-values;charset=utf-8", current => exportTsv(current, {includeOracle: true}), "-oracle.tsv"],
  html: ["text/html;charset=utf-8", exportHtml],
  json: ["application/json", JSON.stringify],
  jsonl: ["application/x-ndjson", exportJsonl],
  yaml: ["application/yaml", exportYaml],
  sqlite: ["application/vnd.sqlite3", async current => exportSQLite(await loadSQLite(), current)],
};
const exportFormat = el("export-format");
const downloadCollection = el("download-collection");
const exportStatus = el("export-status");

exportFormat.addEventListener("change", () => { exportStatus.textContent = ""; });
downloadCollection.addEventListener("click", async () => {
  if (!collection) return;
  const current = collection;
  const formatKey = exportFormat.value;
  const [type, serialize, suffix = "." + formatKey] = exportsByFormat[formatKey];
  const extension = suffix.split(".").at(-1);
  downloadCollection.disabled = true;
  exportFormat.disabled = true;
  exportStatus.textContent = `Preparing .${extension} export…`;
  try {
    const bytes = await serialize(current);
    if (current !== collection) return;
    download(bytes, suffix, type);
    exportStatus.textContent = `.${extension} export ready.`;
  } catch {
    if (current === collection) exportStatus.textContent = `Could not export .${extension}. Try again.`;
  } finally {
    downloadCollection.disabled = false;
    exportFormat.disabled = false;
  }
});
el("filter").addEventListener("input", () => { page = 0; render(); });
filterPanel.addEventListener("change", () => { page = 0; render(); });
filterButton.addEventListener("click", () => {
  const open = filterPanel.hidden;
  filterPanel.hidden = !open;
  filterButton.setAttribute("aria-expanded", String(open));
  if (open) {
    const {candidates, filters} = readFilters();
    updateFilterCounts(candidates, filters);
  }
});
el("sort-order").addEventListener("change", () => { page = 0; render(); });
el("reset-filters").addEventListener("click", () => { resetFilters(); render(); });
el("previous").addEventListener("click", () => { page--; render(); });
el("next").addEventListener("click", () => { page++; render(); });

clearCollection.addEventListener("click", () => {
  importId++;
  collection = undefined;
  retrySource = undefined;
  groups = [];
  cards = undefined;
  el("cards").replaceChildren();
  el("collection").hidden = true;
  retryImport.hidden = true;
  clearCollection.hidden = true;
  file.value = "";
  file.focus();
  importStatus.classList.remove("warning");
  importStatus.textContent = "Collection cleared.";
  sessionStatus.textContent = removeSavedCollection()
    ? ""
    : "This browser could not clear the saved copy for this tab.";
  currentSource = undefined;
  if (rememberCollection) rememberCollection.checked = false;
  rememberOnDevice();
});

let savedForDevice;
if (rememberCollection) {
  try {
    savedForDevice = JSON.parse(localStorage.getItem(deviceKey));
    if (typeof savedForDevice?.name === "string" && typeof savedForDevice.csv === "string") {
      rememberCollection.checked = true;
    } else {
      savedForDevice = undefined;
    }
  } catch {
    // Collection import works when device storage is unavailable.
  }
}

let savedForTab;
try {
  const saved = sessionStorage.getItem(sessionKey);
  if (saved) {
    const {name, csv} = JSON.parse(saved);
    if (typeof name !== "string" || typeof csv !== "string") throw new Error("Invalid saved collection.");
    savedForTab = {name, csv};
  }
} catch {
  removeSavedCollection();
}
const savedCollection = savedForTab ?? savedForDevice;
if (savedCollection) {
  const {name, csv} = savedCollection;
  void importCollection({name, text: () => csv}, true);
}
