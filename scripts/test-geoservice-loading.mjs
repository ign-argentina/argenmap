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
  imageImpl,
  xmlResponses = {},
  withUrl = true,
  withTimers = true,
  withAbortController = true,
} = {}) {
  const logs = { info: [], warn: [], error: [] };
  const userMessages = [];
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
    UserMessage: class MockUserMessage {
      constructor(message, isTemporary = true, type = "information", options = {}) {
        userMessages.push({ message, isTemporary, type, options });
      }
    },
    Image: imageImpl,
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
      GEOSERVICE_CAPABILITIES_TIMEOUT_MS,
      GEOSERVICE_LAYER_PROBE_TIMEOUT_MS,
      normalizeGeoserviceBaseUrl,
      buildCapabilitiesUrl,
      buildLegendGraphicUrl,
      buildGetMapProbeUrl,
      probeWmsLayerAvailability,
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
  return { ctx, logs, userMessages, mockElements, setGestorMenu, ...ctx.exports };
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
      if (!addedGroups[group.seccion]) {
        addedGroups[group.seccion] = group;
        return;
      }
      const existingGroup = addedGroups[group.seccion];
      const offset = Object.keys(existingGroup.itemsComposite).length + 1;
      for (const key of Object.keys(group.itemsComposite)) {
        const item = group.itemsComposite[key];
        item.seccion += offset;
        existingGroup.setItem(item);
      }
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
//    - Caso B: Service WITH allowed_layers/customize_layers where GetMap probes also fail -> NO fallback layers, notifies user, resets _executed
//    - Caso C: Service WITHOUT allowed_layers/customize_layers -> logs error, notifies user, _executed=false, counters finish
// =========================================================================
{
  let capCalls = 0;
  let probeCalls = 0;
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: async (url) => {
      if (url.includes("request=GetMap")) {
        probeCalls++;
      } else {
        capCalls++;
      }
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
  assert.equal(capCalls, 2, "HTTP 503 GetCapabilities should retry once (2 total attempts)");
  assert.equal(probeCalls, 1, "Fallback probe checks configured layer via GetMap");
  assert.equal(infoWithConfig._executed, false, "Failed service resets _executed when GetMap probes also fail");
  assert.equal(gmWithConfig.items.transporte, undefined, "No fallback layers created when GetMap fails");
  assert.deepEqual(gmWithConfig._state().availableLayers, [], "Unavailable layers must not enter availableLayers");
  assert.equal(gmWithConfig._state().menuPrinted, 1, "Non-lazy printMenu fires after failure");
  assert.equal(gmWithConfig._state().allLoadedMarked, 1);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /Vialidad Nacional/);
  assert.match(logs.error[0], /transporte/);
  assert.match(logs.error[0], /dnv:Puentes_2025/);
  assert.match(logs.error[0], /tras 2 intento\(s\)/);
  assert.match(logs.error[0], /HTTP 503/);
  assert.equal(userMessages.length, 1, "Notifies user when service and probes fail");
  assert.equal(userMessages[0].type, "error");
  assert.match(userMessages[0].message, /Vialidad Nacional/);
  assert.match(userMessages[0].message, /No hubo respuesta|no están disponibles/i);
}
{
  // Caso C: Servicio SIN allowed_layers ni customize_layers en modo no-lazy
  let calls = 0;
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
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
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "error");
  assert.match(userMessages[0].message, /SEGEMAR Organismos/);
}
console.log("  [OK] 4. Sin capas fallback tras fallo definitivo, aviso al usuario y cierre de contadores");

// =========================================================================
// 5. Non-retryable HTTP 404 (1 attempt only) + user notification
// =========================================================================
{
  let calls = 0;
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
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
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "error");
  assert.match(userMessages[0].message, /Servicio 404/);
}
console.log("  [OK] 5. Sin reintentos innecesarios en HTTP 404 y aviso al usuario");

