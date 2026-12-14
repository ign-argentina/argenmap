import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const entitiesSource = fs.readFileSync("src/js/entities.js", "utf8");

function createMockXmlParser(xmlResponses = {}) {
  const makeNode = (localName, textContent = "", children = [], attributes = {}) => ({
    localName,
    nodeName: localName,
    textContent,
    children,
    innerHTML: "",
    attributes: Object.entries(attributes).map(([name, value]) => ({ name, value })),
    getAttribute: (name) => attributes[name] ?? null,
    getAttributeNS: (_ns, name) => attributes[name] ?? null,
    getElementsByTagName: (tag) => {
      const all = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (tag === "*" || c.localName.toLowerCase() === tag.toLowerCase()) {
            all.push(c);
          }
          walk(c);
        }
      };
      walk({ children });
      return all;
    },
  });

  const buildFromSpec = (spec) => {
    if (spec.parsererror) {
      const errNode = makeNode("parsererror", "XML Parse Error");
      const root = makeNode("html", "", [errNode]);
      return {
        documentElement: root,
        querySelector: (sel) => (sel === "parsererror" ? errNode : null),
        getElementsByTagName: root.getElementsByTagName,
      };
    }

    if (spec.ogcException) {
      const exc = makeNode("ServiceException", spec.ogcException);
      const root = makeNode("ServiceExceptionReport", "", [exc]);
      return {
        documentElement: root,
        querySelector: () => null,
        getElementsByTagName: root.getElementsByTagName,
      };
    }

    if (spec.wmtsLayers) {
      const layerNodes = spec.wmtsLayers.map((lyr) =>
        makeNode("Layer", "", [
          makeNode("Identifier", lyr.name),
          makeNode("Title", lyr.title || lyr.name),
          makeNode("Abstract", lyr.abstract || ""),
        ]),
      );
      const contents = makeNode("Contents", "", layerNodes);
      const svcId = makeNode("ServiceIdentification", "", [
        makeNode("Title", spec.serviceTitle || "WMTS Service"),
        makeNode("Abstract", spec.serviceAbstract || ""),
      ]);
      const root = makeNode("Capabilities", "", [svcId, contents], { version: "1.0.0" });
      return {
        documentElement: root,
        querySelector: () => null,
        getElementsByTagName: root.getElementsByTagName,
      };
    }

    const layerNodes = (spec.layers || []).map((lyr) =>
      makeNode("Layer", "", [
        makeNode("Name", lyr.name),
        makeNode("Title", lyr.title || lyr.name),
        makeNode("Abstract", lyr.abstract || ""),
      ]),
    );
    const rootLayer = makeNode("Layer", "", [
      makeNode("Title", spec.serviceTitle || "Root"),
      ...layerNodes,
    ]);
    const cap = makeNode("Capability", "", [rootLayer]);
    const svc = makeNode("Service", "", [
      makeNode("Title", spec.serviceTitle || "WMS Service"),
      makeNode("Abstract", spec.serviceAbstract || ""),
    ]);
    const root = makeNode("WMS_Capabilities", "", [svc, cap]);
    return {
      documentElement: root,
      querySelector: () => null,
      getElementsByTagName: root.getElementsByTagName,
    };
  };

  return class MockDOMParser {
    parseFromString(str) {
      const spec = xmlResponses[str] || JSON.parse(str);
      return buildFromSpec(spec);
    }
  };
}

