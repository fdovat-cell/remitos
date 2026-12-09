// ===================================================================
// Remitos PelSAS — lógica de la app
// ===================================================================

const sb = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);

// Utilidad estimada: el costo se toma como el precio de venta menos este porcentaje.
// Solo se usa para las líneas que no tienen costo cargado.
const MARGEN_ESTIMADO = 0.20;

// Qué significa el % que se carga en cada proveedor:
//   "utilidad" = la ganancia es ese % del precio de venta (costo = precio x (1 - %))
//   "costo"    = el costo es ese % del precio de venta     (costo = precio x %)
// Si preferís cargar el % de costo, cambiá "utilidad" por "costo" (una sola línea).
const PCT_TIPO = "utilidad";

// Utilidad de una lista de ítems: con costo cargado = (precio - costo) x cantidad; sin costo = estimada.
const utilidadItems = (its) => (its || []).reduce((suma, it) => {
  const cant = Number(it.cantidad) || 0;
  const precio = Number(it.precio_unitario ?? it.precio) || 0;
  const costo = it.costo_unitario ?? it.costo;
  return suma + (costo != null && costo !== "" ? (precio - Number(costo)) * cant : precio * cant * MARGEN_ESTIMADO);
}, 0);

// Fecha de hoy según el reloj de la PC (no en UTC: en Uruguay, desde las 21:00 UTC ya es "mañana").
function fechaHoyLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const money = (n) => {
  const v = Number(n || 0);
  return (v < 0 ? "-" : "") + "$" + Math.abs(v).toLocaleString("es-UY", { maximumFractionDigits: 2 });
};

// Intenta varios nombres de campo posibles, por si productos.json usa
// otra convención (verificar contra el archivo real de buscador-v2).
function pick(obj, names, fallback = "") {
  for (const n of names) {
    if (obj[n] !== undefined && obj[n] !== null && obj[n] !== "") return obj[n];
  }
  return fallback;
}
// Foto de un producto de buscador-v2 (para las tarjetas de WhatsApp de la pestaña "A contactar").
// Usa el campo de foto del catálogo si trae una URL completa; si no, el bucket fotos-productos de Supabase.
function fotoBuscador(p, codigo) {
  const directa = pick(p, ["foto", "imagen", "img", "image", "foto_url"], "");
  if (typeof directa === "string" && /^https?:\/\//.test(directa)) return directa;
  if (!codigo || !CONFIG.SUPABASE_URL) return "";
  return `${CONFIG.SUPABASE_URL}/storage/v1/object/public/fotos-productos/${encodeURIComponent(codigo.replace(/\//g, "-"))}.webp`;
}
function productoCampos(p) {
  const codigo = String(pick(p, ["codigo", "código", "id", "code"]));
  return {
    codigo,
    nombre: String(pick(p, ["nombre", "descripcion", "descripción", "name", "producto"])),
    precio: Number(pick(p, ["precio", "price"], 0)),
    foto: fotoBuscador(p, codigo),
  };
}

// Agrega un parámetro único a la URL para saltear la copia guardada (caché) de GitHub / Supabase / navegador.
function urlFresca(url) {
  return url + (url.includes("?") ? "&" : "?") + "t=" + Date.now();
}

// ===================================================================
// Estado
// ===================================================================
let productos = [];        // catálogo de buscador-v2 + distribuidora
const OCULTOS_KEY = "remitos_productos_ocultos";
function leerOcultos() { try { return JSON.parse(localStorage.getItem(OCULTOS_KEY) || "[]"); } catch (e) { return []; } }
function guardarOcultos(lista) { try { localStorage.setItem(OCULTOS_KEY, JSON.stringify(lista)); } catch (e) { /* sin almacenamiento */ } }
const claveProducto = (p) => [p.codigo || "", p.nombre || "", p.precio || 0].join("|");

// Quita un artículo de la búsqueda: los manuales se borran de Supabase; los del catálogo
// (buscador-v2 / distribuidora) se ocultan en este navegador, sin tocar el catálogo.
async function quitarProductoDeBusqueda(p) {
  if (p.manual) {
    if (!confirm(`¿Eliminar "${p.nombre}" (${money(p.precio)}) de los artículos guardados?\n\nSe borra para siempre.`)) return;
    const { error } = await sb.from("productos_manuales").delete().eq("id", p.id);
    if (error) { alert("No se pudo eliminar: " + error.message); return; }
    productosManuales = productosManuales.filter((x) => x.id !== p.id);
    return;
  }
  if (!confirm(`"${p.nombre}" (${money(p.precio)}) viene del catálogo.\n\n¿Ocultarlo de la búsqueda en este navegador? (No se borra del catálogo.)`)) return;
  const lista = leerOcultos();
  const k = claveProducto(p);
  if (!lista.includes(k)) lista.push(k);
  guardarOcultos(lista);
}

let productosManuales = []; // artículos cargados a mano, guardados en Supabase (tabla productos_manuales)
let proveedores = [];       // [{id, nombre, pct}] (tabla proveedores)
let mapaProv = {};          // clave de producto -> {proveedor_id, pct_propio} (tabla producto_proveedor)

// Escapa texto para meterlo en innerHTML
function esc(t) {
  return String(t ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

// Tipo de persona (columna "tipo" de la tabla clientes): "cliente" (por defecto) o "proveedor".
const esProveedor = (c) => !!c && c.tipo === "proveedor";
const etiquetaProveedor = (c, texto = "Proveedor") => esProveedor(c)
  ? ` <span style="display:inline-block;margin-left:4px;padding:1px 8px;border-radius:999px;background:#fff3cd;color:#7a5b00;font-size:11px;font-weight:normal;vertical-align:middle;">${texto}</span>`
  : "";

let clienteActual = null;  // {id, nombre, direccion, ...}
let items = [];            // items del remito en edición
let clientesCache = [];
let clienteFichaActual = null;
let modalItemEditandoModo = "manual";
let editandoRemitoId = null; // id del remito guardado que se está editando (null = remito nuevo)
let mostrarCostos = false;   // columna Costo visible en el remito en edición
let descuentoPct = 0;        // % de descuento contado del remito en edición (0 = sin descuento)
const selClientes = new Set(); // ids (como texto) de los clientes tildados en la lista para imprimir

// ===================================================================
// Init
// ===================================================================
document.addEventListener("DOMContentLoaded", async () => {
  document.getElementById("remitoFecha").value = fechaHoyLocal();
  setupProveedores(); // crea la pestaña Proveedores (antes de setupTabs para que quede conectada)
  setupTabs();
  setupNuevoRemito();
  setupClientes();
  setupVistaPrevia();
  setupHistorial();
  setupResumen();
  cargarProductos();
  cargarProductosManuales();
  cargarProveedores();
  cargarClientes();
});

function setupTabs() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
      if (btn.dataset.tab === "historial") cargarHistorial();
      if (btn.dataset.tab === "resumen") cargarResumen();
      if (btn.dataset.tab === "proveedores") renderProveedores();
    });
  });
}

async function cargarCatalogoBuscador() {
  try {
    const res = await fetch(urlFresca(CONFIG.PRODUCTOS_JSON_URL), { cache: "no-store" });
    const data = await res.json();
    return (Array.isArray(data) ? data : data.productos || []).map(productoCampos);
  } catch (e) {
    console.error("No se pudo cargar el catálogo de buscador-v2:", e);
    return [];
  }
}

// Catálogo de pelsas-distribuidora: aplana marcas -> productos.
// Si un producto tiene precio de unidad y de caja distintos, aparecen las dos opciones.
async function cargarCatalogoDistribuidora() {
  if (!CONFIG.DISTRIBUIDORA_JSON_URL) return [];
  try {
    const res = await fetch(urlFresca(CONFIG.DISTRIBUIDORA_JSON_URL), { cache: "no-store" });
    const data = await res.json();
    const marcas = {};
    (data.brands || []).forEach((b) => { marcas[b.id] = b; });
    // Fotos (mismas reglas que la distribuidora): los productos traídos de V2 usan su URL de Supabase;
    // el resto, img/{código}.webp del repo (se piden por raw.githubusercontent.com, que permite exportar la tarjeta).
    const baseImg = CONFIG.DISTRIBUIDORA_JSON_URL.replace(/[^/]*$/, "");
    const propios = new Set();
    Object.values(data.products || {}).forEach((l) => (l || []).forEach((p) => { if (!p.v2 && p.art) propios.add(String(p.art)); }));
    const fotoDe = (p, codigo) => {
      if (p.v2 && !propios.has(codigo)) return typeof p.img === "string" ? p.img : "";
      return codigo ? `${baseImg}img/${encodeURIComponent(codigo)}.webp` : "";
    };
    const out = [];
    Object.entries(data.products || {}).forEach(([marcaId, lista]) => {
      const marca = marcas[marcaId];
      if (marca && marca.activo === false) return;
      const nombreMarca = String((marca && marca.name) || marcaId);
      const busqueda = nombreMarca.toLowerCase();
      (lista || []).forEach((p) => {
        if (p.activo === false) return;
        const codigo = String(p.art || p.id || "");
        const foto = fotoDe(p, codigo);
        const nombre = String(p.name || "");
        const mTs = /_(\d{12,14})$/.exec(String(p.id || ""));
        const ts = mTs ? Number(mTs[1]) : 0; // fecha/hora de carga (solo artículos cargados a mano en el Admin)
        const unit = Number(p.unit) || 0;
        const caja = Number(p.caja) || 0;
        if (unit && caja && unit !== caja) {
          out.push({ codigo, nombre: `${nombre} (unidad)`, precio: unit, busqueda, marca: nombreMarca, foto, ts });
          out.push({ codigo, nombre: `${nombre} (${p.present || "caja"})`, precio: caja, busqueda, marca: nombreMarca, foto, ts });
        } else {
          out.push({ codigo, nombre: p.present ? `${nombre} (${p.present})` : nombre, precio: unit || caja, busqueda, marca: nombreMarca, foto, ts });
        }
      });
    });
    return out;
  } catch (e) {
    console.error("No se pudo cargar el catálogo de la distribuidora:", e);
    return [];
  }
}

async function cargarProductos() {
  const [buscador, distribuidora] = await Promise.all([
    cargarCatalogoBuscador(),
    cargarCatalogoDistribuidora(),
  ]);
  productos = buscador.concat(distribuidora);
}

// Artículos manuales guardados: quedan disponibles en la búsqueda de todos los remitos.
async function cargarProductosManuales() {
  const { data, error } = await sb
    .from("productos_manuales")
    .select("id, codigo, descripcion, precio, costo")
    .order("descripcion");
  if (error) { console.error("No se pudieron cargar los artículos manuales:", error); return; }
  productosManuales = (data || []).map((p) => ({
    id: p.id,
    codigo: String(p.codigo || ""),
    nombre: p.descripcion,
    precio: Number(p.precio) || 0,
    costo: p.costo == null ? null : Number(p.costo),
    manual: true,
  }));
}

// Guarda un artículo manual para futuros remitos. Si ya existe uno con el mismo
// nombre, solo actualiza su precio. Devuelve un texto de error, o null si salió bien.
async function guardarProductoManual(descripcion, precio, codigo = "", costo = null) {
  const existente = productosManuales.find(
    (p) => p.nombre.trim().toLowerCase() === descripcion.trim().toLowerCase()
  );
  if (existente) {
    const cambios = {};
    if (existente.precio !== precio) cambios.precio = precio;
    if (codigo && codigo !== existente.codigo) cambios.codigo = codigo;
    if (costo != null && costo !== existente.costo) cambios.costo = costo;
    if (!Object.keys(cambios).length) return null;
    const { error } = await sb.from("productos_manuales").update(cambios).eq("id", existente.id);
    if (error) return error.message;
    Object.assign(existente, cambios);
    return null;
  }
  const { data, error } = await sb
    .from("productos_manuales")
    .insert({ codigo: codigo || "", descripcion: descripcion.trim(), precio, costo })
    .select()
    .single();
  if (error) return error.message;
  productosManuales.push({ id: data.id, codigo: String(data.codigo || ""), nombre: data.descripcion, precio: Number(data.precio) || 0, costo: data.costo == null ? null : Number(data.costo), manual: true });
  productosManuales.sort((a, b) => a.nombre.localeCompare(b.nombre));
  return null;
}