// =========================================================================
// 6. Timeout via AbortController (15s default, no double wait on timeout, user notice)
// =========================================================================
{
  let capCalls = 0;
  let probeCalls = 0;
  const {
    GEOSERVICE_CAPABILITIES_TIMEOUT_MS,
    GEOSERVICE_LAYER_PROBE_TIMEOUT_MS,
    fetchCapabilitiesWithRetry,
    clearCapabilitiesCache,
    LayersInfoWMS,
    Tab,
    ImpresorGrupoHTML,
    userMessages,
    setGestorMenu,
  } = createEntitiesContext({
    fetchImpl: (url, init) =>
      new Promise((_resolve, reject) => {
        if (url.includes("request=GetMap")) {
          probeCalls++;
        } else {
          capCalls++;
        }
        init.signal.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  assert.equal(
    GEOSERVICE_CAPABILITIES_TIMEOUT_MS,
    15000,
    "Default geoservice capabilities timeout should be 15 seconds",
  );
  assert.equal(
    GEOSERVICE_LAYER_PROBE_TIMEOUT_MS,
    15000,
    "Per-layer GetMap probe timeout should be 15 seconds",
  );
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
    (err) => err.classified?.code === "TIMEOUT" && err.attempts === 1,
  );
  assert.equal(capCalls, 1, "Timeout should not retry so it waits 15s total, not 30s");

  // LayersInfoWMS con allowed_layers (ej. sig.energia.gob.ar) donde tanto GetCapabilities como GetMap hacen timeout
  capCalls = 0;
  probeCalls = 0;
  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-industria-servicios");
  const energia = new LayersInfoWMS(
    "https://sig.energia.gob.ar/wmsenergia?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "industria-servicios",
    10,
    "Industria y Servicios",
    "",
    "text/html",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  energia.setAllowebLayers(["planosbase_concesiones_explotacion", "visor_centrales_unificacion"]);
  await energia.get(gm);
  assert.equal(capCalls, 1);
  assert.equal(probeCalls, 2);
  assert.equal(energia._executed, false);
  assert.equal(gm.items["industria-servicios"], undefined, "Timed out layers must not appear in menu");
  assert.deepEqual(gm._state().availableLayers, []);
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "error");
  assert.match(userMessages[0].message, /No hubo respuesta del servicio/);
  assert.match(userMessages[0].message, /sig\.energia\.gob\.ar/);
}
console.log("  [OK] 6. Timeout de 15s con AbortController, sin capas fantasma y aviso al usuario");

// =========================================================================
// 7. OGC ServiceExceptionReport detection in HTTP 200 response
// =========================================================================
{
  const ogcXml = JSON.stringify({
    ogcException: "LayerNotDefined: Could not find layer foo:bar",
  });
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: async (url) => {
      if (url.includes("request=GetMap")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/vnd.ogc.se_xml; charset=UTF-8" },
          text: async () => "<ServiceExceptionReport><ServiceException>LayerNotDefined</ServiceException></ServiceExceptionReport>",
        };
      }
      return { ok: true, status: 200, text: async () => ogcXml };
    },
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
  info.setAllowebLayers(["foo:bar"]);
  await info.get(gm);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /Excepción OGC del servidor: LayerNotDefined/);
  assert.equal(gm.items.ogc, undefined, "OGC exception must not inject fallback layers");
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "error");
}
console.log("  [OK] 7. Deteccion de ServiceExceptionReport OGC en HTTP 200 y aviso al usuario");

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
// 9. Configured allowed_layers missing from 200 OK GetCapabilities
//    -> probes via GetMap: keeps working (Advertised=false) layers, excludes broken ones & notifies user
// =========================================================================
{
  const xmlPayload = JSON.stringify({
    serviceTitle: "Ambiente",
    layers: [{ name: "bosques:otbn_nacional", title: "OTBN" }],
  });
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: async (url) => {
      if (url.includes("request=GetMap")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/vnd.ogc.se_xml; charset=UTF-8" },
          text: async () => "<ServiceExceptionReport><ServiceException>LayerNotDefined</ServiceException></ServiceExceptionReport>",
        };
      }
      return { ok: true, status: 200, text: async () => xmlPayload };
    },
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
  info.setAllowebLayers(["bosques:otbn_nacional", "bosque_nativo:cobertura_bn"]);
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
  assert.match(logs.warn[0], /no se incluirán en la lista/);

  const items = Object.values(gm.items["otros-biota"].itemsComposite);
  assert.equal(items.length, 1, "Only layers present in GetCapabilities or verified by GetMap should appear");
  assert.equal(items[0].capa.nombre, "bosques:otbn_nacional");
  assert.deepEqual(gm._state().availableLayers, ["bosques:otbn_nacional"]);

  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "warning");
  assert.match(userMessages[0].message, /Área de vegetación natural arbórea cerrada/);
  assert.match(userMessages[0].message, /no está disponible/);
}
{
  // Subcaso: capa Advertised=false que no figura en GetCapabilities pero responde image/png en GetMap
  const xmlPayload = JSON.stringify({
    serviceTitle: "Ambiente",
    layers: [{ name: "bosques:otbn_nacional", title: "OTBN" }],
  });
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: async (url) => {
      if (url.includes("request=GetMap") && url.includes("cobertura_bn")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "image/png" },
          text: async () => "",
        };
      }
      return { ok: true, status: 200, text: async () => xmlPayload };
    },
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
  info.setAllowebLayers(["bosques:otbn_nacional", "bosque_nativo:cobertura_bn"]);
  info.setCustomizedLayers({
    "bosque_nativo:cobertura_bn": {
      new_title: "Área de vegetación natural arbórea cerrada",
      new_abstract: "Área de vegetación natural cubierta por bosque cerrado.",
      new_keywords: "Bosque, vegetación natural",
    },
  });

  await info.get(gm);
  const items = Object.values(gm.items["otros-biota"].itemsComposite);
  assert.equal(items.length, 2, "Unadvertised layer verified by GetMap is loaded");
  assert.ok(logs.info.some((m) => m.includes("verificaron y cargaron por GetMap")));
  assert.equal(userMessages.length, 0);
}
{
  // Caso donde ninguna de las capas configuradas está presente en GetCapabilities ni funciona en GetMap
  const xmlPayload = JSON.stringify({
    serviceTitle: "Energía",
    layers: [{ name: "otra_capa", title: "Otra" }],
  });
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: async (url) => {
      if (url.includes("request=GetMap")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/vnd.ogc.se_xml; charset=UTF-8" },
          text: async () => "<ServiceExceptionReport/>",
        };
      }
      return { ok: true, status: 200, text: async () => xmlPayload };
    },
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: false }));
  gm.setLayersInfoTotal(1);
  const info = new LayersInfoWMS(
    "https://sig.energia.gob.ar/wmsenergia?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "energia-vacia",
    10,
    "Energía",
    "",
    "text/html",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  info.setAllowebLayers(["pozos_noconvencionales_shale", "pozos_noconvencionales_tight"]);

  await info.get(gm);
  assert.equal(gm.items["energia-vacia"], undefined, "No empty group or fake layers created");
  assert.deepEqual(gm._state().availableLayers, []);
  assert.equal(gm._state().menuPrinted, 1);
  assert.equal(logs.warn.length, 1);
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "warning");
  assert.match(userMessages[0].message, /no están disponibles/);
}
console.log("  [OK] 9. Capas ausentes en GetCapabilities verificadas por GetMap y notificadas al usuario");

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
  // WMTS failure with allowed_layers must not create fallback layers and must notify user
  const { LayersInfoWMTS, Tab, ImpresorGrupoHTML, logs, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => ({ ok: false, status: 500, statusText: "Server Error", text: async () => "" }),
  });
  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-wmts-fail");
  const wmtsFail = new LayersInfoWMTS(
    "https://wms.ign.gob.ar/geoserver/gwc/service/wmts?",
    "wmts",
    "1.0.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "wmts-fail",
    10,
    "WMTS Caído",
    "",
    "application/json",
    "wmts",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  wmtsFail.setAllowebLayers(["ign:capabaseargenmap"]);
  await wmtsFail.get(gm);
  assert.equal(wmtsFail._executed, false);
  assert.equal(gm.items["wmts-fail"], undefined);
  assert.equal(logs.error.length, 1);
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "error");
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
{
  // Combobox failure clears loading spinner and notifies user
  const { LayersInfoWMS, Tab, ImpresorGroupWMSSelector, mockElements, userMessages, setGestorMenu } =
    createEntitiesContext({
      fetchImpl: async () => {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        throw err;
      },
    });
  mockElements.set("NEW-wms-combo-list", { innerHTML: '<div class="loading"></div>' });
  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-organismos-secretaria-energia");
  const comboFail = new LayersInfoWMS(
    "https://sig.energia.gob.ar/wmsenergia?",
    "wms",
    "1.3.0",
    new Tab({ id: "Organismos", content: "Organismos", list_type: "combobox" }),
    "organismos-secretaria-energia",
    9999,
    "Secretaría de Energía",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGroupWMSSelector(),
  );
  await comboFail.get_without_print(gm);
  assert.equal(comboFail._executed, false);
  assert.equal(mockElements.get("NEW-wms-combo-list").innerHTML, "");
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "error");
  assert.match(userMessages[0].message, /Secretaría de Energía/);
  assert.match(userMessages[0].message, /sig\.energia\.gob\.ar/);
}
console.log("  [OK] 10. Soporte WMTS y Combobox con normalizacion, fallo limpio y aviso al usuario");