function createEntitiesContext({
  fetchImpl,
  xmlResponses = {},
  withUrl = true,
  withTimers = true,
  withAbortController = true,
} = {}) {
  const logs = { info: [], warn: [], error: [] };
  const mockElements = new Map();

  const makeEl = (tag = "div", id = "") => ({
    tagName: tag.toUpperCase(),
    id,
    className: "",
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {},
    innerHTML: "",
    children: [],
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    insertAdjacentHTML() {},
    setAttribute() {},
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  });

  const ctx = vm.createContext({
    console: {
      log: () => {},
      info: (...args) => logs.info.push(args.map(String).join(" ")),
      warn: (...args) => logs.warn.push(args.map(String).join(" ")),
      error: (...args) => logs.error.push(args.map(String).join(" ")),
    },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, text: async () => "{}" })),
    DOMParser: createMockXmlParser(xmlResponses),
    URL: withUrl ? URL : undefined,
    URLSearchParams: withUrl ? URLSearchParams : undefined,
    AbortController: withAbortController ? AbortController : undefined,
    setTimeout: withTimers ? setTimeout : undefined,
    clearTimeout: withTimers ? clearTimeout : undefined,
    document: {
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => mockElements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: makeEl("body", "body"),
    },
    window: {},
    _LEGEND_PARAMS: "",
    _LEGEND_OPTIONS: "",
    ERROR_IMG: "",
    STRINGS: { no_title: "Sin titulo" },
    app: {
      setLayer: () => {},
      layerNameByDomId: {},
      layers: {},
    },
    gestorMenu: null,
    clearSpecialChars: (s) => String(s || "").replace(/[^a-zA-Z0-9_-]/g, ""),
    showImageOnError: () => {},
    adaptToImage: () => {},
  });

  if (withTimers) {
    // Speed up retry backoff inside tests unless specifically testing real timers
    ctx.setTimeout = (fn, ms, ...args) => setTimeout(fn, Math.min(ms, 5), ...args);
  }

  vm.runInContext(
    `${entitiesSource}
    globalThis.exports = {
      normalizeGeoserviceBaseUrl,
      buildCapabilitiesUrl,
      buildLegendGraphicUrl,
      stripLayerPrefix,
      extractOgcExceptionMessage,
      classifyGeoserviceError,
      formatGeoserviceErrorLog,
      fetchCapabilitiesWithRetry,
      clearCapabilitiesCache,
      Capa,
      CapaMapserver,
      Tab,
      LayersInfo,
      LayersInfoWMS,
      LayersInfoWMTS,
      LayerMenuManager,
      ImpresorGrupoHTML,
      ImpresorGroupWMSSelector,
      Menu_UI,
    };`,
    ctx,
  );

  ctx.exports.Menu_UI.prototype.addLayers_combobox = () => {};
  const setGestorMenu = (gm) => {
    ctx.gestorMenu = gm;
    return gm;
  };
  return { ctx, logs, setGestorMenu, ...ctx.exports };
}

function makeMockGestorMenu({ lazy = true } = {}) {
  let layerInfoCounter = 0;
  let totalLayersInfo = 0;
  const lazyCounters = {};
  let menuPrinted = 0;
  let allLoadedMarked = 0;
  const printedSections = [];
  const addedGroups = {};
  const availableLayers = [];

  return {
    items: addedGroups,
    layersDataForWfs: {},
    setLayersInfoTotal(n) {
      totalLayersInfo = n;
    },
    getLazyInitialization: () => lazy,
    getItemsGroupDOM: () => ({ insertAdjacentHTML() {}, appendChild() {} }),
    getLegendImgPath: () => "legends/",
    addItemGroup(group) {
      addedGroups[group.seccion] = group;
    },
    setAvailableLayer(name) {
      availableLayers.push(name);
    },
    setAvailableWmtsLayer() {},
    addLazyInitLayerInfoCounter(sectionId) {
      lazyCounters[sectionId] = (lazyCounters[sectionId] || 0) + 1;
    },
    removeLazyInitLayerInfoCounter(sectionId) {
      lazyCounters[sectionId] = (lazyCounters[sectionId] || 1) - 1;
    },
    finishLazyInitLayerInfo(sectionId) {
      return lazyCounters[sectionId] === 0;
    },
    printOnlySection(section) {
      printedSections.push(section);
    },
    addLayerInfoCounter() {
      layerInfoCounter++;
    },
    finishLayerInfo() {
      return layerInfoCounter === totalLayersInfo;
    },
    printMenu() {
      menuPrinted++;
    },
    markAllLayersAsLoaded() {
      allLoadedMarked++;
    },
    _state: () => ({
      layerInfoCounter,
      lazyCounters,
      menuPrinted,
      allLoadedMarked,
      printedSections,
      addedGroups,
      availableLayers,
    }),
  };
}