// ===================================================================
// NUEVO REMITO
// ===================================================================
function setupNuevoRemito() {
  const clienteInput = document.getElementById("clienteBuscar");
  const clienteResultados = document.getElementById("clienteResultados");

  document.getElementById("chkCostos").addEventListener("change", (e) => {
    setMostrarCostos(e.target.checked);
    renderItems();
  });

  clienteInput.addEventListener("input", async () => {
    const q = clienteInput.value.trim();
    if (!q) { clienteResultados.innerHTML = ""; return; }
    const qSeguro = q.replace(/[,()*%]/g, " ").trim();
    const { data, error } = await sb
      .from("clientes")
      .select("id, nombre, direccion, tipo")
      .or(`nombre.ilike.%${qSeguro}%,direccion.ilike.%${qSeguro}%`)
      .order("nombre")
      .limit(8);
    if (error) { console.error(error); return; }
    clienteResultados.innerHTML = "";
    data.forEach((c) => {
      const div = document.createElement("div");
      div.className = "dropdown-item";
      div.innerHTML = `<span><strong>${esc(c.nombre)}</strong>${etiquetaProveedor(c)}<br><small class="dir-sub">${esc(c.direccion || "sin dirección")}</small></span>`;
      div.addEventListener("click", () => seleccionarCliente(c));
      clienteResultados.appendChild(div);
    });
  });

  document.getElementById("clienteQuitar").addEventListener("click", () => {
    clienteActual = null;
    document.getElementById("clienteSeleccionado").classList.add("hidden");
    document.getElementById("btnVerTopCliente").classList.add("hidden");
    clienteInput.value = "";
    clienteInput.classList.remove("hidden");
  });

  document.getElementById("btnNuevoCliente").addEventListener("click", () => abrirModalCliente());

  document.getElementById("btnVerTopCliente").addEventListener("click", () => {
    if (clienteActual) mostrarTopProductos(clienteActual.id, clienteActual.nombre);
  });
  document.getElementById("modalTopCerrar").addEventListener("click", () => {
    document.getElementById("modalTop").classList.add("hidden");
  });

  // ---- Búsqueda de productos ----
  const prodInput = document.getElementById("productoBuscar");
  const prodResultados = document.getElementById("productoResultados");

  prodInput.addEventListener("input", () => {
    const q = prodInput.value.trim().toLowerCase();
    prodResultados.innerHTML = "";
    if (!q) return;
    const tokens = q.split(/\s+/);
    // Ordena por relevancia: primero el código exacto (ej. 1071 antes que 10712),
    // después los códigos que empiezan igual, después el resto. Los artículos manuales
    // guardados desempatan a su favor.
    const puntaje = (p) => {
      const cod = String(p.codigo || "").toLowerCase();
      const nom = String(p.nombre || "").toLowerCase();
      const texto = cod + " " + nom + " " + (p.busqueda || "");
      if (!tokens.every((t) => texto.includes(t))) return -1;
      if (cod && cod === q) return 1000;
      if (cod && cod.startsWith(q)) return 500 - Math.min(cod.length - q.length, 50);
      let s = 100;
      if (nom.startsWith(q)) s += 50;
      else if (nom.split(/[^a-z0-9áéíóúñ]+/).some((w) => w.startsWith(tokens[0]))) s += 30;
      if (p.manual) s += 10;
      return s;
    };
    const ocultos = new Set(leerOcultos());
    // Si un artículo del catálogo fue editado (hay uno manual con su mismo código), se muestra solo el editado.
    const codigosEditados = new Set(productosManuales.map((p) => String(p.codigo || "").trim()).filter(Boolean));
    const matches = [...productosManuales, ...productos]
      .filter((p) => p.manual || !codigosEditados.has(String(p.codigo || "").trim()))
      .map((p) => ({ p, s: puntaje(p) }))
      .filter((x) => x.s >= 0 && !ocultos.has(claveProducto(x.p)))
      .sort((a, b) => b.s - a.s)
      .slice(0, 10)
      .map((x) => x.p);
    matches.forEach((p) => {
      const div = document.createElement("div");
      div.className = "dropdown-item";
      div.innerHTML = `<span>${p.nombre} <span class="item-code">${p.codigo || (p.manual ? "manual" : "")}</span></span><span class="item-right"><span class="item-price">${money(p.precio)}</span><button type="button" class="item-del" title="${p.manual ? "Eliminar este artículo guardado" : "Ocultar este artículo de la búsqueda"}">✕</button></span>`;
      div.querySelector(".item-del").addEventListener("click", async (ev) => {
        ev.stopPropagation();
        await quitarProductoDeBusqueda(p);
        prodInput.dispatchEvent(new Event("input"));
      });
      div.addEventListener("click", () => {
        agregarItem({ codigo: p.codigo, descripcion: p.nombre, cantidad: 1, precio: p.precio, costo: p.manual && p.costo != null ? p.costo : null });
        prodInput.value = "";
        prodResultados.innerHTML = "";
        prodInput.focus();
      });
      prodResultados.appendChild(div);
    });
    const nOcultos = leerOcultos().length;
    if (nOcultos) {
      const r = document.createElement("div");
      r.className = "dropdown-item dropdown-restore";
      r.textContent = `↺ Mostrar ${nOcultos} oculto${nOcultos > 1 ? "s" : ""}`;
      r.addEventListener("click", () => { guardarOcultos([]); prodInput.dispatchEvent(new Event("input")); });
      prodResultados.appendChild(r);
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".field")) {
      clienteResultados.innerHTML = "";
      prodResultados.innerHTML = "";
    }
  });

  asegurarCampoDescuento();

  // ---- Ítem manual ----
  asegurarCampoCodigoManual();
  document.getElementById("btnItemManual").addEventListener("click", () => {
    const campoCodigo = document.getElementById("itemManualCodigo");
    if (campoCodigo) campoCodigo.value = "";
    const campoCosto = document.getElementById("itemManualCosto");
    if (campoCosto) campoCosto.value = "";
    document.getElementById("itemManualDescripcion").value = "";
    document.getElementById("itemManualCantidad").value = 1;
    document.getElementById("itemManualPrecio").value = 0;
    document.getElementById("modalItem").classList.remove("hidden");
  });
  document.getElementById("modalItemCancelar").addEventListener("click", () => {
    document.getElementById("modalItem").classList.add("hidden");
  });
  document.getElementById("modalItemAgregar").addEventListener("click", async () => {
    const descripcion = document.getElementById("itemManualDescripcion").value.trim();
    const cantidad = Number(document.getElementById("itemManualCantidad").value) || 0;
    const precio = Number(document.getElementById("itemManualPrecio").value) || 0;
    const codigo = (document.getElementById("itemManualCodigo")?.value || "").trim();
    if (!descripcion || cantidad <= 0) return;
    const costoTxt = (document.getElementById("itemManualCosto")?.value || "").trim();
    let costo = costoTxt !== "" && isFinite(Number(costoTxt)) && Number(costoTxt) >= 0 ? Number(costoTxt) : null;
    if (costo == null) {
      // Si el artículo ya estaba guardado con costo, se usa ese.
      const guardado = productosManuales.find((p) => p.nombre.trim().toLowerCase() === descripcion.toLowerCase());
      if (guardado && guardado.costo != null) costo = guardado.costo;
    }
    agregarItem({ codigo, descripcion, cantidad, precio, costo });
    document.getElementById("modalItem").classList.add("hidden");
    document.getElementById("productoBuscar").focus();

    // Queda guardado para los próximos remitos.
    const errGuardar = await guardarProductoManual(descripcion, precio, codigo, costo);
    if (errGuardar) {
      const msg = document.getElementById("nuevoRemitoMsg");
      msg.textContent = "Se agregó al remito, pero no se pudo guardar para futuros remitos: " + errGuardar;
      msg.className = "msg error";
    }
  });

  // ---- Guardar / imprimir ----
  document.getElementById("btnGuardarRemito").addEventListener("click", guardarRemito);
  document.getElementById("btnImprimirRemito").addEventListener("click", async () => {
    const r = await remitoListoParaSalir();
    if (r) imprimirRemitoActual(r);
  });
  document.getElementById("btnDescargarRemito").addEventListener("click", async () => {
    const r = await remitoListoParaSalir();
    if (r) descargarRemitoPDF(r);
  });
  document.getElementById("btnNuevoRemitoReset").addEventListener("click", () => {
    resetNuevoRemito();
    document.getElementById("btnNuevoRemitoReset").classList.add("hidden");
  });
}

// Agrega al modal de ítem manual los campos opcionales "Nº de artículo" (antes de la descripción)
// y "Costo unitario" (después del precio). Se crean desde acá, sin tocar index.html.
function asegurarCampoCodigoManual() {
  const crear = (idInput, etiqueta, tipo, refId, pos) => {
    if (document.getElementById(idInput)) return;
    const base = document.getElementById(refId);
    if (!base) return;
    const ref = base.closest("label, .field") || base;
    const bloque = document.createElement("div");
    if (ref.classList && ref.classList.contains("field")) bloque.className = "field";
    bloque.style.marginBottom = "8px";
    bloque.innerHTML = `<label for="${idInput}" style="display:block;margin-bottom:4px;">${etiqueta}</label><input id="${idInput}" type="${tipo}" ${tipo === "number" ? 'min="0" step="0.01"' : ""} autocomplete="off" style="width:100%;box-sizing:border-box;">`;
    ref.insertAdjacentElement(pos, bloque);
  };
  crear("itemManualCodigo", "Nº de artículo (opcional)", "text", "itemManualDescripcion", "beforebegin");
  crear("itemManualCosto", "Costo unitario (opcional)", "number", "itemManualPrecio", "afterend");
}

function seleccionarCliente(c) {
  clienteActual = c;
  document.getElementById("clienteBuscar").value = "";
  document.getElementById("clienteBuscar").classList.add("hidden");
  document.getElementById("clienteResultados").innerHTML = "";
  document.getElementById("clienteSeleccionadoNombre").innerHTML = `<strong>${esc(c.nombre)}</strong>${c.direccion ? ` <small class="dir-sub">· ${esc(c.direccion)}</small>` : ""}${etiquetaProveedor(c, "Compra a proveedor")}`;
  document.getElementById("clienteSeleccionado").classList.remove("hidden");
  document.getElementById("btnVerTopCliente").classList.remove("hidden");
}

// Agrega un ítem al remito. Si el producto tiene proveedor (o % propio), el costo se calcula
// ahora, sobre el precio de lista, y queda fijo en la línea: si después cambia el % del
// proveedor, o si le cambiás el precio de venta a este cliente, el costo no se mueve.
function agregarItem(item) {
  if (item.costo == null) {
    const c = costoAutomatico(item.codigo, item.descripcion, item.precio);
    if (c != null) item.costo = c;
  }
  items.push(item);
  renderItems();
}

function escapeAttr(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ---- Descuento contado ----
// Se guarda como un renglón más del remito, con importe negativo y costo 0: así baja el total y la
// utilidad en el mismo importe, y el costo no cambia. Solo existe cuando el % es mayor que 0.
const DESC_PREFIJO = "Descuento contado";
const esLineaDescuento = (it) => String((it && it.descripcion) || "").startsWith(DESC_PREFIJO);

function lineaDescuento() {
  const pct = Number(descuentoPct) || 0;
  if (!(pct > 0)) return null;
  const base = items.reduce((s, it) => s + it.cantidad * it.precio, 0);
  const monto = Math.round(base * pct) / 100;
  if (!(monto > 0)) return null;
  return { codigo: "", descripcion: `${DESC_PREFIJO} ${pct}%`, cantidad: 1, precio: -monto, costo: 0 };
}
function itemsConDescuento() {
  const d = lineaDescuento();
  return d ? [...items, d] : [...items];
}
const totalRemito = () => itemsConDescuento().reduce((s, it) => s + it.cantidad * it.precio, 0);

// Refresca total, importe del descuento y utilidad en pantalla.
function actualizarTotales() {
  document.getElementById("remitoTotal").textContent = money(totalRemito());
  const d = lineaDescuento();
  const monto = document.getElementById("remitoDescMonto");
  if (monto) monto.textContent = d ? "−" + money(-d.precio) : "";
  actualizarUtilidadPantalla();
}

// Agrega, junto al total del remito, el campo "Descuento contado %" (sin tocar index.html).
function asegurarCampoDescuento() {
  if (document.getElementById("remitoDescPct")) return;
  const totalEl = document.getElementById("remitoTotal");
  if (!totalEl || !totalEl.parentElement) return;
  const bloque = document.createElement("div");
  bloque.style.cssText = "display:flex;align-items:center;justify-content:flex-end;gap:8px;margin:12px 0 4px;font-size:14px;";
  bloque.innerHTML = `<label for="remitoDescPct">Descuento contado</label><input id="remitoDescPct" type="number" min="0" max="100" step="0.01" placeholder="%" style="width:80px;"><span>%</span><span id="remitoDescMonto" style="min-width:80px;text-align:right;color:#a33;"></span>`;
  totalEl.parentElement.insertAdjacentElement("beforebegin", bloque);
  document.getElementById("remitoDescPct").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    descuentoPct = isFinite(v) && v > 0 ? Math.min(v, 100) : 0;
    actualizarTotales();
  });
}

function renderItems() {
  const body = document.getElementById("itemsBody");
  body.innerHTML = "";
  if (items.length === 0) {
    body.innerHTML = `<tr id="itemsEmptyRow"><td colspan="${mostrarCostos ? 7 : 6}" class="empty-row">Todavía no agregaste productos</td></tr>`;
  } else {
    items.forEach((it, i) => {
      const subtotal = it.cantidad * it.precio;
      const tr = document.createElement("tr");
      // Líneas de un proveedor sin % (Varios): aparece la caja de costo ahí mismo, resaltada hasta que se completa.
      const costoEnLinea = (!mostrarCostos && esVarios(it))
        ? `<input type="number" min="0" step="0.01" value="${it.costo ?? ""}" placeholder="Costo (proveedor sin %)" data-idx="${i}" data-field="costo" style="display:block;margin-top:4px;width:100%;box-sizing:border-box;${it.costo == null ? "background:#fff3cd;" : ""}" />`
        : "";
      tr.innerHTML = `
        <td>${it.codigo || "—"}</td>
        <td><input type="text" value="${escapeAttr(it.descripcion)}" data-idx="${i}" data-field="descripcion" class="desc-input" />${costoEnLinea}</td>
        <td class="num"><input type="number" min="0" step="1" value="${it.cantidad}" data-idx="${i}" data-field="cantidad" /></td>
        <td class="num"><input type="number" min="0" step="0.01" value="${it.precio}" data-idx="${i}" data-field="precio" /></td>
        ${mostrarCostos ? `<td class="num"><input type="number" min="0" step="0.01" value="${it.costo ?? ""}" placeholder="20%" data-idx="${i}" data-field="costo"${requiereCosto(it) ? ' style="background:#fff3cd;"' : ""} /></td>` : ""}
        <td class="num row-subtotal">${money(subtotal)}</td>
        <td><button class="row-remove" data-idx="${i}" title="Quitar">✕</button></td>
      `;
      body.appendChild(tr);
    });
  }

  body.querySelectorAll('input[data-field="descripcion"]').forEach((inp) => {
    inp.addEventListener("input", () => {
      items[Number(inp.dataset.idx)].descripcion = inp.value;
    });
  });

  body.querySelectorAll('input[data-field="cantidad"], input[data-field="precio"]').forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.dataset.idx);
      const field = inp.dataset.field;
      items[idx][field] = Number(inp.value) || 0;
      const subtotal = items[idx].cantidad * items[idx].precio;
      inp.closest("tr").querySelector(".row-subtotal").textContent = money(subtotal);
      actualizarTotales();
    });
  });

  body.querySelectorAll('input[data-field="costo"]').forEach((inp) => {
    inp.addEventListener("input", () => {
      const it = items[Number(inp.dataset.idx)];
      it.costo = inp.value === "" ? null : (Number(inp.value) || 0);
      if (esVarios(it)) inp.style.background = it.costo == null ? "#fff3cd" : "";
      actualizarUtilidadPantalla();
    });
  });

  body.querySelectorAll(".row-remove").forEach((btn) => {
    btn.addEventListener("click", () => {
      items.splice(Number(btn.dataset.idx), 1);
      renderItems();
    });
  });

  actualizarTotales();
}

// Muestra u oculta la columna Costo (así no queda a la vista del cliente).
function setMostrarCostos(v) {
  mostrarCostos = !!v;
  document.getElementById("chkCostos").checked = mostrarCostos;
  document.getElementById("thCosto").style.display = mostrarCostos ? "" : "none";
}

function actualizarUtilidadPantalla() {
  const el = document.getElementById("remitoUtilidad");
  if (!mostrarCostos || items.length === 0) { el.style.display = "none"; return; }
  el.style.display = "";
  el.textContent = "Utilidad: " + money(utilidadItems(itemsConDescuento()));
}

function actualizarBotonGuardar() {
  document.getElementById("btnGuardarRemito").textContent = editandoRemitoId
    ? "Guardar cambios"
    : "Guardar remito";
}

// Guarda un remito nuevo, o los cambios de un remito ya guardado.
// Para editar: se guarda la versión nueva y recién después se borra la anterior,
// así nunca se pierde el remito si algo falla a mitad de camino.
async function guardarRemito() {
  const msg = document.getElementById("nuevoRemitoMsg");
  msg.textContent = "";
  msg.className = "msg";

  if (!clienteActual) { msg.textContent = "Elegí o creá un cliente."; msg.className = "msg error"; return false; }
  if (items.length === 0) { msg.textContent = "Agregá al menos un producto."; msg.className = "msg error"; return false; }
  const faltanCostos = items.filter(requiereCosto).length;
  if (faltanCostos && !confirm(`Hay ${faltanCostos} línea${faltanCostos === 1 ? "" : "s"} de un proveedor sin % que no tiene${faltanCostos === 1 ? "" : "n"} costo cargado.\n\nSi guardás así, la utilidad de ${faltanCostos === 1 ? "esa línea" : "esas líneas"} se estima con el ${Math.round(MARGEN_ESTIMADO * 100)}%.\n\n¿Guardar igual?`)) {
    msg.textContent = "Completá el costo de las líneas resaltadas.";
    msg.className = "msg error";
    return false;
  }

  const fecha = document.getElementById("remitoFecha").value;
  const total = totalRemito();
  const idAnterior = editandoRemitoId;

  const { data: remito, error: errRemito } = await sb
    .from("remitos")
    .insert({ cliente_id: clienteActual.id, fecha, total })
    .select()
    .single();

  if (errRemito) { msg.textContent = "Error al guardar: " + errRemito.message; msg.className = "msg error"; return false; }

  const filas = itemsConDescuento().map((it) => ({
    remito_id: remito.id,
    codigo: it.codigo || null,
    descripcion: it.descripcion,
    cantidad: it.cantidad,
    precio_unitario: it.precio,
    subtotal: it.cantidad * it.precio,
    ...(it.costo != null ? { costo_unitario: it.costo } : {}),
    // Se conserva la marca de "costo estimado" de los remitos que se editan.
    costo_estimado: it.costo != null && !!it.costoEstimado,
  }));
  const { error: errItems } = await sb.from("remito_items").insert(filas);

  if (errItems) {
    // Deshace el remito recién creado para no dejar uno vacío.
    await sb.from("remitos").delete().eq("id", remito.id);
    msg.textContent = "Error guardando los ítems, no se guardó nada: " + errItems.message;
    msg.className = "msg error";
    return false;
  }

  let avisoDuplicado = "";
  if (idAnterior) {
    const { error: errDel } = await sb.from("remitos").delete().eq("id", idAnterior);
    if (errDel) {
      avisoDuplicado = " Ojo: no se pudo borrar la versión anterior, borrala a mano desde Historial (" + errDel.message + ").";
    }
  }

  // Desde acá, guardar de nuevo reemplaza este remito en vez de duplicarlo.
  editandoRemitoId = remito.id;
  actualizarBotonGuardar();

  msg.textContent = (idAnterior ? "Cambios guardados." : "Remito guardado.") + avisoDuplicado;
  msg.className = avisoDuplicado ? "msg error" : "msg ok";
  document.getElementById("btnImprimirRemito").disabled = false;
  document.getElementById("btnDescargarRemito").disabled = false;
  document.getElementById("btnNuevoRemitoReset").classList.remove("hidden");
  window._ultimoRemito = { cliente: clienteActual, fecha, items: itemsConDescuento().map((it) => ({ ...it })), total };
  cargarClientes();
  return true;
}