// =========================================================================
// 11. Progressive rendering in multi-service section (e.g. industria-servicios + sig.energia.gob.ar)
// =========================================================================
{
  let resolveSlowEnergia;
  const slowEnergiaPromise = new Promise((resolve) => {
    resolveSlowEnergia = resolve;
  });

  const ignXml = JSON.stringify({
    serviceTitle: "IGN Industria",
    layers: [{ name: "planta_potabilizadora_de_agua", title: "Planta potabilizadora de agua" }],
  });
  const energiaPartialXml = JSON.stringify({
    serviceTitle: "Energía",
    layers: [{ name: "visor_centrales_unificacion", title: "Central eléctrica" }],
  });

  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: (url) => {
      if (url.includes("wms.ign.gob.ar")) {
        return Promise.resolve({ ok: true, status: 200, text: async () => ignXml });
      }
      if (url.includes("request=GetMap")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => "application/vnd.ogc.se_xml; charset=UTF-8" },
          text: async () => "<ServiceExceptionReport/>",
        });
      }
      return slowEnergiaPromise;
    },
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-industria-servicios");
  gm.addLazyInitLayerInfoCounter("lista-industria-servicios");

  const ignInfo = new LayersInfoWMS(
    "https://wms.ign.gob.ar/geoserver/industria-servicios/wms?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "industria-servicios",
    10,
    "Industria y Servicios",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  ignInfo.setAllowebLayers(["planta_potabilizadora_de_agua"]);

  const energiaInfo = new LayersInfoWMS(
    "https://sig.energia.gob.ar/wmsenergia?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "industria-servicios",
    10,
    "Industria y Servicios",
    "",
    "text/html",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  energiaInfo.setAllowebLayers(["visor_centrales_unificacion", "planosbase_concesiones_explotacion"]);

  const ignPromise = ignInfo.get(gm);
  const energiaPromise = energiaInfo.get(gm);

  // Al resolver IGN, sus capas deben renderizarse de inmediato sin esperar a sig.energia.gob.ar
  await ignPromise;
  assert.deepEqual(
    gm._state().printedSections,
    ["industria-servicios"],
    "Fast service layers must render progressively before slow service finishes",
  );
  assert.equal(Object.keys(gm.items["industria-servicios"].itemsComposite).length, 1);
  assert.equal(gm._state().lazyCounters["lista-industria-servicios"], 1);

  // Luego responde sig.energia.gob.ar con 1 capa disponible y 1 ausente
  resolveSlowEnergia({ ok: true, status: 200, text: async () => energiaPartialXml });
  await energiaPromise;

  assert.ok(
    gm._state().printedSections.length >= 2,
    "Section re-renders progressively when slow service finishes",
  );
  const loadedNames = Object.values(gm.items["industria-servicios"].itemsComposite).map(
    (item) => item.capa.nombre,
  );
  assert.deepEqual(loadedNames.sort(), [
    "planta_potabilizadora_de_agua",
    "visor_centrales_unificacion",
  ]);
  assert.equal(gm._state().lazyCounters["lista-industria-servicios"], 0);
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "warning");
  assert.match(userMessages[0].message, /planosbase_concesiones_explotacion/);
}
{
  // Caso B de carga progresiva: el servicio lento nunca responde (timeout)
  let rejectSlowEnergia;
  const slowEnergiaPromise = new Promise((_resolve, reject) => {
    rejectSlowEnergia = reject;
  });

  const ignXml = JSON.stringify({
    serviceTitle: "IGN Industria",
    layers: [{ name: "planta_potabilizadora_de_agua", title: "Planta potabilizadora de agua" }],
  });

  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: (url) => {
      if (url.includes("wms.ign.gob.ar")) {
        return Promise.resolve({ ok: true, status: 200, text: async () => ignXml });
      }
      if (url.includes("request=GetMap")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => "application/vnd.ogc.se_xml; charset=UTF-8" },
          text: async () => "<ServiceExceptionReport/>",
        });
      }
      return slowEnergiaPromise;
    },
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-industria-servicios");
  gm.addLazyInitLayerInfoCounter("lista-industria-servicios");

  const ignInfo = new LayersInfoWMS(
    "https://wms.ign.gob.ar/geoserver/industria-servicios/wms?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "industria-servicios",
    10,
    "Industria y Servicios",
    "",
    "application/json",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  ignInfo.setAllowebLayers(["planta_potabilizadora_de_agua"]);

  const energiaInfo = new LayersInfoWMS(
    "https://sig.energia.gob.ar/wmsenergia?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "industria-servicios",
    10,
    "Industria y Servicios",
    "",
    "text/html",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  energiaInfo.setAllowebLayers(["visor_centrales_unificacion", "planosbase_concesiones_explotacion"]);

  const ignPromise = ignInfo.get(gm);
  const energiaPromise = energiaInfo.get(gm);

  await ignPromise;
  assert.equal(Object.keys(gm.items["industria-servicios"].itemsComposite).length, 1);

  const timeoutErr = new Error("The operation was aborted");
  timeoutErr.name = "AbortError";
  rejectSlowEnergia(timeoutErr);
  await energiaPromise;

  const loadedNames = Object.values(gm.items["industria-servicios"].itemsComposite).map(
    (item) => item.capa.nombre,
  );
  assert.deepEqual(loadedNames, ["planta_potabilizadora_de_agua"]);
  assert.equal(gm._state().lazyCounters["lista-industria-servicios"], 0);
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "error");
  assert.match(userMessages[0].message, /No hubo respuesta del servicio/);
  assert.match(userMessages[0].message, /sig\.energia\.gob\.ar/);
}
console.log("  [OK] 11. Carga progresiva en seccion multi-servicio ante servicio lento o sin respuesta");