// =========================================================================
// 1. URL normalization across both URL API and fallback mode (no global URL)
// =========================================================================
for (const withUrl of [true, false]) {
  const { normalizeGeoserviceBaseUrl, buildCapabilitiesUrl, buildLegendGraphicUrl, Capa, CapaMapserver } =
    createEntitiesContext({ withUrl });

  assert.equal(
    buildCapabilitiesUrl("https://sigam.segemar.gob.ar/geoserver217/IDERA/ows", "wms", "1.3.0"),
    "https://sigam.segemar.gob.ar/geoserver217/IDERA/ows?service=WMS&version=1.3.0&request=GetCapabilities",
    `(/ows must not get /wms appended, withUrl=${withUrl})`,
  );

  assert.equal(
    buildCapabilitiesUrl(
      "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows?SERVICE=WMS&REQUEST=GetCapabilities",
      "wms",
      "1.3.0",
    ),
    "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows?service=WMS&version=1.3.0&request=GetCapabilities",
    `(embedded GetCapabilities params must be stripped before building URL, withUrl=${withUrl})`,
  );

  assert.equal(
    buildCapabilitiesUrl("https://wms.ign.gob.ar/geoserver/defensa-seguridad/wms?", "wms", "1.3.0"),
    "https://wms.ign.gob.ar/geoserver/defensa-seguridad/wms?service=WMS&version=1.3.0&request=GetCapabilities",
    `(trailing ? must not produce ?/wms?, withUrl=${withUrl})`,
  );

  assert.equal(
    buildCapabilitiesUrl("https://geo.ambiente.gob.ar/geoserver/wms", "wms", "1.3.0"),
    "https://geo.ambiente.gob.ar/geoserver/wms?service=WMS&version=1.3.0&request=GetCapabilities",
  );

  assert.equal(
    buildCapabilitiesUrl("https://wms.ign.gob.ar/geoserver/transporte", "wms", "1.3.0"),
    "https://wms.ign.gob.ar/geoserver/transporte/wms?service=WMS&version=1.3.0&request=GetCapabilities",
    `(workspace path without /wms or /ows gets /wms appended, withUrl=${withUrl})`,
  );

  assert.equal(
    buildCapabilitiesUrl("https://sig.energia.gob.ar/wmsenergia?", "wms", "1.3.0"),
    "https://sig.energia.gob.ar/wmsenergia?service=WMS&version=1.3.0&request=GetCapabilities",
  );

  assert.equal(
    buildCapabilitiesUrl(
      "https://aswe.santafe.gov.ar/idesf/publico-wms?service=WMS&request=GetCapabilities",
      "wms",
      "1.3.0",
    ),
    "https://aswe.santafe.gov.ar/idesf/publico-wms?service=WMS&version=1.3.0&request=GetCapabilities",
  );

  assert.equal(
    buildCapabilitiesUrl("https://example.org/cgi-bin/mapserv?map=/srv/test.map", "wms", "1.3.0"),
    "https://example.org/cgi-bin/mapserv?map=/srv/test.map&service=WMS&version=1.3.0&request=GetCapabilities",
    `(custom query params like map= must be preserved, withUrl=${withUrl})`,
  );

  assert.equal(
    buildCapabilitiesUrl("https://wms.ign.gob.ar/geoserver", "wmts", "1.0.0"),
    "https://wms.ign.gob.ar/geoserver/gwc/service/wmts?service=WMTS&version=1.0.0&request=GetCapabilities",
  );

  assert.equal(
    normalizeGeoserviceBaseUrl("https://wms.ign.gob.ar/geoserver/gwc/service/wmts?", "wmts"),
    "https://wms.ign.gob.ar/geoserver/gwc/service/wmts",
  );

  const capaSigvial = new Capa(
    "dnv:Puentes_2025",
    "Puentes",
    "EPSG:4326",
    "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows?SERVICE=WMS&REQUEST=GetCapabilities",
    "wms",
    "1.3.0",
  );
  assert.equal(
    capaSigvial.getHostWMS(),
    "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows",
  );
  assert.equal(
    capaSigvial.getLegendURL(),
    "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows?service=WMS&version=1.3.0&request=GetLegendGraphic&format=image%2Fpng&layer=dnv%3APuentes_2025",
  );

  const capaMapserver = new CapaMapserver(
    "catastro",
    "Catastro",
    "EPSG:4326",
    "https://example.org/cgi-bin/mapserv?map=/srv/test.map",
    "wms",
    "1.3.0",
  );
  assert.equal(
    capaMapserver.getHostWMS(),
    "https://example.org/cgi-bin/mapserv?map=/srv/test.map",
  );

  assert.equal(
    buildLegendGraphicUrl("https://wms.ign.gob.ar/geoserver/defensa-seguridad/wms?", "wms", "1.1.1", "pasos"),
    "https://wms.ign.gob.ar/geoserver/defensa-seguridad/wms?service=WMS&version=1.1.1&request=GetLegendGraphic&format=image%2Fpng&layer=pasos",
  );
}
console.log("  [OK] 1. Normalizacion de URLs OWS (URL y fallback)");