// Foto de lo que hay en pantalla ahora mismo.
function estadoRemitoActual() {
  return {
    cliente: clienteActual,
    fecha: document.getElementById("remitoFecha").value,
    items: itemsConDescuento().map((it) => ({ ...it })),
    total: totalRemito(),
  };
}

// Firma para comparar si lo de pantalla es igual a lo último guardado.
function firmaRemito(r) {
  return JSON.stringify([
    r.cliente && r.cliente.id,
    r.fecha,
    r.items.map((i) => [i.codigo || "", i.descripcion, Number(i.cantidad), Number(i.precio), i.costo ?? null]),
  ]);
}

// Antes de imprimir o descargar: si lo de pantalla cambió desde el último guardado,
// se guarda primero. Así lo que sale en papel siempre es lo mismo que queda registrado.
// Devuelve el remito a usar, o null si no se pudo guardar.
async function remitoListoParaSalir() {
  const actual = estadoRemitoActual();
  if (!actual.cliente || actual.items.length === 0) return null;
  if (!window._ultimoRemito || firmaRemito(window._ultimoRemito) !== firmaRemito(actual)) {
    const ok = await guardarRemito();
    if (!ok) return null;
  }
  return window._ultimoRemito;
}

// Construye el PDF del remito (usado tanto para imprimir como para descargar).
function construirPDFRemito(r) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  doc.setFontSize(16);
  doc.text("Remito", 14, 18);
  doc.setFontSize(10);
  doc.text("Fecha: " + r.fecha, 14, 26);
  doc.setFontSize(12);
  doc.text("Cliente: " + r.cliente.nombre, 14, 34);

  let y = 42;
  if (r.cliente.direccion) {
    doc.setFontSize(10);
    doc.text("Dirección: " + r.cliente.direccion, 14, y);
    y += 8;
  }
  y += 4;
  doc.setFontSize(9);
  doc.setFont(undefined, "bold");
  doc.text("Código", 14, y);
  doc.text("Descripción", 38, y);
  doc.text("Cant.", 138, y, { align: "right" });
  doc.text("Precio", 165, y, { align: "right" });
  doc.text("Subtotal", 196, y, { align: "right" });
  doc.setFont(undefined, "normal");
  doc.line(14, y + 2, 196, y + 2);
  y += 8;

  r.items.forEach((it) => {
    if (y > 280) { doc.addPage(); y = 20; }
    doc.text(String(it.codigo || "—"), 14, y);
    doc.text(String(it.descripcion), 38, y, { maxWidth: 96 });
    doc.text(String(it.cantidad), 138, y, { align: "right" });
    doc.text(money(it.precio), 165, y, { align: "right" });
    doc.text(money(it.cantidad * it.precio), 196, y, { align: "right" });
    y += 7;
  });

  y += 4;
  doc.line(14, y, 196, y);
  y += 8;
  doc.setFontSize(12);
  doc.setFont(undefined, "bold");
  doc.text("Total: " + money(r.total), 196, y, { align: "right" });

  return doc;
}

function nombreArchivoRemito(r) {
  return `remito-${r.cliente.nombre.replace(/\s+/g, "_")}-${r.fecha}.pdf`;
}

// "Imprimir" abre siempre la vista previa; desde ahí se elige impresora, guardar o cerrar.
function imprimirRemitoActual(remito) {
  const r = remito || window._ultimoRemito;
  if (!r || !window.jspdf) return;
  mostrarVistaPrevia(construirPDFRemito(r), nombreArchivoRemito(r), `Remito de ${r.cliente.nombre} (${r.fecha})`);
}

// ===================================================================
// VISTA PREVIA (imprimir / guardar en el equipo / cerrar sin hacer nada)
// ===================================================================
let _vistaPrevia = null; // { doc, nombreArchivo, url }

function mostrarVistaPrevia(doc, nombreArchivo, titulo) {
  cerrarVistaPrevia();
  const url = doc.output("bloburl");
  _vistaPrevia = { doc, nombreArchivo, url };
  document.getElementById("vistaPreviaTitulo").textContent = titulo || "Vista previa";
  document.getElementById("vistaPreviaFrame").src = url;
  document.getElementById("vistaPreviaAbrir").href = url;
  document.getElementById("modalVistaPrevia").classList.remove("hidden");
}

function cerrarVistaPrevia() {
  document.getElementById("modalVistaPrevia").classList.add("hidden");
  document.getElementById("vistaPreviaFrame").src = "about:blank";
  if (_vistaPrevia) { URL.revokeObjectURL(_vistaPrevia.url); _vistaPrevia = null; }
}

function setupVistaPrevia() {
  document.getElementById("vistaPreviaCerrar").addEventListener("click", cerrarVistaPrevia);
  document.getElementById("vistaPreviaGuardar").addEventListener("click", () => {
    if (_vistaPrevia) _vistaPrevia.doc.save(_vistaPrevia.nombreArchivo);
  });
  document.getElementById("vistaPreviaImprimir").addEventListener("click", () => {
    if (!_vistaPrevia) return;
    const frame = document.getElementById("vistaPreviaFrame");
    try {
      frame.contentWindow.focus();
      frame.contentWindow.print();
    } catch (e) {
      // Si el navegador no deja imprimir desde la vista previa, se abre el PDF en otra pestaña.
      window.open(_vistaPrevia.url, "_blank");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && _vistaPrevia) cerrarVistaPrevia();
  });
}

function descargarRemitoPDF(remito) {
  const r = remito;
  if (!r || !window.jspdf) return;
  const doc = construirPDFRemito(r);
  doc.save(nombreArchivoRemito(r));
}

// Trae un remito ya guardado (con cliente e ítems) para reimprimir, descargar o editar.
async function cargarRemitoCompleto(remitoId) {
  const { data, error } = await sb
    .from("remitos")
    .select("id, fecha, total, cliente_id, clientes(id, nombre, direccion, tipo), remito_items(codigo, descripcion, cantidad, precio_unitario, costo_unitario, costo_estimado)")
    .eq("id", remitoId)
    .single();
  if (error) { alert("Error al cargar el remito: " + error.message); return null; }
  return {
    id: data.id,
    cliente: {
      id: data.cliente_id,
      nombre: data.clientes?.nombre || "—",
      direccion: data.clientes?.direccion || "",
      tipo: data.clientes?.tipo || "cliente",
    },
    fecha: data.fecha,
    total: data.total,
    items: (data.remito_items || []).map((it) => ({
      codigo: it.codigo,
      descripcion: it.descripcion,
      cantidad: Number(it.cantidad),
      precio: Number(it.precio_unitario),
      costo: it.costo_unitario == null ? null : Number(it.costo_unitario),
      costoEstimado: !!it.costo_estimado,
    })),
  };
}

async function reimprimirRemito(remitoId) {
  const r = await cargarRemitoCompleto(remitoId);
  if (r) imprimirRemitoActual(r);
}

async function redescargarRemito(remitoId) {
  const r = await cargarRemitoCompleto(remitoId);
  if (r) descargarRemitoPDF(r);
}

// Carga un remito guardado en la pestaña "Nuevo remito" para modificarlo.
async function editarRemito(remitoId) {
  // Si hay un remito armado sin guardar, confirmar antes de pisarlo.
  const hayTrabajoSinGuardar = items.length > 0 && document.getElementById("btnImprimirRemito").disabled;
  if (hayTrabajoSinGuardar && !confirm("Tenés un remito sin guardar en la pestaña Nuevo remito. ¿Descartarlo y editar este?")) return;

  const r = await cargarRemitoCompleto(remitoId);
  if (!r) return;

  resetNuevoRemito();
  editandoRemitoId = r.id;
  actualizarBotonGuardar();

  seleccionarCliente(r.cliente);
  document.getElementById("remitoFecha").value = r.fecha;
  items = r.items;
  descuentoPct = 0;
  const lineaDesc = items.find(esLineaDescuento);
  if (lineaDesc) {
    items = items.filter((i) => !esLineaDescuento(i));
    const m = /([\d.,]+)\s*%/.exec(lineaDesc.descripcion);
    const base = items.reduce((sum, it) => sum + it.cantidad * it.precio, 0);
    descuentoPct = m ? (Number(m[1].replace(",", ".")) || 0) : (base > 0 ? Math.round(-lineaDesc.precio / base * 10000) / 100 : 0);
  }
  const campoDesc = document.getElementById("remitoDescPct");
  if (campoDesc) campoDesc.value = descuentoPct || "";
  setMostrarCostos(items.some((i) => i.costo != null));
  renderItems();

  const msg = document.getElementById("nuevoRemitoMsg");
  msg.textContent = `Editando remito de ${r.cliente.nombre} (${r.fecha}). Hacé los cambios y tocá "Guardar cambios".`;
  msg.className = "msg";
  // "Empezar remito nuevo" funciona como cancelar la edición.
  document.getElementById("btnNuevoRemitoReset").classList.remove("hidden");

  document.querySelector('.tab-btn[data-tab="nuevo"]').click();
}

function resetNuevoRemito() {
  clienteActual = null;
  items = [];
  descuentoPct = 0;
  const campoDescReset = document.getElementById("remitoDescPct");
  if (campoDescReset) campoDescReset.value = "";
  editandoRemitoId = null;
  setMostrarCostos(false);
  actualizarBotonGuardar();
  document.getElementById("clienteSeleccionado").classList.add("hidden");
  document.getElementById("btnVerTopCliente").classList.add("hidden");
  document.getElementById("clienteBuscar").classList.remove("hidden");
  document.getElementById("clienteBuscar").value = "";
  document.getElementById("remitoFecha").value = fechaHoyLocal();
  document.getElementById("btnImprimirRemito").disabled = true;
  document.getElementById("btnDescargarRemito").disabled = true;
  document.getElementById("nuevoRemitoMsg").textContent = "";
  renderItems();
}

// ===================================================================
// TOP PRODUCTOS RÁPIDO (desde Nuevo remito, sin ir a la ficha)
// ===================================================================
async function mostrarTopProductos(clienteId, nombre) {
  document.getElementById("modalTopTitulo").textContent = "Productos más comprados — " + nombre;
  const tbody = document.querySelector("#modalTopTabla tbody");
  tbody.innerHTML = `<tr><td colspan="2" class="empty-row">Cargando...</td></tr>`;
  document.getElementById("modalTop").classList.remove("hidden");

  const top = await calcularTopProductos(clienteId);
  tbody.innerHTML = top.length
    ? top.map(([n, cant]) => `<tr><td>${n}</td><td class="num">${cant}</td></tr>`).join("")
    : `<tr><td colspan="2" class="empty-row">Sin compras registradas todavía</td></tr>`;
}

async function calcularTopProductos(clienteId) {
  const { data: remitos, error } = await sb
    .from("remitos")
    .select("remito_items(descripcion, cantidad)")
    .eq("cliente_id", clienteId);
  if (error) { console.error(error); return []; }
  const conteo = {};
  remitos.forEach((r) => {
    (r.remito_items || []).forEach((it) => {
      if (esLineaDescuento(it)) return;
      conteo[it.descripcion] = (conteo[it.descripcion] || 0) + Number(it.cantidad);
    });
  });
  return Object.entries(conteo).sort((a, b) => b[1] - a[1]).slice(0, 15);
}

// ===================================================================
// BORRAR REMITO
// ===================================================================
async function borrarRemito(remitoId, alTerminar) {
  if (!confirm("¿Borrar este remito? No se puede deshacer.")) return;
  const { error } = await sb.from("remitos").delete().eq("id", remitoId);
  if (error) { alert("Error al borrar: " + error.message); return; }
  // Si justo se estaba editando ese remito, salir del modo edición.
  if (editandoRemitoId === remitoId) {
    resetNuevoRemito();
    document.getElementById("btnNuevoRemitoReset").classList.add("hidden");
  }
  if (alTerminar) alTerminar();
}

function diasDesde(fechaStr) {
  if (!fechaStr) return null;
  const hoy = new Date();
  const fecha = new Date(fechaStr + "T00:00:00");
  return Math.floor((hoy - fecha) / (1000 * 60 * 60 * 24));
}

// ===================================================================
// MODAL CLIENTE (nuevo / editar)
// ===================================================================
// Agrega al modal de cliente el selector Cliente / Proveedor (se crea desde acá, sin tocar index.html).
function asegurarCampoTipoCliente() {
  if (document.getElementById("modalTipo")) return;
  const base = document.getElementById("modalNombre");
  if (!base) return;
  const ref = base.closest("label, .field") || base;
  const bloque = document.createElement("div");
  if (ref.classList && ref.classList.contains("field")) bloque.className = "field";
  bloque.style.marginBottom = "8px";
  bloque.innerHTML = `<label for="modalTipo" style="display:block;margin-bottom:4px;">Tipo</label><select id="modalTipo" style="width:100%;box-sizing:border-box;"><option value="cliente">Cliente</option><option value="proveedor">Proveedor (compras)</option></select>`;
  ref.insertAdjacentElement("afterend", bloque);
}

function abrirModalCliente(clienteExistente) {
  document.getElementById("modalClienteTitulo").textContent = clienteExistente ? "Editar cliente" : "Nuevo cliente";
  document.getElementById("modalNombre").value = clienteExistente?.nombre || "";
  document.getElementById("modalTelefono").value = clienteExistente?.telefono || "";
  document.getElementById("modalDireccion").value = clienteExistente?.direccion || "";
  document.getElementById("modalNotas").value = clienteExistente?.notas || "";
  asegurarCampoTipoCliente();
  document.getElementById("modalTipo").value = esProveedor(clienteExistente) ? "proveedor" : "cliente";
  document.getElementById("modalClienteMsg").textContent = "";
  document.getElementById("modalCliente").dataset.editId = clienteExistente?.id || "";
  document.getElementById("modalCliente").classList.remove("hidden");
}

function setupModalCliente() {
  document.getElementById("modalClienteCancelar").addEventListener("click", () => {
    document.getElementById("modalCliente").classList.add("hidden");
  });

  document.getElementById("modalClienteGuardar").addEventListener("click", async () => {
    const nombre = document.getElementById("modalNombre").value.trim();
    const telefono = document.getElementById("modalTelefono").value.trim();
    const direccion = document.getElementById("modalDireccion").value.trim();
    const notas = document.getElementById("modalNotas").value.trim();
    const tipo = (document.getElementById("modalTipo") || {}).value === "proveedor" ? "proveedor" : "cliente";
    const msg = document.getElementById("modalClienteMsg");
    if (!nombre) { msg.textContent = "El nombre es obligatorio."; msg.className = "msg error"; return; }

    const editId = document.getElementById("modalCliente").dataset.editId;
    let resultado;
    if (editId) {
      resultado = await sb.from("clientes").update({ nombre, telefono, direccion, notas, tipo }).eq("id", editId).select().single();
    } else {
      resultado = await sb.from("clientes").insert({ nombre, telefono, direccion, notas, tipo }).select().single();
    }
    if (resultado.error) { msg.textContent = "Error: " + resultado.error.message; msg.className = "msg error"; return; }

    document.getElementById("modalCliente").classList.add("hidden");
    await cargarClientes();

    if (!editId) {
      seleccionarCliente(resultado.data);
    } else if (clienteFichaActual && clienteFichaActual.id === editId) {
      abrirFichaCliente(resultado.data);
    }
  });
}