// =========================================================================
// 12. Verificacion capa por capa (GetMap) cuando falla GetCapabilities
//     (ej. sig.energia.gob.ar: 3 funcionan, 1 devuelve ServiceException XML)
// =========================================================================
{
  let resolveSlowLayer;
  const slowLayerPromise = new Promise((resolve) => {
    resolveSlowLayer = resolve;
  });

  const {
    buildGetMapProbeUrl,
    LayersInfoWMS,
    Tab,
    ImpresorGrupoHTML,
    logs,
    userMessages,
    setGestorMenu,
  } = createEntitiesContext({
    fetchImpl: (url) => {
      if (url.includes("request=GetCapabilities")) {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        return Promise.reject(err);
      }
      if (url.includes("layers=pozos_noconvencionales_shale")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => "application/vnd.ogc.se_xml; charset=UTF-8" },
          text: async () => "<ServiceExceptionReport><ServiceException>msDrawMap(): failed</ServiceException></ServiceExceptionReport>",
        });
      }
      if (url.includes("layers=enargas_visor_gasoductos_transporte")) {
        return slowLayerPromise;
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => "image/png" },
        text: async () => "",
      });
    },
  });

  assert.equal(
    buildGetMapProbeUrl("https://sig.energia.gob.ar/wmsenergia?", "wms", "1.3.0", "visor_centrales_unificacion"),
    "https://sig.energia.gob.ar/wmsenergia?service=WMS&version=1.3.0&request=GetMap&layers=visor_centrales_unificacion&styles=&format=image%2Fpng&transparent=true&crs=EPSG%3A3857&bbox=-7500000,-4500000,-6500000,-3500000&width=64&height=64",
  );

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-industria-servicios");

  const energia = new LayersInfoWMS(
    "https://sig.energia.gob.ar/wmsenergia?",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "industria-servicios",
    10,
    "Industria y Servicios",
    "",
    "text/html",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  energia.setAllowebLayers([
    "visor_centrales_unificacion",
    "planosbase_ductos",
    "pozos_noconvencionales_shale",
    "enargas_visor_gasoductos_transporte",
  ]);
  energia.setCustomizedLayers({
    visor_centrales_unificacion: { new_title: "Central eléctrica" },
    planosbase_ductos: { new_title: "Ducto de hidrocarburos y agua" },
    pozos_noconvencionales_shale: { new_title: "Pozo de hidrocarburos Shale (RES.319/93)" },
    enargas_visor_gasoductos_transporte: { new_title: "Ducto de gas troncales" },
  });

  const loadPromise = energia.get(gm);

  // Dar oportunidad al event loop para que resuelvan las 2 capas rápidas antes de la lenta
  await new Promise((r) => setTimeout(r, 20));
  const midLoaded = Object.values(gm.items["industria-servicios"].itemsComposite).map(
    (item) => item.capa.nombre,
  );
  assert.deepEqual(
    midLoaded.sort(),
    ["planosbase_ductos", "visor_centrales_unificacion"],
    "Fast layers appear progressively before slow layer finishes",
  );
  assert.ok(
    gm._state().printedSections.length >= 2,
    "printOnlySection is called progressively as each fast layer responds",
  );

  // Resolver la capa lenta con image/png
  resolveSlowLayer({
    ok: true,
    status: 200,
    headers: { get: () => "image/png" },
    text: async () => "",
  });
  await loadPromise;

  const finalLoaded = Object.values(gm.items["industria-servicios"].itemsComposite).map(
    (item) => item.capa.nombre,
  );
  assert.deepEqual(finalLoaded.sort(), [
    "enargas_visor_gasoductos_transporte",
    "planosbase_ductos",
    "visor_centrales_unificacion",
  ]);
  assert.ok(!gm._state().availableLayers.includes("pozos_noconvencionales_shale"));
  assert.equal(energia._executed, true, "Service with verified working layers stays executed");
  assert.equal(gm._state().lazyCounters["lista-industria-servicios"], 0);
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "warning");
  assert.match(userMessages[0].message, /Pozo de hidrocarburos Shale \(RES\.319\/93\)/);
  assert.match(userMessages[0].message, /no está disponible/);
  assert.ok(logs.warn.some((m) => m.includes("se verificaron por GetMap y cargaron 3 capa(s)")));
}
{
  // Subcaso B: fetch bloqueado por CORS -> fallback a verificación por Image()
  class MockImage {
    set src(val) {
      this._src = val;
      if (!val) return;
      setTimeout(() => {
        if (val.includes("capa_valida")) {
          this.onload?.();
        } else {
          this.onerror?.();
        }
      }, 1);
    }
  }
  const { LayersInfoWMS, Tab, ImpresorGrupoHTML, userMessages, setGestorMenu } = createEntitiesContext({
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
    imageImpl: MockImage,
  });

  const gm = setGestorMenu(makeMockGestorMenu({ lazy: true }));
  gm.addLazyInitLayerInfoCounter("lista-cors-probe");
  const info = new LayersInfoWMS(
    "https://nocors.example.org/wms",
    "wms",
    "1.3.0",
    new Tab({ id: "Datos", content: "Datos" }),
    "cors-probe",
    10,
    "Servicio Sin CORS",
    "",
    "text/html",
    "wms",
    null,
    "",
    new ImpresorGrupoHTML(),
  );
  info.setAllowebLayers(["capa_valida", "capa_rota"]);
  await info.get(gm);

  const loaded = Object.values(gm.items["cors-probe"].itemsComposite).map((i) => i.capa.nombre);
  assert.deepEqual(loaded, ["capa_valida"], "Image probe loads valid layer even when fetch is blocked by CORS");
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].type, "warning");
  assert.match(userMessages[0].message, /capa_rota/);
}
console.log("  [OK] 12. Verificacion capa por capa por GetMap (y fallback Image sin CORS) ante fallo de GetCapabilities");

console.log("\nTodos los escenarios de test-geoservice-loading pasaron exitosamente!");