// =========================================================================
// 2. Workspace-prefix fallback in isAllowedLayer, customize_layers & icons
// =========================================================================
{
  const xmlPayload = JSON.stringify({
    serviceTitle: "Defensa y Seguridad",
    layers: [
      {
        name: "pasos_de_fronteras_internacionales",
        title: "Pasos raw",
        abstract: "Abstract raw",
      },
      {
        name: "otra_capa_no_permitida",
        title: "Otra",
      },
    ],
  });

  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => xmlPayload }),
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-demarcacion");
  const info = new LayersInfoWMS(
    "https://wms.ign.gob.ar/geoserver/defensa-seguridad/wms?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "demarcacion",
    10,
    "Demarcación",
    "",
    "application/json",
    "wms",
    { "ign:pasos_de_fronteras_internacionales": "custom-icon.svg" },
    "",
    new ImpresorGrupoHTML(),
  );
  info.setAllowebLayers(["ign:pasos_de_fronteras_internacionales"]);
  info.setCustomizedLayers({
    "ign:pasos_de_fronteras_internacionales": {
      new_title: "Pasos de fronteras internacionales",
      new_abstract: "Descripción personalizada",
      new_keywords: "frontera, pasos",
    },
  });

  await info.get(gm);
  const group = gm.items.demarcacion;
  assert.ok(group, "Group should be created");
  const items = Object.values(group.itemsComposite);
  assert.equal(items.length, 1, "Only allowed layer matched via prefix fallback");
  assert.equal(items[0].nombre, "pasos_de_fronteras_internacionales");
  assert.equal(items[0].titulo, "Pasos de fronteras internacionales");
  assert.equal(items[0].descripcion, "Descripción personalizada");
  assert.deepEqual([...items[0].palabrasClave], ["frontera", "pasos"]);
  assert.equal(items[0].capa.legendURL, "custom-icon.svg");
  assert.ok(
    logs.info.some((m) => m.includes("coincidió sin prefijo")),
    "Logs info message once when prefix fallback is used",
  );
  assert.equal(logs.warn.length, 0, "No missing-layer warning when matched by fallback");
}
console.log("  [OK] 2. Fallback automatico sin prefijo de workspace");

// =========================================================================
// 3. Automatic retry on transient failure (network error & HTTP 503) -> success
// =========================================================================
{
  let calls = 0;
  const xmlPayload = JSON.stringify({
    serviceTitle: "Ambiente",
    layers: [{ name: "areas_protegidas:omec", title: "OMEC" }],
  });

  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        throw new TypeError("Failed to fetch");
      }
      return { ok: true, status: 200, text: async () => xmlPayload };
    },
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-geografia-fisica");
  const info = new LayersInfoWMS(
    "https://geo.ambiente.gob.ar/geoserver/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "geografia-fisica",
    10,
    "Ambiente",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  info.setAllowebLayers(["areas_protegidas:omec"]);

  await info.get(gm);
  assert.equal(calls, 2, "Should retry once after network failure");
  assert.equal(Object.keys(gm.items["geografia-fisica"].itemsComposite).length, 1);
  assert.ok(
    logs.warn.some((m) => m.includes("intento 1/2") && m.includes("Reintentando")),
    "Logs clear warning on retry",
  );
  assert.equal(logs.error.length, 0);
}
console.log("  [OK] 3. Reintento automatico tras fallo transitorio");