// ===================================================================
// CLIENTES (tab)
// ===================================================================
function setupClientes() {
  setupModalCliente();
  document.getElementById("clientesFiltro").addEventListener("input", renderClientesLista);
  document.getElementById("listaOrden").addEventListener("change", renderClientesLista);
  document.getElementById("btnImprimirLista").addEventListener("click", () => {
    if (!window.jspdf) return;
    const titulo = selClientes.size ? "Lista de clientes (marcados)" : "Lista de clientes";
    mostrarVistaPrevia(construirPDFListaClientes(), `lista-clientes-${fechaHoyLocal()}.pdf`, titulo);
  });
  document.getElementById("btnEditarCliente").addEventListener("click", () => {
    if (clienteFichaActual) abrirModalCliente(clienteFichaActual);
  });
  document.getElementById("btnEliminarCliente").addEventListener("click", eliminarClienteActual);
  setupFusionarCliente();
  setupSeleccionClientes();
}

// ---- Casillas para imprimir solo algunos clientes ----
// Cada cliente de la lista tiene una casilla. Si hay clientes marcados, "Imprimir lista" imprime solo esos
// (en el orden elegido); si no hay ninguno marcado, imprime todos los que se ven, como siempre.
// Los controles se crean desde acá, sin tocar index.html.
function setupSeleccionClientes() {
  const ul = document.getElementById("clientesLista");
  if (!ul || document.getElementById("clientesSeleccion")) return;
  const barra = document.createElement("div");
  barra.id = "clientesSeleccion";
  barra.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0;font-size:13px;";
  barra.innerHTML = `<button type="button" id="btnTildarVisibles" class="btn-secondary">Tildar los que se ven</button><button type="button" id="btnDestildarClientes" class="btn-secondary">Destildar todos</button><span id="clientesSelCant" class="hint" style="margin:0;"></span>`;
  ul.insertAdjacentElement("beforebegin", barra);

  document.getElementById("btnTildarVisibles").addEventListener("click", () => {
    clientesFiltrados().forEach((c) => selClientes.add(String(c.id)));
    renderClientesLista();
  });
  document.getElementById("btnDestildarClientes").addEventListener("click", () => {
    selClientes.clear();
    renderClientesLista();
  });
  actualizarSeleccionClientes();
}

// Actualiza el contador y el texto del botón "Imprimir lista".
function actualizarSeleccionClientes() {
  const n = selClientes.size;
  const cant = document.getElementById("clientesSelCant");
  if (cant) cant.textContent = n
    ? `${n} marcado${n === 1 ? "" : "s"} · se imprimen solo ${n === 1 ? "ese" : "esos"}`
    : "Sin marcar: se imprimen todos los que se ven";
  const btn = document.getElementById("btnImprimirLista");
  if (btn) {
    if (btn.dataset.txtOriginal === undefined) btn.dataset.txtOriginal = btn.textContent;
    btn.textContent = n ? `Imprimir marcados (${n})` : btn.dataset.txtOriginal;
  }
}

// Clientes que salen en el PDF: los marcados (en el orden elegido) o, si no hay ninguno, los que se ven.
function clientesParaImprimir() {
  if (!selClientes.size) return clientesFiltrados();
  const orden = document.getElementById("listaOrden").value;
  return ordenarClientes(clientesCache.filter((c) => selClientes.has(String(c.id))), orden);
}

// ===================================================================
// ELIMINAR CLIENTE (borra también todos sus remitos)
// ===================================================================
async function eliminarClienteActual() {
  const c = clienteFichaActual;
  if (!c) return;

  const { count, error: errCount } = await sb
    .from("remitos")
    .select("id", { count: "exact", head: true })
    .eq("cliente_id", c.id);
  if (errCount) { alert("Error: " + errCount.message); return; }

  const aviso = count > 0
    ? `¿Eliminar a "${c.nombre}" y sus ${count} remito${count === 1 ? "" : "s"}? No se puede deshacer.`
    : `¿Eliminar a "${c.nombre}"? No se puede deshacer.`;
  if (!confirm(aviso)) return;

  // Los remitos van primero (sus ítems se borran en cascada)
  const { error: errRemitos } = await sb.from("remitos").delete().eq("cliente_id", c.id);
  if (errRemitos) { alert("Error al borrar los remitos: " + errRemitos.message); return; }

  const { error: errCliente } = await sb.from("clientes").delete().eq("id", c.id);
  if (errCliente) { alert("Error al borrar el cliente: " + errCliente.message); return; }

  // Si estaba elegido en "Nuevo remito", lo quito
  if (clienteActual && clienteActual.id === c.id) {
    clienteActual = null;
    document.getElementById("clienteSeleccionado").classList.add("hidden");
    document.getElementById("btnVerTopCliente").classList.add("hidden");
    document.getElementById("clienteBuscar").classList.remove("hidden");
  }

  clienteFichaActual = null;
  document.getElementById("clienteFicha").classList.add("hidden");
  document.getElementById("clienteFichaVacio").classList.remove("hidden");
  await cargarClientes();
}

// ===================================================================
// FUSIONAR CLIENTES (junta dos fichas del mismo cliente en una sola)
// Pasa todos los remitos del duplicado al cliente que se mantiene y borra el duplicado.
// ===================================================================
function setupFusionarCliente() {
  const ref = document.getElementById("btnEditarCliente");
  if (!ref || document.getElementById("btnFusionarCliente")) return;
  const btn = document.createElement("button");
  btn.id = "btnFusionarCliente";
  btn.type = "button";
  btn.className = ref.className;
  btn.textContent = "Fusionar con otro…";
  ref.insertAdjacentElement("afterend", btn);
  btn.addEventListener("click", abrirFusionCliente);
}

async function contarRemitosCliente(id) {
  const { count } = await sb.from("remitos").select("id", { count: "exact", head: true }).eq("cliente_id", id);
  return count || 0;
}

function abrirFusionCliente() {
  const a = clienteFichaActual;
  if (!a) return;
  const previo = document.getElementById("modalFusion");
  if (previo) previo.remove();

  const ov = document.createElement("div");
  ov.id = "modalFusion";
  ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:9999;padding:16px;";
  ov.innerHTML = `
    <div style="background:#fff;color:#222;border-radius:10px;padding:20px;max-width:480px;width:100%;max-height:90vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.3);font-size:14px;">
      <h3 style="margin:0 0 6px">Fusionar clientes</h3>
      <p style="margin:0 0 12px">Cliente actual: <strong>#${a.numero ?? "—"} ${esc(a.nombre)}</strong>.<br>Elegí el otro cliente (el duplicado) para juntarlos.</p>
      <input id="fusionBuscar" type="text" placeholder="Buscar por nombre o dirección..." style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;">
      <select id="fusionLista" size="7" style="width:100%;box-sizing:border-box;padding:4px;"></select>
      <div id="fusionOpciones" style="margin-top:12px;"></div>
      <p id="fusionMsg" style="color:#b00020;margin:8px 0 0;min-height:1em;"></p>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
        <button type="button" id="fusionCancelar">Cancelar</button>
        <button type="button" id="fusionConfirmar" disabled>Fusionar</button>
      </div>
    </div>`;
  document.body.appendChild(ov);

  const buscar = ov.querySelector("#fusionBuscar");
  const lista = ov.querySelector("#fusionLista");
  const opciones = ov.querySelector("#fusionOpciones");
  const msg = ov.querySelector("#fusionMsg");
  const confirmar = ov.querySelector("#fusionConfirmar");
  let otro = null;

  const pintarLista = () => {
    const q = buscar.value.trim().toLowerCase();
    const cand = clientesCache
      .filter((c) => c.id !== a.id)
      .filter((c) => (c.nombre || "").toLowerCase().includes(q) || (c.direccion || "").toLowerCase().includes(q))
      .sort((x, y) => _cmp(x.nombre, y.nombre));
    lista.innerHTML = cand.map((c) =>
      `<option value="${esc(c.id)}">#${c.numero ?? "—"} ${esc(c.nombre)}${c.direccion ? " — " + esc(c.direccion) : ""}</option>`).join("");
  };
  pintarLista();
  buscar.addEventListener("input", pintarLista);
  buscar.focus();

  lista.addEventListener("change", async () => {
    otro = clientesCache.find((c) => String(c.id) === lista.value) || null;
    msg.textContent = "";
    if (!otro) { opciones.innerHTML = ""; confirmar.disabled = true; return; }
    opciones.innerHTML = "Cargando...";
    const [nA, nB] = await Promise.all([contarRemitosCliente(a.id), contarRemitosCliente(otro.id)]);
    opciones.innerHTML = `
      <p style="margin:0 0 6px"><strong>¿Con cuál nombre te quedás?</strong></p>
      <label style="display:block;margin-bottom:6px;"><input type="radio" name="fusionMantener" value="a" checked>
        #${a.numero ?? "—"} ${esc(a.nombre)} <small>(${nA} remito${nA === 1 ? "" : "s"}${a.direccion ? " · " + esc(a.direccion) : ""})</small></label>
      <label style="display:block;margin-bottom:8px;"><input type="radio" name="fusionMantener" value="b">
        #${otro.numero ?? "—"} ${esc(otro.nombre)} <small>(${nB} remito${nB === 1 ? "" : "s"}${otro.direccion ? " · " + esc(otro.direccion) : ""})</small></label>
      <small>Los remitos de los dos quedan en el cliente que elijas y el otro se elimina. Si al que queda le falta teléfono, dirección o notas, se completan con los del otro. No se puede deshacer.</small>`;
    confirmar.disabled = false;
  });

  const cerrar = () => ov.remove();
  ov.querySelector("#fusionCancelar").addEventListener("click", cerrar);
  ov.addEventListener("click", (e) => { if (e.target === ov) cerrar(); });

  confirmar.addEventListener("click", async () => {
    if (!otro) return;
    const mantenerA = (ov.querySelector('input[name="fusionMantener"]:checked') || {}).value !== "b";
    const keep = mantenerA ? a : otro;
    const drop = mantenerA ? otro : a;
    if (!confirm(`¿Fusionar "${drop.nombre}" dentro de "${keep.nombre}"?\n\n"${drop.nombre}" se elimina y sus remitos pasan a "${keep.nombre}". No se puede deshacer.`)) return;
    confirmar.disabled = true;
    msg.style.color = "#555";
    msg.textContent = "Fusionando...";
    const ok = await ejecutarFusion(keep, drop, msg);
    if (ok) cerrar(); else confirmar.disabled = false;
  });
}

async function ejecutarFusion(keep, drop, msg) {
  msg.style.color = "#b00020";

  // 1) Pasar los remitos del duplicado al cliente que se mantiene
  const { error: eRem } = await sb.from("remitos").update({ cliente_id: keep.id }).eq("cliente_id", drop.id);
  if (eRem) { msg.textContent = "Error al pasar los remitos: " + eRem.message; return false; }

  // 2) Completar datos faltantes del que se mantiene
  const campos = {};
  ["telefono", "direccion"].forEach((k) => {
    if (!String(keep[k] || "").trim() && String(drop[k] || "").trim()) campos[k] = drop[k];
  });
  const nk = String(keep.notas || "").trim(), nd = String(drop.notas || "").trim();
  if (!nk && nd) campos.notas = drop.notas;
  else if (nk && nd && nk !== nd) campos.notas = nk + "\n" + nd;
  if (Object.keys(campos).length) {
    const { error: eUp } = await sb.from("clientes").update(campos).eq("id", keep.id);
    if (eUp) { msg.textContent = "Los remitos ya se pasaron, pero falló completar los datos: " + eUp.message; return false; }
  }

  // 3) Borrar el duplicado (ya sin remitos)
  const { error: eDel } = await sb.from("clientes").delete().eq("id", drop.id);
  if (eDel) { msg.textContent = "Los remitos ya se pasaron, pero no se pudo borrar el duplicado: " + eDel.message + ". Borralo a mano desde su ficha."; return false; }

  // 4) Refrescar pantalla
  const keepActualizado = { ...keep, ...campos };
  if (clienteActual && clienteActual.id === drop.id) seleccionarCliente(keepActualizado);
  await cargarClientes();
  const fresco = clientesCache.find((c) => c.id === keep.id);
  if (fresco) await abrirFichaCliente(fresco);
  return true;
}

async function cargarClientes() {
  const { data: clientes, error } = await sb.from("clientes").select("*").order("nombre");
  if (error) { console.error(error); return; }

  // Trae todos los remitos en tandas (Supabase corta en 1000 filas por consulta).
  const remitos = [];
  for (let desde = 0; ; desde += 1000) {
    const { data, error: errRemitos } = await sb
      .from("remitos")
      .select("cliente_id, fecha, total")
      .order("id")
      .range(desde, desde + 999);
    if (errRemitos) { console.error(errRemitos); break; }
    remitos.push(...(data || []));
    if (!data || data.length < 1000) break;
  }

  const ultimaFechaPorCliente = {};
  const totalPorCliente = {};
  remitos.forEach((r) => {
    if (!ultimaFechaPorCliente[r.cliente_id] || r.fecha > ultimaFechaPorCliente[r.cliente_id]) {
      ultimaFechaPorCliente[r.cliente_id] = r.fecha;
    }
    totalPorCliente[r.cliente_id] = (totalPorCliente[r.cliente_id] || 0) + Number(r.total || 0);
  });

  clientesCache = clientes.map((c) => ({
    ...c,
    _ultimaFecha: ultimaFechaPorCliente[c.id] || null,
    _totalComprado: totalPorCliente[c.id] || 0,
  }));

  // Más recientes primero; sin compras, al final.
  clientesCache.sort((a, b) => {
    if (!a._ultimaFecha && !b._ultimaFecha) return a.nombre.localeCompare(b.nombre);
    if (!a._ultimaFecha) return 1;
    if (!b._ultimaFecha) return -1;
    return b._ultimaFecha.localeCompare(a._ultimaFecha);
  });

  // Si un cliente tildado ya no existe (se eliminó o fusionó), se destilda.
  const idsVigentes = new Set(clientesCache.map((c) => String(c.id)));
  [...selClientes].forEach((k) => { if (!idsVigentes.has(k)) selClientes.delete(k); });

  renderClientesLista();
}

const _cmp = (a, b) => String(a || "").localeCompare(String(b || ""), "es", { sensitivity: "base", numeric: true });

function ordenarClientes(arr, orden) {
  const copia = [...arr];
  if (orden === "alfa") {
    copia.sort((a, b) => _cmp(a.nombre, b.nombre));
  } else if (orden === "direccion") {
    copia.sort((a, b) => {
      if (!a.direccion && !b.direccion) return _cmp(a.nombre, b.nombre);
      if (!a.direccion) return 1;
      if (!b.direccion) return -1;
      return _cmp(a.direccion, b.direccion) || _cmp(a.nombre, b.nombre);
    });
  } else if (orden === "compra") { // mayor $ comprado primero
    copia.sort((a, b) => (b._totalComprado - a._totalComprado) || _cmp(a.nombre, b.nombre));
  } else { // "ultima": más reciente primero, sin compras al final
    copia.sort((a, b) => {
      if (!a._ultimaFecha && !b._ultimaFecha) return _cmp(a.nombre, b.nombre);
      if (!a._ultimaFecha) return 1;
      if (!b._ultimaFecha) return -1;
      return b._ultimaFecha.localeCompare(a._ultimaFecha);
    });
  }
  return copia;
}

// Clientes que pasan el filtro (nombre o dirección), en el orden elegido.
function clientesFiltrados() {
  const q = document.getElementById("clientesFiltro").value.trim().toLowerCase();
  const orden = document.getElementById("listaOrden").value;
  const filtrados = clientesCache.filter((c) =>
    (c.nombre || "").toLowerCase().includes(q) || (c.direccion || "").toLowerCase().includes(q));
  return ordenarClientes(filtrados, orden);
}

const ETIQUETA_ORDEN = { alfa: "alfabético (A–Z)", direccion: "por dirección", ultima: "por última venta", compra: "por mayor compra ($)" };

function construirPDFListaClientes() {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const orden = document.getElementById("listaOrden").value;
  const lista = clientesParaImprimir();

  const cabecera = (y) => {
    doc.setFontSize(9);
    doc.setFont(undefined, "bold");
    doc.text("#", 14, y);
    doc.text("Cliente", 24, y);
    doc.text("Dirección", 78, y);
    doc.text("Teléfono", 142, y);
    doc.text("Última venta", 196, y, { align: "right" });
    doc.setFont(undefined, "normal");
    doc.line(14, y + 2, 196, y + 2);
    return y + 8;
  };

  doc.setFontSize(16);
  doc.text("Lista de clientes", 14, 18);
  doc.setFontSize(9);
  const detalleMarcados = selClientes.size ? " (marcados)" : "";
  doc.text(`Orden: ${ETIQUETA_ORDEN[orden]}  ·  ${lista.length} cliente${lista.length === 1 ? "" : "s"}${detalleMarcados}  ·  ${fechaHoyLocal()}`, 14, 25);

  let y = cabecera(34);
  doc.setFontSize(9);
  lista.forEach((c) => {
    const nom = doc.splitTextToSize(String(c.nombre || ""), 50);
    const dir = doc.splitTextToSize(String(c.direccion || "—"), 60);
    const lineas = Math.max(nom.length, dir.length);
    if (y + lineas * 4.5 > 285) { doc.addPage(); y = cabecera(20); doc.setFontSize(9); }
    doc.text(String(c.numero ?? "—"), 14, y);
    doc.text(nom, 24, y);
    doc.text(dir, 78, y);
    doc.text(String(c.telefono || "—"), 142, y);
    doc.text(c._ultimaFecha || "sin compras", 196, y, { align: "right" });
    y += lineas * 4.5 + 2;
  });
  return doc;
}

function renderClientesLista() {
  const q = document.getElementById("clientesFiltro").value.trim().toLowerCase();
  const lista = document.getElementById("clientesLista");
  lista.innerHTML = "";
  clientesFiltrados()
    .forEach((c) => {
      const li = document.createElement("li");
      const dias = diasDesde(c._ultimaFecha);
      let sub = c._ultimaFecha
        ? `hace ${dias} día${dias === 1 ? "" : "s"}`
        : "sin compras";
      if (document.getElementById("listaOrden").value === "compra") sub = `${money(c._totalComprado)} comprado · ${sub}`;
      const marcado = selClientes.has(String(c.id));
      li.innerHTML = `<div style="display:flex;gap:10px;align-items:flex-start;"><input type="checkbox" class="cli-chk" ${marcado ? "checked" : ""} title="Marcar para imprimir" style="flex:none;width:18px;height:18px;margin:3px 0 0;cursor:pointer;"><div style="flex:1;min-width:0;"><div class="cliente-li-nombre">#${c.numero ?? "—"} ${esc(c.nombre)}${etiquetaProveedor(c)}</div><div class="cliente-li-dir">${esc(c.direccion || "sin dirección")}</div><div class="cliente-li-sub">${sub}</div></div></div>`;
      if (clienteFichaActual && clienteFichaActual.id === c.id) li.classList.add("active");
      const chk = li.querySelector(".cli-chk");
      chk.addEventListener("click", (e) => {
        e.stopPropagation(); // tildar no abre la ficha del cliente
        const k = String(c.id);
        if (chk.checked) selClientes.add(k); else selClientes.delete(k);
        actualizarSeleccionClientes();
      });
      li.addEventListener("click", () => abrirFichaCliente(c));
      lista.appendChild(li);
    });
  actualizarSeleccionClientes();
}

async function abrirFichaCliente(c) {
  clienteFichaActual = c;
  renderClientesLista();
  document.getElementById("clienteFichaVacio").classList.add("hidden");
  document.getElementById("clienteFicha").classList.remove("hidden");

  document.getElementById("fichaNombre").textContent = `#${c.numero ?? "—"} ${c.nombre}${esProveedor(c) ? " · Proveedor" : ""}`;
  document.getElementById("fichaTelefono").textContent = c.telefono || "—";
  document.getElementById("fichaDireccion").textContent = c.direccion || "—";
  document.getElementById("fichaNotas").textContent = c.notas || "—";

  const { data: remitos, error } = await sb
    .from("remitos")
    .select("id, fecha, total, remito_items(codigo, descripcion, cantidad, precio_unitario, costo_unitario)")
    .eq("cliente_id", c.id)
    .order("fecha", { ascending: false });

  if (error) { console.error(error); return; }

  document.getElementById("fichaTotalRemitos").textContent = remitos.length;
  document.getElementById("fichaTotalComprado").textContent = money(remitos.reduce((s, r) => s + Number(r.total), 0));
  document.getElementById("fichaUltimaCompra").textContent = remitos[0] ? remitos[0].fecha : "—";
  document.getElementById("fichaUtilidad").textContent = money(remitos.reduce((s, r) => s + utilidadItems(r.remito_items), 0));

  // top productos
  const conteo = {};
  remitos.forEach((r) => {
    (r.remito_items || []).forEach((it) => {
      if (esLineaDescuento(it)) return;
      const key = it.descripcion;
      conteo[key] = (conteo[key] || 0) + Number(it.cantidad);
    });
  });
  const top = Object.entries(conteo).sort((a, b) => b[1] - a[1]);
  const topBody = document.querySelector("#fichaTopProductos tbody");
  topBody.innerHTML = top.length
    ? top.map(([nombre, cant]) => `<tr><td>${nombre}</td><td class="num">${cant}</td></tr>`).join("")
    : `<tr><td colspan="2" class="empty-row">Sin datos todavía</td></tr>`;

  // historial de remitos
  const histBody = document.querySelector("#fichaHistorial tbody");
  histBody.innerHTML = remitos.length
    ? remitos.map((r) => `<tr>
        <td>${r.fecha}</td>
        <td class="num">${money(r.total)}</td>
        <td class="row-actions">
          <button class="icon-btn" data-action="edit" data-id="${r.id}" title="Editar">✎</button>
          <button class="icon-btn" data-action="print" data-id="${r.id}" title="Imprimir">🖨</button>
          <button class="icon-btn" data-action="pdf" data-id="${r.id}" title="Descargar PDF">⬇</button>
          <button class="row-remove" data-action="del" data-id="${r.id}" title="Borrar remito">✕</button>
        </td>
      </tr>`).join("")
    : `<tr><td colspan="3" class="empty-row">Sin remitos todavía</td></tr>`;
  histBody.querySelectorAll("[data-action]").forEach((btn) => {
    const id = btn.dataset.id;
    if (btn.dataset.action === "edit") btn.addEventListener("click", () => editarRemito(id));
    if (btn.dataset.action === "print") btn.addEventListener("click", () => reimprimirRemito(id));
    if (btn.dataset.action === "pdf") btn.addEventListener("click", () => redescargarRemito(id));
    if (btn.dataset.action === "del") btn.addEventListener("click", () => borrarRemito(id, async () => {
      await abrirFichaCliente(c);
      await cargarClientes();
    }));
  });
}

// ===================================================================
// HISTORIAL (tab)
// ===================================================================
function setupHistorial() {
  document.getElementById("historialFiltro").addEventListener("input", cargarHistorial);
  document.getElementById("btnComprasGlobales").addEventListener("click", mostrarComprasGlobales);
  document.getElementById("modalTopX").addEventListener("click", () => {
    document.getElementById("modalTop").classList.add("hidden");
  });
}

// Compras globales: todos los productos de todos los remitos, de mayor a menor cantidad.
// Se excluye a los proveedores (personas con tipo "proveedor").
async function mostrarComprasGlobales() {
  document.getElementById("modalTopTitulo").textContent = "Compras globales (sin proveedores)";
  const tbody = document.querySelector("#modalTopTabla tbody");
  tbody.innerHTML = `<tr><td colspan="2" class="empty-row">Cargando...</td></tr>`;
  document.getElementById("modalTop").classList.remove("hidden");

  const conteo = {};
  const paso = 500;
  for (let desde = 0; ; desde += paso) {
    const { data, error } = await sb
      .from("remitos")
      .select("id, clientes(nombre, tipo), remito_items(descripcion, cantidad)")
      .order("id")
      .range(desde, desde + paso - 1);
    if (error) {
      tbody.innerHTML = `<tr><td colspan="2" class="empty-row">Error: ${esc(error.message)}</td></tr>`;
      return;
    }
    (data || []).forEach((r) => {
      if (esProveedor(r.clientes)) return;
      (r.remito_items || []).forEach((it) => {
        if (esLineaDescuento(it)) return;
        conteo[it.descripcion] = (conteo[it.descripcion] || 0) + Number(it.cantidad);
      });
    });
    if (!data || data.length < paso) break;
  }

  const lista = Object.entries(conteo).sort((a, b) => b[1] - a[1]);
  tbody.innerHTML = lista.length
    ? lista.map(([n, cant]) => `<tr><td>${esc(n)}</td><td class="num">${cant}</td></tr>`).join("")
    : `<tr><td colspan="2" class="empty-row">Sin compras registradas todavía</td></tr>`;
}

async function cargarHistorial() {
  const q = document.getElementById("historialFiltro").value.trim();
  let query = sb
    .from("remitos")
    .select("id, fecha, total, created_at, clientes(nombre, direccion), remito_items(codigo, descripcion, cantidad, precio_unitario, costo_unitario)")
    .order("fecha", { ascending: false })
    .order("created_at", { ascending: true });

  if (q) {
    const qs = q.replace(/[,()%]/g, " ");
    const { data: cls, error: errCl } = await sb
      .from("clientes")
      .select("id")
      .or(`nombre.ilike.%${qs}%,direccion.ilike.%${qs}%`);
    if (errCl) { console.error(errCl); return; }
    query = query.in("cliente_id", (cls || []).map((c) => c.id)).limit(1000);
  } else {
    query = query.limit(200);
  }

  const { data, error } = await query;
  if (error) { console.error(error); return; }

  const filtrados = q
    ? data.filter((r) => {
        const t = q.toLowerCase();
        return (r.clientes?.nombre || "").toLowerCase().includes(t) || (r.clientes?.direccion || "").toLowerCase().includes(t);
      })
    : data;

  // Agrupa por fecha (días más recientes primero; dentro de cada día, en el orden en que se hicieron).
  const dias = [];
  filtrados.forEach((r) => {
    let dia = dias[dias.length - 1];
    if (!dia || dia.fecha !== r.fecha) { dia = { fecha: r.fecha, remitos: [] }; dias.push(dia); }
    dia.remitos.push(r);
  });

  const etiquetaDia = (f) => {
    const t = new Date(f + "T00:00:00").toLocaleDateString("es-UY", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    return t.charAt(0).toUpperCase() + t.slice(1);
  };
  const horaDe = (iso) => iso ? new Date(iso).toLocaleTimeString("es-UY", { hour: "2-digit", minute: "2-digit" }) : "";

  const body = document.getElementById("historialLista");
  const detalleHTML = (r) => {
    const its = r.remito_items || [];
    if (!its.length) return `<p class="empty-row">Este remito no tiene productos cargados.</p>`;
    const conCosto = its.filter((it) => it.costo_unitario != null).length;
    const etiquetaUtil = conCosto === 0
      ? `Utilidad estimada (${Math.round(MARGEN_ESTIMADO * 100)}%)`
      : conCosto === its.length ? "Utilidad (costos cargados)" : `Utilidad (costos cargados; ${Math.round(MARGEN_ESTIMADO * 100)}% en el resto)`;
    return `<table class="items-table detalle-table">
        <thead><tr><th>Código</th><th>Descripción</th><th class="num">Cant.</th><th class="num">Precio</th><th class="num">Subtotal</th></tr></thead>
        <tbody>${its.map((it) => `<tr>
          <td>${esc(it.codigo || "—")}</td>
          <td>${esc(it.descripcion)}</td>
          <td class="num">${esc(Number(it.cantidad))}</td>
          <td class="num">${money(Number(it.precio_unitario))}</td>
          <td class="num">${money(Number(it.cantidad) * Number(it.precio_unitario))}</td>
        </tr>`).join("")}</tbody>
        <tfoot><tr><td colspan="4" class="num"><strong>Total</strong></td><td class="num"><strong>${money(r.total)}</strong></td></tr>
          <tr><td colspan="4" class="num">${etiquetaUtil}</td><td class="num">${money(utilidadItems(its))}</td></tr></tfoot>
      </table>`;
  };

  body.innerHTML = dias.length
    ? dias.map((d) => {
        const totalDia = d.remitos.reduce((acc, r) => acc + Number(r.total || 0), 0);
        const utilDia = d.remitos.reduce((acc, r) => acc + utilidadItems(r.remito_items), 0);
        const n = d.remitos.length;
        return `<div class="dia-bloque">
          <div class="dia-header">
            <span class="dia-fecha">${esc(etiquetaDia(d.fecha))}</span>
            <span class="dia-resumen">${n} remito${n === 1 ? "" : "s"} · Total del día ${money(totalDia)} · Utilidad ${money(utilDia)}</span>
          </div>
          ${d.remitos.map((r) => {
            const cant = (r.remito_items || []).length;
            return `<div class="remito-card">
            <div class="remito-head" data-toggle="${r.id}" role="button" tabindex="0" aria-expanded="false">
              <span class="remito-flecha">▸</span>
              <span class="hora">${esc(horaDe(r.created_at))}</span>
              <span class="remito-cliente"><strong>${esc(r.clientes?.nombre || "—")}</strong><br><small class="dir-sub">${esc(r.clientes?.direccion || "sin dirección")} · ${cant} producto${cant === 1 ? "" : "s"}</small></span>
              <span class="remito-total">${money(r.total)}</span>
              <span class="row-actions">
                <button class="icon-btn" data-action="edit" data-id="${r.id}" title="Editar">✎</button>
                <button class="icon-btn" data-action="print" data-id="${r.id}" title="Imprimir">🖨</button>
                <button class="icon-btn" data-action="pdf" data-id="${r.id}" title="Descargar PDF">⬇</button>
                <button class="row-remove" data-action="del" data-id="${r.id}" title="Borrar remito">✕</button>
              </span>
            </div>
            <div class="remito-detalle hidden">${detalleHTML(r)}</div>
          </div>`;
          }).join("")}
        </div>`;
      }).join("")
    : `<p class="empty-row">No hay remitos todavía</p>`;

  // Abrir / cerrar el detalle de cada remito
  body.querySelectorAll(".remito-head").forEach((head) => {
    const alternar = () => {
      const detalle = head.parentElement.querySelector(".remito-detalle");
      const abierto = detalle.classList.toggle("hidden") === false;
      head.setAttribute("aria-expanded", abierto ? "true" : "false");
      head.querySelector(".remito-flecha").textContent = abierto ? "▾" : "▸";
      head.parentElement.classList.toggle("abierto", abierto);
    };
    head.addEventListener("click", (e) => { if (!e.target.closest("button")) alternar(); });
    head.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && !e.target.closest("button")) { e.preventDefault(); alternar(); }
    });
  });
  body.querySelectorAll("[data-action]").forEach((btn) => {
    const id = btn.dataset.id;
    if (btn.dataset.action === "edit") btn.addEventListener("click", () => editarRemito(id));
    if (btn.dataset.action === "print") btn.addEventListener("click", () => reimprimirRemito(id));
    if (btn.dataset.action === "pdf") btn.addEventListener("click", () => redescargarRemito(id));
    if (btn.dataset.action === "del") btn.addEventListener("click", () => borrarRemito(id, cargarHistorial));
  });
}

// ===================================================================
// RESUMEN (tab): ventas y utilidades por período, total o de un cliente
// ===================================================================
function setupResumen() {
  const hoy = fechaHoyLocal();
  document.getElementById("resDesde").value = hoy.slice(0, 8) + "01"; // primer día del mes
  document.getElementById("resHasta").value = hoy;
  document.getElementById("btnResumen").addEventListener("click", cargarResumen);
  document.getElementById("resCliente").addEventListener("change", cargarResumen);
}