// =========================================================================
// 4. Definitive failure after retry:
//    - Caso B: Service WITH allowed_layers/customize_layers -> logs error + loads fallback
//    - Caso C: Service WITHOUT allowed_layers/customize_layers -> logs error, _executed=false, counters finish
// =========================================================================
{
  let calls = 0;
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      calls++;
      return { ok: false, status: 503, statusText: "Service Unavailable", text: async () => "" };
    },
  });

  // Caso B: Servicio con allowed_layers (ej. sigvial/segemar) en modo no-lazy
  const gmWithConfig = setGestorMenu(makeMockGestorMenu({ lazy: false }));
  gmWithConfig.setLayersInfoTotal(1);

  const infoWithConfig = new LayersInfoWMS(
    "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows?SERVICE=WMS&REQUEST=GetCapabilities",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "transporte",
    10,
    "Vialidad Nacional",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  infoWithConfig.setAllowebLayers(["dnv:Puentes_2025"]);
  infoWithConfig.setCustomizedLayers({
    "dnv:Puentes_2025": {
      new_title: "Puente",
      new_abstract: "Puentes de red vial",
      new_keywords: "puente, vialidad",
    },
  });

  await infoWithConfig.get(gmWithConfig);
  assert.equal(calls, 2, "HTTP 503 should retry once (2 total attempts)");
  assert.equal(infoWithConfig._executed, true, "Service loaded via config fallback stays executed");
  assert.equal(gmWithConfig._state().menuPrinted, 1, "Non-lazy printMenu fires after fallback");
  assert.equal(gmWithConfig._state().allLoadedMarked, 1);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /Vialidad Nacional/);
  assert.match(logs.error[0], /transporte/);
  assert.match(logs.error[0], /dnv:Puentes_2025/);
  assert.match(logs.error[0], /tras 2 intento\(s\)/);
  assert.match(logs.error[0], /HTTP 503/);
  assert.ok(
    logs.warn.some((m) => m.includes("se cargaron por fallback") && m.includes("dnv:Puentes_2025")),
    "Logs fallback warning when loading declared layers after GetCapabilities failure",
  );
  const fallbackItems = Object.values(gmWithConfig.items.transporte.itemsComposite);
  assert.equal(fallbackItems.length, 1);
  assert.equal(fallbackItems[0].capa.nombre, "dnv:Puentes_2025");
  assert.equal(fallbackItems[0].titulo, "Puente");
  assert.equal(
    fallbackItems[0].capa.getHostWMS(),
    "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows",
  );
}
{
  // Caso C: Servicio SIN allowed_layers ni customize_layers en modo no-lazy
  let calls = 0;
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      calls++;
      return { ok: false, status: 503, statusText: "Service Unavailable", text: async () => "" };
    },
  });

  const gmNoConfig = setGestorMenu(makeMockGestorMenu({ lazy: false }));
  gmNoConfig.setLayersInfoTotal(1);

  const infoNoConfig = new LayersInfoWMS(
    "https://sigam.segemar.gov.ar/geoserver217/ows",
    "wms",
    "1.3.0",
    new Tab({ id: "Organismos", content: "Organismos" }),
    "organismos-segemar",
    9999,
    "SEGEMAR Organismos",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );

  await infoNoConfig.get(gmNoConfig);
  assert.equal(calls, 2);
  assert.equal(infoNoConfig._executed, false, "Service without configured layers resets _executed");
  assert.equal(gmNoConfig.items["organismos-segemar"], undefined, "No fake layers created");
  assert.equal(gmNoConfig._state().menuPrinted, 1, "Non-lazy printMenu fires even after failure");
  assert.equal(gmNoConfig._state().allLoadedMarked, 1);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /SEGEMAR Organismos/);
  assert.match(logs.error[0], /todas las capas del servicio/);
}
console.log("  [OK] 4. Mensaje claro, fallback con capas declaradas y cierre de contadores sin capas");

// =========================================================================
// 5. Non-retryable HTTP 404 (1 attempt only)
// =========================================================================
{
  let calls = 0;
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      calls++;
      return { ok: false, status: 404, statusText: "Not Found", text: async () => "" };
    },
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-sec404");
  const info = new LayersInfoWMS(
    "https://example.org/geoserver/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "sec404",
    10,
    "Servicio 404",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  await info.get(gm);
  assert.equal(calls, 1, "HTTP 404 must not retry");
  assert.match(logs.error[0], /HTTP 404/);
  assert.deepEqual([...gm._state().printedSections], ["sec404"]);
}
console.log("  [OK] 5. Sin reintentos innecesarios en HTTP 404");