function poblarClientesResumen() {
  const sel = document.getElementById("resCliente");
  const actual = sel.value;
  const lista = [...clientesCache].sort((a, b) => _cmp(a.nombre, b.nombre));
  sel.innerHTML = `<option value="">Todos los clientes</option>` +
    lista.map((c) => `<option value="${esc(c.id)}">${esc(c.nombre)}</option>`).join("");
  sel.value = actual;
}

// Crea (una sola vez) un bloque extra dentro de la pestaña Resumen.
function asegurarDivResumen(id, ref, pos) {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    ref.insertAdjacentElement(pos, el);
  }
  return el;
}

async function cargarResumen() {
  poblarClientesResumen();
  const desde = document.getElementById("resDesde").value;
  const hasta = document.getElementById("resHasta").value;
  const clienteId = document.getElementById("resCliente").value;
  const msg = document.getElementById("resumenMsg");
  const totales = document.getElementById("resumenTotales");
  const porCliente = document.getElementById("resumenPorCliente");
  const avisos = asegurarDivResumen("resumenAvisos", totales, "afterend");
  const porProv = asegurarDivResumen("resumenPorProveedor", porCliente, "afterend");

  if (desde && hasta && desde > hasta) {
    msg.textContent = "La fecha Desde es posterior a la fecha Hasta.";
    totales.innerHTML = ""; porCliente.innerHTML = ""; avisos.innerHTML = ""; porProv.innerHTML = "";
    return;
  }
  msg.textContent = "Cargando...";

  const remitos = [];
  const paso = 500;
  for (let ini = 0; ; ini += paso) {
    let q = sb
      .from("remitos")
      .select("id, fecha, total, cliente_id, clientes(nombre, tipo), remito_items(codigo, descripcion, cantidad, precio_unitario, costo_unitario, costo_estimado)")
      .order("id")
      .range(ini, ini + paso - 1);
    if (desde) q = q.gte("fecha", desde);
    if (hasta) q = q.lte("fecha", hasta);
    if (clienteId) q = q.eq("cliente_id", clienteId);
    const { data, error } = await q;
    if (error) { msg.textContent = "Error: " + error.message; return; }
    remitos.push(...(data || []));
    if (!data || data.length < paso) break;
  }

  // En "Todos" se excluye a los proveedores. Si se elige una persona puntual, se muestra tal cual.
  const validos = clienteId ? remitos : remitos.filter((r) => !esProveedor(r.clientes));

  let ventas = 0, utilidad = 0;
  const porC = {};
  validos.forEach((r) => {
    const v = Number(r.total || 0);
    const u = utilidadItems(r.remito_items);
    ventas += v; utilidad += u;
    const k = r.cliente_id;
    if (!porC[k]) porC[k] = { nombre: r.clientes?.nombre || "—", remitos: 0, ventas: 0, utilidad: 0, lista: [] };
    porC[k].remitos += 1; porC[k].ventas += v; porC[k].utilidad += u;
    porC[k].lista.push({ id: r.id, fecha: r.fecha || "", total: v, utilidad: u });
  });

  msg.textContent = validos.length ? "" : "No hay remitos en ese período.";
  totales.innerHTML = `
    <div class="stat"><strong>${validos.length}</strong><span>remitos</span></div>
    <div class="stat"><strong>${money(ventas)}</strong><span>ventas</span></div>
    <div class="stat"><strong>${money(ventas - utilidad)}</strong><span>costo</span></div>
    <div class="stat"><strong>${money(utilidad)}</strong><span>utilidad</span></div>`;

  // Precisión: cuántas líneas no tienen costo real + utilidad agrupada por proveedor
  let sinCosto = 0, estimados = 0;
  const porP = {};
  validos.forEach((r) => (r.remito_items || []).forEach((it) => {
    if (it.costo_unitario == null) sinCosto++;
    else if (it.costo_estimado) estimados++;
    const m = mapaProv[claveProd(it.codigo, it.descripcion)];
    const pr = m && m.proveedor_id != null ? proveedores.find((x) => x.id === m.proveedor_id) : null;
    const nombreProv = esLineaDescuento(it) ? "Descuentos contado" : (pr ? pr.nombre : "(sin proveedor)");
    if (!porP[nombreProv]) porP[nombreProv] = { ventas: 0, utilidad: 0 };
    porP[nombreProv].ventas += (Number(it.cantidad) || 0) * (Number(it.precio_unitario) || 0);
    porP[nombreProv].utilidad += utilidadItems([it]);
  }));

  const partes = [];
  if (sinCosto) partes.push(`${sinCosto} línea${sinCosto === 1 ? "" : "s"} sin costo cargado (se estima con ${Math.round(MARGEN_ESTIMADO * 100)}% de utilidad)`);
  if (estimados) partes.push(`${estimados} línea${estimados === 1 ? "" : "s"} con costo estimado (remitos anteriores a los proveedores)`);
  avisos.innerHTML = partes.length
    ? `<p style="margin:8px 0;padding:6px 10px;background:#fff8e1;border-radius:6px;font-size:13px;">⚠ ${partes.join(" · ")}</p>`
    : "";

  const filasProv = Object.entries(porP).sort((a, b) => b[1].ventas - a[1].ventas);
  porProv.innerHTML = validos.length && filasProv.length
    ? `<h3>Por proveedor</h3>
       <p style="margin:0 0 6px;font-size:12px;color:#777;">Según el proveedor asignado hoy a cada producto.</p>
       <table class="items-table">
         <thead><tr><th>Proveedor</th><th class="num">Ventas</th><th class="num">Utilidad</th><th class="num">% utilidad</th></tr></thead>
         <tbody>${filasProv.map(([n, f]) => `<tr><td>${esc(n)}</td><td class="num">${money(f.ventas)}</td><td class="num">${money(f.utilidad)}</td><td class="num">${f.ventas > 0 ? (f.utilidad / f.ventas * 100).toFixed(1) + "%" : "—"}</td></tr>`).join("")}</tbody>
       </table>`
    : "";

  if (clienteId) { porCliente.innerHTML = ""; return; }
  const filas = Object.entries(porC).sort((a, b) => b[1].ventas - a[1].ventas);
  const celda = "padding:3px 6px;";
  porCliente.innerHTML = filas.length
    ? `<h3>Por cliente</h3>
       <p style="margin:0 0 6px;font-size:12px;color:#777;">Tocá un cliente para ver sus remitos.</p>
       <table class="items-table">
         <thead><tr><th>Cliente</th><th class="num">Remitos</th><th class="num">Ventas</th><th class="num">Utilidad</th></tr></thead>
         <tbody>${filas.map(([k, f]) => {
           f.lista.sort((x, y) => String(y.fecha).localeCompare(String(x.fecha)) || String(y.id).localeCompare(String(x.id)));
           const det = f.lista.map((r) => `<tr><td style="${celda}">${esc(r.fecha)}</td><td class="num" style="${celda}">${money(r.total)}</td><td class="num" style="${celda}">${money(r.utilidad)}</td></tr>`).join("");
           return `<tr class="res-fila" style="cursor:pointer;"><td><span class="res-caret">▸</span> ${esc(f.nombre)}</td><td class="num">${f.remitos}</td><td class="num">${money(f.ventas)}</td><td class="num">${money(f.utilidad)}</td></tr>
             <tr class="res-detalle" style="display:none;"><td colspan="4" style="background:#f7f7f4;padding:6px 12px 10px 28px;">
               <table style="width:100%;font-size:13px;border-collapse:collapse;">
                 <thead><tr><th style="text-align:left;${celda}">Fecha</th><th style="text-align:right;${celda}">Total</th><th style="text-align:right;${celda}">Utilidad</th></tr></thead>
                 <tbody>${det}</tbody>
               </table>
             </td></tr>`;
         }).join("")}</tbody>
       </table>`
    : "";

  porCliente.querySelectorAll(".res-fila").forEach((tr) => {
    tr.addEventListener("click", () => {
      const det = tr.nextElementSibling;
      const abierto = det.style.display !== "none";
      det.style.display = abierto ? "none" : "table-row";
      tr.querySelector(".res-caret").textContent = abierto ? "▸" : "▾";
    });
  });
}

// ===================================================================
// PROVEEDORES: % por proveedor, asignación de productos y costo automático
// ===================================================================
// Clave con la que se identifica un producto: su código; si no tiene (artículos manuales), su nombre.
const claveProd = (codigo, nombre) =>
  String(codigo || "").trim()
    ? "c:" + String(codigo).trim()
    : "n:" + String(nombre || "").trim().toLowerCase();

// Costo unitario a partir del precio de lista y el % (según PCT_TIPO).
function costoDesdePct(precio, pct) {
  const p = Number(precio) || 0;
  const x = Number(pct);
  if (!isFinite(x)) return null;
  const c = PCT_TIPO === "costo" ? p * x / 100 : p * (1 - x / 100);
  return Math.round(c * 100) / 100;
}

// % que le corresponde a un producto: el propio (caso especial) o, si no, el de su proveedor.
function pctDeProducto(clave) {
  const m = mapaProv[clave];
  if (!m) return null;
  if (m.pct_propio != null) return Number(m.pct_propio);
  const pr = proveedores.find((x) => x.id === m.proveedor_id);
  return pr && pr.pct != null ? Number(pr.pct) : null;
}

// Proveedor sin % (ej. "Varios"): el costo se pone a mano en cada remito.
function esVarios(it) {
  const m = mapaProv[claveProd(it.codigo, it.descripcion)];
  if (!m || m.pct_propio != null || m.proveedor_id == null) return false;
  const pr = proveedores.find((x) => x.id === m.proveedor_id);
  return !!pr && pr.pct == null;
}
const requiereCosto = (it) => esVarios(it) && (it.costo == null || it.costo === "");

function costoAutomatico(codigo, nombre, precioLista) {
  const pct = pctDeProducto(claveProd(codigo, nombre));
  return pct == null ? null : costoDesdePct(precioLista, pct);
}

async function cargarProveedores() {
  const { data, error } = await sb.from("proveedores").select("id, nombre, pct").order("nombre");
  if (error) { console.error("No se pudieron cargar los proveedores:", error); return; }
  proveedores = (data || []).map((p) => ({ id: p.id, nombre: p.nombre, pct: p.pct == null ? null : Number(p.pct) }));

  const mapa = {};
  for (let desde = 0; ; desde += 1000) {
    const { data: filas, error: e2 } = await sb
      .from("producto_proveedor")
      .select("clave, proveedor_id, pct_propio")
      .order("clave")
      .range(desde, desde + 999);
    if (e2) { console.error("No se pudo cargar la asignación de productos:", e2); break; }
    (filas || []).forEach((f) => {
      mapa[f.clave] = { proveedor_id: f.proveedor_id, pct_propio: f.pct_propio == null ? null : Number(f.pct_propio) };
    });
    if (!filas || filas.length < 1000) break;
  }
  mapaProv = mapa;
  const tab = document.getElementById("tab-proveedores");
  if (tab && tab.classList.contains("active")) renderProveedores();
}

// Deja una persona tipo "proveedor" en la tabla clientes: si ya existe una con ese nombre la marca,
// y si no, la crea. Devuelve un texto de error, o null si salió bien.
async function asegurarPersonaProveedor(nombre) {
  const patron = nombre.replace(/[\\%_]/g, "\\$&");
  const { data: ex, error: e1 } = await sb.from("clientes").select("id").ilike("nombre", patron).limit(1);
  if (e1) return e1.message;
  const r = ex && ex.length
    ? await sb.from("clientes").update({ tipo: "proveedor" }).eq("id", ex[0].id)
    : await sb.from("clientes").insert({ nombre, telefono: "", direccion: "", notas: "", tipo: "proveedor" });
  if (r.error) return r.error.message;
  await cargarClientes();
  return null;
}

const selProv = new Set(); // claves de los productos tildados en la pestaña Proveedores
const MAX_FILAS_PROV = 150;
let provVista = "";        // qué se está viendo: "" = todos, "sin" = sin proveedor, o el id de un proveedor
let provVisibles = [];     // productos que se ven ahora (para contar los tildados)
let provMarcaBtn = null;   // marca elegida con los botones al ver un proveedor: null = ninguna todavía, "" = todas, MARCA_SIN = sin marca, o el nombre
const MARCA_SIN = "__sin__";
const viendoProveedor = () => !!provVista && provVista !== "sin" && provVista !== "ult";

// "Últimos cargados": los últimos ULTIMOS_N artículos agregados a mano en el Admin de pelsas-distribuidora
// que todavía no tienen proveedor (el Admin guarda la fecha y hora de carga en el id de cada artículo nuevo).
// Al asignarles proveedor salen de la lista y entran los siguientes.
const ULTIMOS_N = 20;
function codigosUltimosCargados() {
  const porCodigo = new Map(); // código -> fecha/hora de carga más reciente
  listaProductosUnicos().forEach((p) => {
    if (!p.ts || !p.codigo || tieneProveedor(p.clave)) return;
    const c = String(p.codigo);
    if ((porCodigo.get(c) || 0) < p.ts) porCodigo.set(c, p.ts);
  });
  return new Set([...porCodigo.entries()].sort((a, b) => b[1] - a[1]).slice(0, ULTIMOS_N).map((e) => e[0]));
}

function listaProductosUnicos() {
  const vistos = new Map();
  [...productosManuales, ...productos].forEach((p) => {
    const codigo = p.codigo;
    const k = claveProd(codigo, p.nombre);
    if (!vistos.has(k)) vistos.set(k, { clave: k, codigo, nombre: p.nombre, precio: p.precio, busqueda: p.busqueda || "", marca: p.marca || "", ts: p.ts || 0 });
    else {
      const v = vistos.get(k);
      if (!v.marca && p.marca) { v.marca = p.marca; v.busqueda = p.busqueda || v.busqueda; }
      if ((p.ts || 0) > v.ts) v.ts = p.ts;
    }
  });
  return [...vistos.values()];
}

const tieneProveedor = (clave) => { const m = mapaProv[clave]; return !!(m && m.proveedor_id != null); };

// Productos que pasan los tres filtros: vista (botones), marca y texto.
function productosFiltradosProv() {
  const q = document.getElementById("provBuscar").value.trim().toLowerCase();
  const tokens = q ? q.split(/\s+/) : [];
  const porProv = viendoProveedor();
  if (porProv && provMarcaBtn === null) return []; // con un proveedor elegido, los productos aparecen al clickear una marca
  const marca = porProv ? provMarcaBtn : document.getElementById("provMarca").value; // "" = todas las marcas
  const ultimos = provVista === "ult" ? codigosUltimosCargados() : null;
  const lista = listaProductosUnicos()
    .filter((p) => {
      if (ultimos) { if (!ultimos.has(String(p.codigo))) return false; }
      else if (marca === MARCA_SIN) { if (p.marca) return false; }
      else if (marca && p.marca !== marca) return false;
      if (tokens.length) {
        const texto = (p.codigo + " " + p.nombre + " " + p.busqueda).toLowerCase();
        if (!tokens.every((t) => texto.includes(t))) return false;
      }
      if (provVista === "sin") return !tieneProveedor(p.clave);
      if (provVista === "ult") return !tieneProveedor(p.clave);
      if (provVista) { const m = mapaProv[p.clave]; return !!(m && String(m.proveedor_id) === String(provVista)); }
      return true;
    });
  return lista.sort(ultimos ? (a, b) => (b.ts - a.ts) || _cmp(a.nombre, b.nombre) : (a, b) => _cmp(a.nombre, b.nombre));
}

function setupProveedores() {
  const nav = document.querySelector(".tabs");
  const main = document.querySelector("main");
  if (!nav || !main || document.getElementById("tab-proveedores")) return;

  const btn = document.createElement("button");
  btn.className = "tab-btn";
  btn.dataset.tab = "proveedores";
  btn.textContent = "Proveedores";
  nav.appendChild(btn);

  const etiquetaPct = PCT_TIPO === "costo" ? "% de costo sobre el precio de venta" : "% de utilidad sobre el precio de venta";
  const sec = document.createElement("section");
  sec.id = "tab-proveedores";
  sec.className = "tab-panel";
  sec.innerHTML = `
    <div class="card">
      <h2>Proveedores</h2>
      <p class="hint">Cada proveedor tiene su ${etiquetaPct}. Al agregar un producto al remito, el costo se calcula con el % de su proveedor (o con el % propio del producto, si lo tiene) y queda guardado en el remito: si después cambiás un %, los remitos ya hechos no se modifican. Si dejás el % vacío (por ejemplo en un proveedor "Varios"), el costo se pone a mano en cada remito.</p>
      <table class="items-table">
        <thead><tr><th>Proveedor</th><th class="num">%</th><th class="num">Productos</th><th></th></tr></thead>
        <tbody id="provLista"></tbody>
      </table>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
        <input id="provNombre" type="text" placeholder="Nombre del proveedor" autocomplete="off" style="flex:1;min-width:160px;">
        <input id="provPct" type="number" min="0" max="100" step="0.01" placeholder="%" style="width:90px;">
        <label style="display:flex;align-items:center;gap:6px;font-size:14px;"><input id="provComoPersona" type="checkbox" checked> Le hago remitos de compra</label>
        <button id="provAgregar" class="btn-primary" type="button">Agregar proveedor</button>
      </div>
      <p id="provMsg" class="msg"></p>
    </div>

    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <h2 style="margin:0;">Productos</h2>
        <button id="provNuevoToggle" class="btn-secondary" type="button">+ Producto nuevo</button>
      </div>

      <div id="provNuevoForm" style="display:none;margin-top:12px;padding:12px;background:#f7f7f4;border-radius:8px;">
        <p class="hint" style="margin-top:0;">Para productos que no están en el catálogo (por ejemplo textiles): se guardan con su precio de venta y su costo fijos y quedan disponibles en la búsqueda de los remitos. Si cargás uno con el mismo nombre, se actualizan sus valores.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input id="nuevoProdCodigo" type="text" placeholder="Nº de artículo (opcional)" autocomplete="off" style="width:190px;">
          <input id="nuevoProdNombre" type="text" placeholder="Nombre del producto" autocomplete="off" style="flex:1;min-width:200px;">
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
          <input id="nuevoProdPrecio" type="number" min="0" step="0.01" placeholder="Precio de venta" style="width:150px;">
          <input id="nuevoProdCosto" type="number" min="0" step="0.01" placeholder="Costo" style="width:150px;">
          <select id="nuevoProdProv" style="width:auto;min-width:180px;"></select>
          <button id="nuevoProdGuardar" class="btn-primary" type="button">Guardar producto</button>
        </div>
        <p id="nuevoProdMsg" class="msg"></p>
      </div>

      <p class="hint" style="margin-top:14px;">Elegí qué productos ver, tildalos y asignales un proveedor. Clic en un producto para editarlo.</p>
      <div id="provChips" style="display:flex;flex-wrap:wrap;"></div>
      <div id="provMarcasBtns" style="display:flex;flex-wrap:wrap;margin-bottom:4px;"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 10px;">
        <select id="provMarca" title="Marca de pelsas-distribuidora" style="width:auto;min-width:200px;"></select>
        <input id="provBuscar" type="text" placeholder="Buscar por código o nombre..." autocomplete="off" style="flex:1;min-width:200px;">
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px;">
        <span id="provResumen" class="hint" style="flex:1;min-width:180px;margin:0;"></span>
        <button id="provSelTodos" class="btn-secondary" type="button">Tildar todos</button>
        <button id="provSelNada" class="btn-secondary" type="button">Destildar</button>
      </div>
      <p id="provMsg2" class="msg"></p>
      <div style="overflow-x:auto;">
        <table class="items-table">
          <thead><tr><th></th><th>Código</th><th>Producto</th><th class="num">Precio</th><th class="num">Costo</th><th>Proveedor</th><th class="num">% propio</th></tr></thead>
          <tbody id="provProductos"></tbody>
        </table>
      </div>

      <div id="provAcciones" style="display:none;position:sticky;bottom:8px;margin-top:12px;padding:12px;background:#e9f1ed;border:1px solid #bcd0c7;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.12);">
        <strong id="provSelCant" style="display:block;margin-bottom:8px;"></strong>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <select id="provAsignarA" style="width:auto;min-width:200px;"></select>
          <button id="provAsignar" class="btn-primary" type="button">Asignar proveedor</button>
          <button id="provQuitar" class="btn-secondary" type="button">Quitar proveedor</button>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px;">
          <input id="provPctPropio" type="number" min="0" max="100" step="0.01" placeholder="% propio" style="width:110px;">
          <button id="provAplicarPct" class="btn-secondary" type="button">Aplicar % propio</button>
          <button id="provQuitarPct" class="btn-secondary" type="button">Quitar % propio</button>
        </div>
      </div>
    </div>`;
  main.appendChild(sec);

  const msg = (id, texto, tipo) => {
    const el = document.getElementById(id);
    el.textContent = texto;
    el.className = "msg" + (tipo ? " " + tipo : "");
  };

  // ---- Alta de proveedor ----
  document.getElementById("provAgregar").addEventListener("click", async () => {
    const nombre = document.getElementById("provNombre").value.trim();
    const pctRaw = document.getElementById("provPct").value.trim();
    const pct = pctRaw === "" ? null : Number(pctRaw);
    if (!nombre) { msg("provMsg", "Poné el nombre del proveedor.", "error"); return; }
    if (pct != null && !(pct >= 0 && pct <= 100)) { msg("provMsg", "El % tiene que estar entre 0 y 100 (o vacío si el costo va a mano).", "error"); return; }
    const { data, error } = await sb.from("proveedores").insert({ nombre, pct }).select().single();
    if (error) { msg("provMsg", "Error: " + error.message, "error"); return; }
    proveedores.push({ id: data.id, nombre: data.nombre, pct: data.pct == null ? null : Number(data.pct) });
    proveedores.sort((a, b) => _cmp(a.nombre, b.nombre));
    document.getElementById("provNombre").value = "";
    document.getElementById("provPct").value = "";
    let aviso = "Proveedor agregado.";
    let tipoAviso = "ok";
    if (document.getElementById("provComoPersona").checked) {
      const errP = await asegurarPersonaProveedor(nombre);
      if (errP) { aviso += " Pero no se pudo dejarlo como proveedor en Clientes: " + errP; tipoAviso = "error"; }
      else aviso += " También quedó en Clientes como proveedor.";
    }
    msg("provMsg", aviso, tipoAviso);
    renderProveedores();
  });

  // ---- Editar / borrar proveedor (botones de cada fila) ----
  document.getElementById("provLista").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const id = Number(b.dataset.id);
    const pr = proveedores.find((x) => x.id === id);
    if (!pr) return;
    if (b.dataset.act === "guardar") {
      const tr = b.closest("tr");
      const nombre = tr.querySelector(".pv-nombre").value.trim();
      const pctRaw = tr.querySelector(".pv-pct").value.trim();
      const pct = pctRaw === "" ? null : Number(pctRaw);
      if (!nombre || (pct != null && !(pct >= 0 && pct <= 100))) { msg("provMsg", "Revisá el nombre y que el % esté entre 0 y 100 (o vacío si el costo va a mano).", "error"); return; }
      const { error } = await sb.from("proveedores").update({ nombre, pct }).eq("id", id);
      if (error) { msg("provMsg", "Error: " + error.message, "error"); return; }
      pr.nombre = nombre; pr.pct = pct;
      proveedores.sort((a, b) => _cmp(a.nombre, b.nombre));
      msg("provMsg", "Guardado. Los remitos nuevos usan el % nuevo; los ya hechos no cambian.", "ok");
      renderProveedores();
    }
    if (b.dataset.act === "borrar") {
      const n = Object.values(mapaProv).filter((m) => m.proveedor_id === id).length;
      if (!confirm(`¿Borrar el proveedor "${pr.nombre}"?${n ? `\n\nSus ${n} producto${n === 1 ? "" : "s"} quedan sin proveedor.` : ""}`)) return;
      const { error } = await sb.from("proveedores").delete().eq("id", id);
      if (error) { msg("provMsg", "Error: " + error.message, "error"); return; }
      proveedores = proveedores.filter((x) => x.id !== id);
      Object.values(mapaProv).forEach((m) => { if (m.proveedor_id === id) m.proveedor_id = null; });
      msg("provMsg", "Proveedor borrado.", "ok");
      renderProveedores();
    }
  });

  // ---- Producto nuevo (artículo manual con costo y venta fijos) ----
  document.getElementById("provNuevoToggle").addEventListener("click", () => {
    const form = document.getElementById("provNuevoForm");
    const abrir = form.style.display === "none";
    form.style.display = abrir ? "block" : "none";
    document.getElementById("provNuevoToggle").textContent = abrir ? "Cerrar" : "+ Producto nuevo";
    if (abrir) document.getElementById("nuevoProdNombre").focus();
  });
  document.getElementById("nuevoProdGuardar").addEventListener("click", async () => {
    const codigo = document.getElementById("nuevoProdCodigo").value.trim();
    const nombre = document.getElementById("nuevoProdNombre").value.trim();
    const precioTxt = document.getElementById("nuevoProdPrecio").value.trim();
    const costoTxt = document.getElementById("nuevoProdCosto").value.trim();
    const provId = document.getElementById("nuevoProdProv").value;
    const precio = Number(precioTxt);
    const costo = costoTxt === "" ? null : Number(costoTxt);
    if (!nombre) { msg("nuevoProdMsg", "Poné el nombre del producto.", "error"); return; }
    if (precioTxt === "" || !(precio >= 0)) { msg("nuevoProdMsg", "Poné el precio de venta.", "error"); return; }
    if (costo != null && !(costo >= 0)) { msg("nuevoProdMsg", "El costo tiene que ser un número válido.", "error"); return; }
    msg("nuevoProdMsg", "Guardando...", "");
    const err = await guardarProductoManual(nombre, precio, codigo, costo);
    if (err) { msg("nuevoProdMsg", "Error: " + err, "error"); return; }
    if (provId) {
      const p = productosManuales.find((x) => x.nombre.trim().toLowerCase() === nombre.toLowerCase());
      const err2 = await guardarAsignaciones([claveProd(p ? p.codigo : codigo, nombre)], { proveedor_id: Number(provId) });
      if (err2) { msg("nuevoProdMsg", "El producto se guardó, pero no se pudo asignar el proveedor: " + err2, "error"); renderProveedores(); return; }
    }
    ["nuevoProdCodigo", "nuevoProdNombre", "nuevoProdPrecio", "nuevoProdCosto"].forEach((id) => { document.getElementById(id).value = ""; });
    msg("nuevoProdMsg", "Producto guardado.", "ok");
    renderProveedores();
    document.getElementById("nuevoProdNombre").focus();
  });

  // ---- Qué ver: botones de proveedor, marca y texto ----
  document.getElementById("provChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-vista]");
    if (!b) return;
    provVista = b.dataset.vista;
    provMarcaBtn = null;
    selProv.clear();
    msg("provMsg2", "", "");
    renderChips();
    renderProductosProv();
  });
  document.getElementById("provMarcasBtns").addEventListener("click", (e) => {
    const b = e.target.closest("[data-marca]");
    if (!b) return;
    provMarcaBtn = b.dataset.marca;
    selProv.clear();
    msg("provMsg2", "", "");
    renderChips();
    renderProductosProv();
  });
  document.getElementById("provMarca").addEventListener("change", () => { selProv.clear(); renderProductosProv(); });
  document.getElementById("provBuscar").addEventListener("input", () => renderProductosProv());

  // ---- Tildar ----
  document.getElementById("provSelTodos").addEventListener("click", () => {
    productosFiltradosProv().forEach((p) => selProv.add(p.clave));
    renderProductosProv();
  });
  document.getElementById("provSelNada").addEventListener("click", () => { selProv.clear(); renderProductosProv(); });
  document.getElementById("provProductos").addEventListener("change", (e) => {
    const chk = e.target.closest("input[data-clave]");
    if (!chk) return;
    if (chk.checked) selProv.add(chk.dataset.clave); else selProv.delete(chk.dataset.clave);
    actualizarContadorSel();
  });

  // ---- Acciones sobre los tildados ----
  const aplicar = async (campos, textoOk) => {
    if (!selProv.size) { msg("provMsg2", "Tildá al menos un producto.", "error"); return; }
    msg("provMsg2", "Guardando...", "");
    const claves = [...selProv];
    const err = await guardarAsignaciones(claves, campos);
    if (err) { msg("provMsg2", "Error: " + err, "error"); return; }
    selProv.clear();
    renderProveedores();
    msg("provMsg2", `${textoOk} (${claves.length} producto${claves.length === 1 ? "" : "s"}).`, "ok");
  };
  document.getElementById("provAsignar").addEventListener("click", () => {
    const v = document.getElementById("provAsignarA").value;
    if (!v) { msg("provMsg2", "Elegí el proveedor al que querés asignarlos.", "error"); return; }
    const pr = proveedores.find((x) => String(x.id) === v);
    aplicar({ proveedor_id: Number(v) }, `Asignados a ${pr ? pr.nombre : "el proveedor"}`);
  });
  document.getElementById("provQuitar").addEventListener("click", () => aplicar({ proveedor_id: null }, "Proveedor quitado"));
  document.getElementById("provAplicarPct").addEventListener("click", () => {
    const raw = document.getElementById("provPctPropio").value;
    const pct = Number(raw);
    if (raw === "" || !(pct >= 0 && pct <= 100)) { msg("provMsg2", "El % propio tiene que estar entre 0 y 100.", "error"); return; }
    aplicar({ pct_propio: pct }, "% propio aplicado");
  });
  document.getElementById("provQuitarPct").addEventListener("click", () => aplicar({ pct_propio: null }, "% propio quitado"));

  // ---- Ficha de producto: clic en una fila para editar todos sus datos ----
  const ficha = document.createElement("div");
  ficha.id = "pfModal";
  ficha.style.cssText = "display:none;position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:1000;align-items:center;justify-content:center;padding:16px;";
  const lbl = "display:block;margin:10px 0 4px;font-size:14px;";
  const inp = "width:100%;box-sizing:border-box;";
  ficha.innerHTML = `
    <div style="background:#fff;border-radius:10px;padding:18px;width:100%;max-width:460px;max-height:90vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.25);">
      <h2 style="margin:0 0 4px;">Editar producto</h2>
      <p id="pfInfo" class="hint" style="margin:0 0 6px;"></p>
      <label for="pfCodigo" style="${lbl}">Nº de artículo</label>
      <input id="pfCodigo" type="text" autocomplete="off" style="${inp}">
      <label for="pfNombre" style="${lbl}">Nombre</label>
      <input id="pfNombre" type="text" autocomplete="off" style="${inp}">
      <div style="display:flex;gap:10px;">
        <div style="flex:1;"><label for="pfPrecio" style="${lbl}">Precio de venta</label><input id="pfPrecio" type="number" min="0" step="0.01" style="${inp}"></div>
        <div style="flex:1;"><label for="pfCosto" style="${lbl}">Costo</label><input id="pfCosto" type="number" min="0" step="0.01" style="${inp}"></div>
      </div>
      <label for="pfProv" style="${lbl}">Proveedor</label>
      <select id="pfProv" style="${inp}"></select>
      <label for="pfPct" style="${lbl}">% propio (opcional, reemplaza el % del proveedor)</label>
      <input id="pfPct" type="number" min="0" max="100" step="0.01" style="${inp}">
      <p id="pfMsg" class="msg"></p>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:6px;">
        <button id="pfCancelar" class="btn-secondary" type="button">Cancelar</button>
        <button id="pfGuardar" class="btn-primary" type="button">Guardar</button>
      </div>
    </div>`;
  document.body.appendChild(ficha);

  let fichaClave = null;
  const cerrarFicha = () => { ficha.style.display = "none"; fichaClave = null; };
  const abrirFicha = (clave) => {
    const p = listaProductosUnicos().find((x) => x.clave === clave);
    if (!p) return;
    const mp = productosManuales.find((x) => claveProd(x.codigo, x.nombre) === clave) || null;
    const enCatalogo = productos.some((x) => claveProd(x.codigo, x.nombre) === clave);
    const m = mapaProv[clave] || null;
    const auto = costoAutomatico(p.codigo, p.nombre, p.precio);
    fichaClave = clave;
    document.getElementById("pfInfo").textContent =
      (p.marca ? `Marca: ${p.marca} · ` : "") +
      (enCatalogo ? "Del catálogo: al guardar, tu versión reemplaza a la del catálogo en la búsqueda de remitos." : "Producto manual.");
    const cod = document.getElementById("pfCodigo");
    const nom = document.getElementById("pfNombre");
    cod.value = p.codigo || "";
    cod.disabled = enCatalogo;                           // el código une al producto con su marca y su proveedor
    nom.value = p.nombre || "";
    nom.disabled = enCatalogo && clave.startsWith("n:"); // sin código, el nombre es su identificación
    document.getElementById("pfPrecio").value = p.precio ?? "";
    const costoEl = document.getElementById("pfCosto");
    costoEl.value = mp && mp.costo != null ? mp.costo : "";
    costoEl.placeholder = auto != null ? `Automático: ${money(auto)}` : "A mano en cada remito";
    document.getElementById("pfProv").innerHTML = `<option value="">Sin proveedor</option>` +
      proveedores.map((x) => `<option value="${x.id}">${esc(x.nombre)}</option>`).join("");
    document.getElementById("pfProv").value = m && m.proveedor_id != null ? String(m.proveedor_id) : "";
    document.getElementById("pfPct").value = m && m.pct_propio != null ? m.pct_propio : "";
    msg("pfMsg", "", "");
    ficha.style.display = "flex";
    nom.disabled ? cod.focus() : nom.focus();
  };

  document.getElementById("provProductos").addEventListener("click", (e) => {
    if (e.target.closest("td.chk") || e.target.closest("input")) return;
    const tr = e.target.closest("tr[data-ficha]");
    if (tr) abrirFicha(tr.dataset.ficha);
  });
  document.getElementById("pfCancelar").addEventListener("click", cerrarFicha);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && ficha.style.display !== "none") cerrarFicha(); });

  document.getElementById("pfGuardar").addEventListener("click", async () => {
    const clave = fichaClave;
    if (!clave) return;
    const fmsg = (t, tipo) => msg("pfMsg", t, tipo);
    const p = listaProductosUnicos().find((x) => x.clave === clave);
    if (!p) { fmsg("No se encontró el producto.", "error"); return; }

    const codigo = document.getElementById("pfCodigo").value.trim();
    const nombre = document.getElementById("pfNombre").value.trim();
    const precioTxt = document.getElementById("pfPrecio").value.trim();
    const costoTxt = document.getElementById("pfCosto").value.trim();
    const pctTxt = document.getElementById("pfPct").value.trim();
    const provVal = document.getElementById("pfProv").value;
    const precio = Number(precioTxt);
    const costo = costoTxt === "" ? null : Number(costoTxt);
    const pct = pctTxt === "" ? null : Number(pctTxt);
    const provId = provVal ? Number(provVal) : null;

    if (!nombre) { fmsg("Poné el nombre del producto.", "error"); return; }
    if (precioTxt === "" || !(precio >= 0)) { fmsg("Poné un precio de venta válido.", "error"); return; }
    if (costo != null && !(costo >= 0)) { fmsg("El costo tiene que ser un número válido.", "error"); return; }
    if (pct != null && !(pct >= 0 && pct <= 100)) { fmsg("El % propio tiene que estar entre 0 y 100.", "error"); return; }

    const nuevaClave = claveProd(codigo, nombre);
    if (nuevaClave !== clave && listaProductosUnicos().some((x) => x.clave === nuevaClave)) {
      fmsg("Ya existe otro producto con ese código o nombre.", "error"); return;
    }

    fmsg("Guardando...", "");
    const mp = productosManuales.find((x) => claveProd(x.codigo, x.nombre) === clave);
    if (mp) {
      const { error } = await sb.from("productos_manuales").update({ codigo, descripcion: nombre, precio, costo }).eq("id", mp.id);
      if (error) { fmsg("Error: " + error.message, "error"); return; }
      Object.assign(mp, { codigo, nombre, precio, costo });
    } else if (nombre !== p.nombre || precio !== Number(p.precio) || costo != null) {
      // Producto del catálogo con cambios: se guarda una versión propia con el mismo código
      const { data, error } = await sb.from("productos_manuales").insert({ codigo, descripcion: nombre, precio, costo }).select().single();
      if (error) { fmsg("Error: " + error.message, "error"); return; }
      productosManuales.push({ id: data.id, codigo: String(data.codigo || ""), nombre: data.descripcion, precio: Number(data.precio) || 0, costo: data.costo == null ? null : Number(data.costo), manual: true });
    }
    productosManuales.sort((a, b) => a.nombre.localeCompare(b.nombre));

    const viejo = mapaProv[clave];
    if (provId != null || pct != null || viejo) {
      const err = await guardarAsignaciones([nuevaClave], { proveedor_id: provId, pct_propio: pct });
      if (err) { fmsg("El producto se guardó, pero no la asignación: " + err, "error"); renderProveedores(); return; }
      if (nuevaClave !== clave && viejo) {
        const { error } = await sb.from("producto_proveedor").delete().eq("clave", clave);
        if (!error) delete mapaProv[clave];
      }
    }
    if (nuevaClave !== clave && selProv.delete(clave)) selProv.add(nuevaClave);

    cerrarFicha();
    renderProveedores();
    msg("provMsg2", "Producto guardado.", "ok");
  });
}