// =========================================================================
// 6. Timeout via AbortController
// =========================================================================
{
  let calls = 0;
  const { fetchCapabilitiesWithRetry, clearCapabilitiesCache } = createEntitiesContext({
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        calls++;
        init.signal.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  clearCapabilitiesCache();
  await assert.rejects(
    () =>
      fetchCapabilitiesWithRetry("https://slow.example.org/wms?service=WMS&request=GetCapabilities", {
        maxRetries: 1,
        retryDelayMs: 1,
        timeoutMs: 10,
        useCache: false,
        context: { service: "wms", name: "Servicio Lento", section: "lento" },
      }),
    (err) => err.classified?.code === "TIMEOUT" && err.attempts === 2,
  );
  assert.equal(calls, 2);
}
console.log("  [OK] 6. Manejo de timeout con AbortController y reintento");

// =========================================================================
// 7. OGC ServiceExceptionReport detection in HTTP 200 response
// =========================================================================
{
  const ogcXml = JSON.stringify({
    ogcException: "LayerNotDefined: Could not find layer foo:bar",
  });
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => ogcXml }),
  });
  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-ogc");
  const info = new LayersInfoWMS(
    "https://example.org/geoserver/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "ogc",
    10,
    "Servicio OGC",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  await info.get(gm);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /Excepción OGC del servidor: LayerNotDefined/);
}
console.log("  [OK] 7. Deteccion de ServiceExceptionReport OGC en HTTP 200");

// =========================================================================
// 8. Request deduplication/cache + no caching on failures
// =========================================================================
{
  let calls = 0;
  const xmlPayload = JSON.stringify({
    serviceTitle: "Ambiente",
    layers: [
      { name: "areas_protegidas:omec", title: "OMEC" },
      { name: "indicadoresyestadistica:estaciones_meteorologicas", title: "Estaciones" },
    ],
  });

  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      calls++;
      return { ok: true, status: 200, text: async () => xmlPayload };
    },
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-sec1");
  gm.addLazyInitLayerInfoCounter("lista-sec2");

  const info1 = new LayersInfoWMS(
    "https://geo.ambiente.gob.ar/geoserver/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "sec1",
    10,
    "Ambiente 1",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  info1.setAllowebLayers(["areas_protegidas:omec"]);

  const info2 = new LayersInfoWMS(
    "https://geo.ambiente.gob.ar/geoserver/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "sec2",
    20,
    "Ambiente 2",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  info2.setAllowebLayers(["indicadoresyestadistica:estaciones_meteorologicas"]);

  await Promise.all([info1.get(gm), info2.get(gm)]);
  assert.equal(calls, 1, "Two sections sharing normalized GetCapabilities URL should fetch once");
  assert.equal(Object.keys(gm.items.sec1.itemsComposite).length, 1);
  assert.equal(Object.keys(gm.items.sec2.itemsComposite).length, 1);
}

{
  let calls = 0;
  const xmlPayload = JSON.stringify({
    serviceTitle: "Recovered",
    layers: [{ name: "capa_ok", title: "Capa OK" }],
  });
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      calls++;
      if (calls <= 2) {
        throw new TypeError("Failed to fetch");
      }
      return { ok: true, status: 200, text: async () => xmlPayload };
    },
  });
  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-retry");
  const info = new LayersInfoWMS(
    "https://recover.example.org/geoserver/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "retry",
    10,
    "Recoverable",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  await info.get(gm);
  assert.equal(calls, 2);
  assert.equal(info._executed, false);

  gm.addLazyInitLayerInfoCounter("lista-retry");
  await info.get(gm);
  assert.equal(calls, 3, "Failed request must not be cached so later retry runs");
  assert.equal(Object.keys(gm.items.retry.itemsComposite).length, 1);
}
console.log("  [OK] 8. Deduplicacion/cache de GetCapabilities y reintento posterior tras fallo");

// =========================================================================
// 9. Caso A: Configured allowed_layers missing from 200 OK GetCapabilities (e.g. Advertised=false)
//    -> warns clearly AND creates the layer via config fallback
// =========================================================================
{
  const xmlPayload = JSON.stringify({
    serviceTitle: "Ambiente",
    layers: [{ name: "bosques:otbn_nacional", title: "OTBN" }],
  });
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => xmlPayload }),
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-otros-biota");
  const info = new LayersInfoWMS(
    "https://geo.ambiente.gob.ar/geoserver/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "otros-biota",
    10,
    "Biota",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  info.setAllowebLayers(["bosque_nativo:cobertura_bn"]);
  info.setCustomizedLayers({
    "bosque_nativo:cobertura_bn": {
      new_title: "Área de vegetación natural arbórea cerrada",
      new_abstract: "Área de vegetación natural cubierta por bosque cerrado.",
      new_keywords: "Bosque, vegetación natural, vegetación nativa",
    },
  });

  await info.get(gm);
  assert.equal(logs.warn.length, 1);
  assert.match(logs.warn[0], /bosque_nativo:cobertura_bn/);
  assert.match(logs.warn[0], /otros-biota/);
  assert.match(logs.warn[0], /fallback|Advertised=false/);

  const items = Object.values(gm.items["otros-biota"].itemsComposite);
  assert.equal(items.length, 1, "Unadvertised layer must be created via config fallback");
  assert.equal(items[0].capa.nombre, "bosque_nativo:cobertura_bn");
  assert.equal(items[0].titulo, "Área de vegetación natural arbórea cerrada");
  assert.equal(items[0].descripcion, "Área de vegetación natural cubierta por bosque cerrado.");
  assert.deepEqual([...items[0].palabrasClave], [
    "Bosque",
    "vegetación natural",
    "vegetación nativa",
  ]);
  assert.equal(items[0].capa.getHostWMS(), "https://geo.ambiente.gob.ar/geoserver/wms");
}
console.log("  [OK] 9. Fallback desde configuracion y advertencia cuando capa no figura en GetCapabilities");

// =========================================================================
// 10. Combobox (_parseRequest_without_print) and WMTS (_parseRequest)
// =========================================================================
{
  const wmtsXml = JSON.stringify({
    serviceTitle: "IGN WMTS",
    wmtsLayers: [{ name: "capabaseargenmap", title: "Argenmap" }],
  });
  let requestedUrl = "";
  const { LayersInfoWMTS, Tab, ImpresorGrupoHTML, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async (url) => {
      requestedUrl = url;
      return { ok: true, status: 200, text: async () => wmtsXml };
    },
  });
  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-wmts-sec");
  const wmts = new LayersInfoWMTS(
    "https://wms.ign.gob.ar/geoserver/gwc/service/wmts?",
    "wmts",
    "1.0.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "wmts-sec",
    10,
    "IGN WMTS",
    "",
    "application/json",
    "wmts",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  wmts.setAllowebLayers(["ign:capabaseargenmap"]);
  await wmts.get(gm);
  assert.equal(
    requestedUrl,
    "https://wms.ign.gob.ar/geoserver/gwc/service/wmts?service=WMTS&version=1.0.0&request=GetCapabilities",
  );
  assert.equal(Object.keys(gm.items["wmts-sec"].itemsComposite).length, 1);
  assert.equal(logs.error.length, 0);
}
{
  let calls = 0;
  const comboXml = JSON.stringify({
    serviceTitle: "Vialidad",
    layers: [{ name: "Puentes_2025", title: "Puentes" }],
  });
  const { LayersInfoWMS, Tab, ImpresorGroupWMSSelector, logs, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return { ok: false, status: 502, statusText: "Bad Gateway", text: async () => "" };
      }
      return { ok: true, status: 200, text: async () => comboXml };
    },
  });
  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-combo-vial");
  const comboInfo = new LayersInfoWMS(
    "https://sigvial.vialidad.gob.ar/geoserver/dnv/ows?SERVICE=WMS&REQUEST=GetCapabilities",
    "wms",
    "1.3.0",
    new Tab({ id: "Organismos", content: "Organismos", list_type: "combobox" }),
    "combo-vial",
    10,
    "Vialidad",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGroupWMSSelector(),
  );
  comboInfo.setAllowebLayers(["dnv:Puentes_2025"]);
  await comboInfo.get_without_print(gm);
  assert.equal(calls, 2, "Combobox _parseRequest_without_print retries on 502");
  assert.equal(Object.keys(gm.items["combo-vial"].itemsComposite).length, 1);
  assert.equal(logs.error.length, 0);
}
console.log("  [OK] 10. Soporte WMTS y Combobox con normalizacion, fallback y reintento");

console.log("\nTodos los escenarios de test-geoservice-loading pasaron exitosamente!");