// Guarda (o actualiza) la asignación de varios productos a la vez, en tandas de 500.
// Devuelve un texto de error, o null si salió bien.
async function guardarAsignaciones(claves, campos) {
  const porClave = new Map(listaProductosUnicos().map((p) => [p.clave, p]));
  const filas = claves.map((k) => {
    const p = porClave.get(k);
    return { clave: k, codigo: p ? (p.codigo || null) : null, nombre: p ? p.nombre : null, ...campos };
  });
  for (let i = 0; i < filas.length; i += 500) {
    const { error } = await sb.from("producto_proveedor").upsert(filas.slice(i, i + 500), { onConflict: "clave" });
    if (error) return error.message;
  }
  claves.forEach((k) => {
    mapaProv[k] = { proveedor_id: null, pct_propio: null, ...(mapaProv[k] || {}), ...campos };
  });
  return null;
}

// Barra de acciones: solo se ve cuando hay productos tildados.
function actualizarContadorSel() {
  const barra = document.getElementById("provAcciones");
  const cant = document.getElementById("provSelCant");
  if (!barra || !cant) return;
  if (!selProv.size) { barra.style.display = "none"; cant.textContent = ""; return; }
  const visibles = new Set(provVisibles.map((p) => p.clave));
  const fuera = [...selProv].filter((k) => !visibles.has(k)).length;
  cant.textContent = `${selProv.size} producto${selProv.size === 1 ? "" : "s"} tildado${selProv.size === 1 ? "" : "s"}` +
    (fuera ? ` (${fuera} no se ven con el filtro actual)` : "");
  barra.style.display = "block";
}

function renderProveedores() {
  const cuenta = {};
  Object.values(mapaProv).forEach((m) => { if (m.proveedor_id != null) cuenta[m.proveedor_id] = (cuenta[m.proveedor_id] || 0) + 1; });

  const lista = document.getElementById("provLista");
  lista.innerHTML = proveedores.length
    ? proveedores.map((p) => `<tr>
        <td><input type="text" class="pv-nombre" value="${escapeAttr(p.nombre)}" style="width:100%;box-sizing:border-box;"></td>
        <td class="num"><input type="number" class="pv-pct" min="0" max="100" step="0.01" value="${p.pct ?? ""}" placeholder="a mano" style="width:80px;"></td>
        <td class="num">${cuenta[p.id] || 0}</td>
        <td class="row-actions">
          <button class="icon-btn" type="button" data-act="guardar" data-id="${p.id}">Guardar</button>
          <button class="row-remove" type="button" data-act="borrar" data-id="${p.id}" title="Borrar proveedor">✕</button>
        </td>
      </tr>`).join("")
    : `<tr><td colspan="4" class="empty-row">Todavía no cargaste proveedores</td></tr>`;

  const etiquetaProv = (p) => `${esc(p.nombre)} (${p.pct == null ? "costo a mano" : p.pct + "%"})`;

  const asignar = document.getElementById("provAsignarA");
  const asignarActual = asignar.value;
  asignar.innerHTML = `<option value="">Elegir proveedor...</option>` +
    proveedores.map((p) => `<option value="${p.id}">${etiquetaProv(p)}</option>`).join("");
  asignar.value = [...asignar.options].some((o) => o.value === asignarActual) ? asignarActual : "";

  const nuevoSel = document.getElementById("nuevoProdProv");
  const nuevoActual = nuevoSel.value;
  nuevoSel.innerHTML = `<option value="">Sin proveedor</option>` +
    proveedores.map((p) => `<option value="${p.id}">${etiquetaProv(p)}</option>`).join("");
  nuevoSel.value = [...nuevoSel.options].some((o) => o.value === nuevoActual) ? nuevoActual : "";

  poblarMarcasProv();
  renderChips();
  renderProductosProv();
}

// Botones para elegir qué ver: Todos / Sin proveedor / uno por proveedor, cada uno con su cantidad.
function renderChips() {
  const todos = listaProductosUnicos();
  const cuenta = {};
  let sin = 0;
  todos.forEach((p) => {
    const m = mapaProv[p.clave];
    if (m && m.proveedor_id != null) cuenta[m.proveedor_id] = (cuenta[m.proveedor_id] || 0) + 1; else sin++;
  });
  if (provVista && provVista !== "sin" && provVista !== "ult" && !proveedores.some((p) => String(p.id) === String(provVista))) provVista = "";
  if (!viendoProveedor()) provMarcaBtn = null;
  const chip = (vista, texto, n) => {
    const activo = String(provVista) === String(vista);
    const estilo = "padding:7px 14px;margin:0 8px 8px 0;border-radius:999px;font-size:14px;cursor:pointer;border:1px solid " +
      (activo ? "#1f4d42;background:#1f4d42;color:#fff;" : "#c4d0ca;background:#fff;color:#222;");
    return `<button type="button" data-vista="${escapeAttr(vista)}" style="${estilo}">${esc(texto)} <strong>${n}</strong></button>`;
  };
  document.getElementById("provChips").innerHTML =
    chip("", "Todos", todos.length) +
    chip("sin", "Sin proveedor", sin) +
    chip("ult", "Últimos cargados", codigosUltimosCargados().size) +
    proveedores.map((p) => chip(String(p.id), p.nombre, cuenta[p.id] || 0)).join("");

  // Marcas del proveedor elegido (reemplazan al desplegable de marcas mientras se ve un proveedor)
  const contMarcas = document.getElementById("provMarcasBtns");
  const selMarca = document.getElementById("provMarca");
  if (!viendoProveedor()) { contMarcas.innerHTML = ""; selMarca.style.display = provVista === "ult" ? "none" : ""; return; }
  selMarca.style.display = "none";
  const grupos = {};
  todos.forEach((p) => {
    const m = mapaProv[p.clave];
    if (m && String(m.proveedor_id) === String(provVista)) { const k = p.marca || MARCA_SIN; grupos[k] = (grupos[k] || 0) + 1; }
  });
  const marcasProv = Object.keys(grupos).filter((k) => k !== MARCA_SIN).sort(_cmp);
  if (grupos[MARCA_SIN]) marcasProv.push(MARCA_SIN);
  if (provMarcaBtn !== null && provMarcaBtn !== "" && !grupos[provMarcaBtn]) provMarcaBtn = null;
  if (provMarcaBtn === null && marcasProv.length <= 1) provMarcaBtn = ""; // una sola marca (o ninguna): se ven los productos directo
  const totalProv = marcasProv.reduce((s, k) => s + grupos[k], 0);
  const botonMarca = (valor, texto, n) => {
    const activo = provMarcaBtn === valor;
    const estilo = "padding:5px 12px;margin:0 8px 8px 0;border-radius:999px;font-size:13px;cursor:pointer;border:1px solid " +
      (activo ? "#1f4d42;background:#e9f1ed;color:#1f4d42;font-weight:bold;" : "#c4d0ca;background:#fff;color:#222;");
    return `<button type="button" data-marca="${escapeAttr(valor)}" style="${estilo}">${esc(texto)} <strong>${n}</strong></button>`;
  };
  contMarcas.innerHTML = marcasProv.length > 1
    ? `<span class="hint" style="margin:0 10px 8px 0;align-self:center;">Marcas:</span>` +
      botonMarca("", "Todas", totalProv) +
      marcasProv.map((k) => botonMarca(k, k === MARCA_SIN ? "Sin marca" : k, grupos[k])).join("")
    : "";
}

// Desplegable de marcas de pelsas-distribuidora, con la cantidad de productos de cada una.
function poblarMarcasProv() {
  const sel = document.getElementById("provMarca");
  const actual = sel.value;
  const cuenta = {};
  listaProductosUnicos().forEach((p) => { if (p.marca) cuenta[p.marca] = (cuenta[p.marca] || 0) + 1; });
  const marcas = Object.keys(cuenta).sort(_cmp);
  sel.innerHTML = `<option value="">Todas las marcas</option>` +
    marcas.map((m) => `<option value="${escapeAttr(m)}">${esc(m)} (${cuenta[m]})</option>`).join("");
  sel.value = marcas.includes(actual) ? actual : "";
}

function renderProductosProv() {
  const filtrados = productosFiltradosProv();
  provVisibles = filtrados;

  const n = filtrados.length;
  const esperando = viendoProveedor() && provMarcaBtn === null;
  document.getElementById("provResumen").textContent = esperando ? "Elegí una marca para ver sus productos." :
    `${n} producto${n === 1 ? "" : "s"} en esta vista` +
    (n > MAX_FILAS_PROV ? ` · se muestran los primeros ${MAX_FILAS_PROV} ("Tildar todos" tilda los ${n})` : "");

  const vacio = esperando ? "Elegí una marca arriba para ver sus productos"
    : provVista === "sin" ? "No quedan productos sin proveedor con este filtro" : "No hay productos con este filtro";
  const manualPorClave = new Map(productosManuales.map((x) => [claveProd(x.codigo, x.nombre), x]));
  document.getElementById("provProductos").innerHTML = n
    ? filtrados.slice(0, MAX_FILAS_PROV).map((p) => {
        const m = mapaProv[p.clave];
        const pr = m && m.proveedor_id != null ? proveedores.find((x) => x.id === m.proveedor_id) : null;
        const mp = manualPorClave.get(p.clave);
        const costo = mp && mp.costo != null ? mp.costo : costoAutomatico(p.codigo, p.nombre, p.precio);
        return `<tr data-ficha="${escapeAttr(p.clave)}" style="cursor:pointer;" title="Clic para editar">
          <td class="chk"><input type="checkbox" data-clave="${escapeAttr(p.clave)}" ${selProv.has(p.clave) ? "checked" : ""}></td>
          <td>${esc(p.codigo || "manual")}</td>
          <td>${esc(p.nombre)}</td>
          <td class="num">${money(p.precio)}</td>
          <td class="num">${costo != null ? money(costo) : "—"}</td>
          <td>${pr ? esc(pr.nombre) : "—"}</td>
          <td class="num">${m && m.pct_propio != null ? m.pct_propio + "%" : "—"}</td>
        </tr>`;
      }).join("")
    : `<tr><td colspan="7" class="empty-row">${vacio}</td></tr>`;

  actualizarContadorSel();
}
