// ===================================================================
// A contactar — avisos de reposición por WhatsApp (pestaña nueva) y mensajes libres a cualquier cliente
// Se carga DESPUÉS de app.js y usa sus datos: sb, clientesCache, cargarClientes,
// productos, productosManuales, esProveedor, esLineaDescuento, money, diasDesde,
// fechaHoyLocal. No modifica ninguna función existente.
// ===================================================================
(function () {
  "use strict";

  const CONTACTADOS_KEY = "remitos_contactados"; // { clienteId: "AAAA-MM-DD" } (en este navegador)
  const DIAS_OCULTO_CONTACTADO = 4;  // un cliente contactado se oculta de la lista por estos días
  const DIAS_INACTIVO = 120;         // más de esto sin comprar = inactivo (se oculta salvo que se pida)
  const MAX_VISIBLES = 40;           // filas que se muestran antes de "Ver más"
  const MAX_EN_TARJETA = 6;          // productos máximos en la tarjeta
  const MAX_CANDIDATOS = 12;         // productos habituales que se ofrecen para tildar
  const LINK_CATALOGO = "pelsas-distribuidora.pages.dev";
  const LIBRE_KEY = "remitos_mensaje_libre"; // último texto de "mensaje libre" (con {nombre} en lugar del nombre)
  const MAX_BUSQUEDA = 15;           // resultados que muestra el buscador de clientes

  let remitosFechas = null;          // { t, porCliente: { clienteId: [fechas únicas, de menor a mayor] } }
  let verMas = false;
  let actual = null;                 // cliente abierto en el modal
  let tokenDibujo = 0;
  const imgCache = new Map();
  let indiceCat = null;

  const $ = (id) => document.getElementById(id);

  // ---------- Almacenamiento local de "contactado" ----------
  function leerContactados() {
    try { return JSON.parse(localStorage.getItem(CONTACTADOS_KEY) || "{}") || {}; } catch (e) { return {}; }
  }
  function guardarContactados(obj) {
    try { localStorage.setItem(CONTACTADOS_KEY, JSON.stringify(obj)); } catch (e) { /* sin almacenamiento */ }
  }

  // ---------- Fechas de remitos y ritmo de compra ----------
  async function cargarFechasRemitos(forzar) {
    if (!forzar && remitosFechas && Date.now() - remitosFechas.t < 120000) return remitosFechas.porCliente;
    const porCliente = {};
    for (let desde = 0; ; desde += 1000) {
      const { data, error } = await sb.from("remitos").select("cliente_id, fecha").order("id").range(desde, desde + 999);
      if (error) throw error;
      (data || []).forEach((r) => {
        if (!r.cliente_id || !r.fecha) return;
        if (!porCliente[r.cliente_id]) porCliente[r.cliente_id] = [];
        porCliente[r.cliente_id].push(String(r.fecha).slice(0, 10));
      });
      if (!data || data.length < 1000) break;
    }
    Object.keys(porCliente).forEach((k) => { porCliente[k] = Array.from(new Set(porCliente[k])).sort(); });
    remitosFechas = { t: Date.now(), porCliente };
    return porCliente;
  }

  function diasEntre(a, b) {
    return Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);
  }

  // Cada cuántos días suele comprar (mediana de los últimos intervalos). Con menos de 3 compras: null.
  function ritmo(fechas) {
    if (!fechas || fechas.length < 3) return null;
    const ult = fechas.slice(-9);
    const ints = [];
    for (let i = 1; i < ult.length; i++) ints.push(diasEntre(ult[i - 1], ult[i]));
    ints.sort((a, b) => a - b);
    const n = ints.length;
    const m = n % 2 ? ints[(n - 1) / 2] : (ints[n / 2 - 1] + ints[n / 2]) / 2;
    return Math.max(1, Math.round(m));
  }

  function calcularLista(porCliente, verHechos, verInactivos) {
    const contactados = leerContactados();
    const out = [];
    clientesCache.forEach((c) => {
      if (esProveedor(c)) return;
      const fechas = porCliente[c.id];
      if (!fechas || !fechas.length) return;
      const ultima = fechas[fechas.length - 1];
      const dias = diasDesde(ultima);
      const r = ritmo(fechas);
      const umbral = r ? Math.max(5, Math.ceil(r * 1.3)) : 30;
      if (dias < umbral) return;
      if (!verInactivos && dias > DIAS_INACTIVO) return;
      const cont = contactados[c.id] || null;
      const hecho = !!cont && cont >= ultima && diasDesde(cont) < DIAS_OCULTO_CONTACTADO;
      if (hecho && !verHechos) return;
      out.push({ cliente: c, dias, ritmo: r, atraso: dias - (r || 30), hecho, contactado: cont });
    });
    out.sort((a, b) => b.atraso - a.atraso);
    return out;
  }

  // ---------- Pestaña: lista ----------
  const fmtFechaCorta = (f) => (f ? f.slice(8, 10) + "/" + f.slice(5, 7) : "");

  function pintarLista() {
    const ul = $("contactarLista");
    const resumen = $("contactarResumen");
    const mas = $("contactarVerMas");
    if (!remitosFechas) return;
    const lista = calcularLista(remitosFechas.porCliente, $("contactarVerHechos").checked, $("contactarVerInactivos").checked);
    const visibles = verMas ? lista : lista.slice(0, MAX_VISIBLES);
    resumen.textContent = lista.length
      ? `${lista.length} cliente${lista.length === 1 ? "" : "s"} pasaron su ritmo habitual de compra`
      : "Ningún cliente pasó su ritmo habitual de compra por ahora.";
    ul.innerHTML = "";
    visibles.forEach((it) => {
      const c = it.cliente;
      const li = document.createElement("li");
      li.className = "contactar-item" + (it.hecho ? " hecho" : "");
      const ritmoTxt = it.ritmo ? `suele comprar cada ${it.ritmo} días` : "pocas compras registradas";
      const hechoTxt = it.hecho ? ` — contactado el ${fmtFechaCorta(it.contactado)}` : "";
      li.innerHTML =
        `<div class="contactar-info">` +
        `<div class="cliente-li-nombre">#${c.numero ?? "—"} ${esc(c.nombre)}</div>` +
        `<div class="cliente-li-dir">${esc(c.direccion || "sin dirección")}</div>` +
        `<div class="contactar-meta"><span class="contactar-atraso">hace ${it.dias} días</span> (${ritmoTxt})${esc(hechoTxt)}</div>` +
        `</div>`;
      const b = document.createElement("button");
      b.type = "button";
      b.className = it.hecho ? "btn-secondary" : "btn-primary";
      b.textContent = "Preparar mensaje";
      b.addEventListener("click", () => abrirContactar(it));
      li.appendChild(b);
      ul.appendChild(li);
    });
    if (lista.length > visibles.length) {
      mas.classList.remove("hidden");
      mas.textContent = `Ver los ${lista.length - visibles.length} restantes`;
    } else {
      mas.classList.add("hidden");
    }
  }

  async function renderContactar(forzar) {
    const resumen = $("contactarResumen");
    resumen.textContent = "Cargando…";
    try {
      if (!clientesCache.length) await cargarClientes();
      await cargarFechasRemitos(!!forzar);
      pintarLista();
    } catch (e) {
      console.error(e);
      resumen.textContent = "No se pudo cargar la lista: " + (e && e.message ? e.message : e);
    }
  }

  // ---------- Productos habituales del cliente, con precio de hoy y foto ----------
  function construirIndice() {
    const firma = productos.length + "|" + productosManuales.length;
    if (indiceCat && indiceCat.firma === firma) return indiceCat;
    const porNombreCodigo = new Map();
    const porNombre = new Map();
    const porCodigo = new Map();
    productos.concat(productosManuales).forEach((p) => {
      if (!(p.precio > 0)) return;
      const nom = String(p.nombre || "").trim().toLowerCase();
      const cod = String(p.codigo || "");
      if (cod && nom && !porNombreCodigo.has(cod + "|" + nom)) porNombreCodigo.set(cod + "|" + nom, p);
      if (nom && !porNombre.has(nom)) porNombre.set(nom, p);
      if (cod) {
        if (!porCodigo.has(cod)) porCodigo.set(cod, []);
        porCodigo.get(cod).push(p);
      }
    });
    indiceCat = { firma, porNombreCodigo, porNombre, porCodigo };
    return indiceCat;
  }

  function buscarEnCatalogo(codigo, descripcion) {
    const ix = construirIndice();
    const nom = String(descripcion || "").trim().toLowerCase();
    const cod = String(codigo || "");
    return (
      (cod && nom && ix.porNombreCodigo.get(cod + "|" + nom)) ||
      (nom && ix.porNombre.get(nom)) ||
      (cod && (ix.porCodigo.get(cod) || [])[0]) ||
      null
    );
  }

  // "Lo de siempre": primero lo que compró en más remitos, después lo de mayor cantidad.
  async function calcularHabituales(clienteId) {
    const { data, error } = await sb
      .from("remitos")
      .select("fecha, remito_items(codigo, descripcion, cantidad)")
      .eq("cliente_id", clienteId);
    if (error) throw error;
    const agg = {};
    (data || []).forEach((r) => {
      const vistos = new Set();
      (r.remito_items || []).forEach((it) => {
        if (esLineaDescuento(it) || !it.descripcion) return;
        const k = (it.codigo || "") + "||" + it.descripcion;
        if (!agg[k]) agg[k] = { codigo: it.codigo || "", descripcion: it.descripcion, remitos: 0, cantidad: 0 };
        agg[k].cantidad += Number(it.cantidad) || 0;
        if (!vistos.has(k)) { vistos.add(k); agg[k].remitos += 1; }
      });
    });
    const orden = Object.values(agg).sort((a, b) => b.remitos - a.remitos || b.cantidad - a.cantidad);
    const out = [];
    const usados = new Set();
    for (const a of orden) {
      const p = buscarEnCatalogo(a.codigo, a.descripcion);
      if (!p || usados.has(p)) continue;
      usados.add(p);
      out.push({ nombre: p.nombre, precio: p.precio, foto: p.foto || "", codigo: p.codigo, veces: a.remitos, sinFoto: !p.foto });
      if (out.length >= MAX_CANDIDATOS) break;
    }
    return out;
  }

  // ---------- Tarjeta en imagen (canvas) ----------
  function cargarImagen(url) {
    if (!url) return Promise.resolve(null);
    if (imgCache.has(url)) return imgCache.get(url);
    const p = new Promise((resolve) => {
      const im = new Image();
      const t = setTimeout(() => resolve(null), 15000);
      im.crossOrigin = "anonymous"; // necesario para poder exportar la tarjeta
      im.onload = () => { clearTimeout(t); resolve(im); };
      im.onerror = () => { clearTimeout(t); resolve(null); };
      im.src = url;
    });
    imgCache.set(url, p);
    return p;
  }

  function rr(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function recortar(ctx, texto, maxW) {
    let t = String(texto);
    if (ctx.measureText(t).width <= maxW) return t;
    while (t && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
    return t.trimEnd() + "…";
  }

  function ajustarTexto(ctx, texto, maxW, maxLineas) {
    const pal = String(texto || "").trim().split(/\s+/).filter(Boolean);
    const out = [];
    let cur = "";
    let i = 0;
    while (i < pal.length && out.length < maxLineas) {
      const test = cur ? cur + " " + pal[i] : pal[i];
      if (!cur || ctx.measureText(test).width <= maxW) { cur = test; i++; }
      else { out.push(cur); cur = ""; }
    }
    if (cur && out.length < maxLineas) out.push(cur);
    if (i < pal.length && out.length) out[out.length - 1] = out[out.length - 1] + "…";
    return out.map((l) => recortar(ctx, l, maxW));
  }

  const FUENTE = '-apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  function dibujarTarjeta(canvas, cliente, prods, imgs) {
    const W = 1080, M = 40, GAP = 28, HH = 150, FH = 84;
    const n = prods.length;
    const cols = n === 1 ? 1 : (n === 2 || n === 4 ? 2 : 3);
    const cellW = cols === 1 ? 560 : (W - 2 * M - GAP * (cols - 1)) / cols;
    const chico = cellW < 400;
    const nameSize = chico ? 26 : 32;
    const priceSize = chico ? 42 : 52;
    const nameH = Math.round(nameSize * 1.25) * 2;
    const cellH = cellW + 16 + nameH + 8 + Math.round(priceSize * 1.2) + 24;
    const rows = Math.ceil(n / cols);
    const H = HH + M + rows * cellH + (rows - 1) * GAP + FH;
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);

    // Encabezado
    ctx.fillStyle = "#1c4b3f";
    ctx.fillRect(0, 0, W, HH);
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 54px ${FUENTE}`;
    ctx.fillText("PelSAS", M, 70);
    ctx.font = `400 32px ${FUENTE}`;
    ctx.fillStyle = "rgba(255,255,255,0.88)";
    ctx.fillText(recortar(ctx, "Lo de siempre para " + (cliente.nombre || ""), W - 2 * M), M, 118);

    // Productos
    const totalW = cols * cellW + GAP * (cols - 1);
    const x0 = (W - totalW) / 2;
    prods.forEach((p, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = x0 + col * (cellW + GAP);
      const y = HH + M + row * (cellH + GAP);

      ctx.fillStyle = "#f3f1ec";
      rr(ctx, x, y, cellW, cellW, 18);
      ctx.fill();
      const im = imgs[i];
      if (im) {
        ctx.save();
        rr(ctx, x, y, cellW, cellW, 18);
        ctx.clip();
        const pad = 14;
        const s = Math.min((cellW - 2 * pad) / im.naturalWidth, (cellW - 2 * pad) / im.naturalHeight);
        const w = im.naturalWidth * s;
        const h = im.naturalHeight * s;
        ctx.drawImage(im, x + (cellW - w) / 2, y + (cellW - h) / 2, w, h);
        ctx.restore();
      } else {
        ctx.fillStyle = "#6b716e";
        ctx.font = `400 ${nameSize}px ${FUENTE}`;
        ctx.textAlign = "center";
        ctx.fillText("Sin foto", x + cellW / 2, y + cellW / 2 + 10);
        ctx.textAlign = "left";
      }

      ctx.fillStyle = "#1f2624";
      ctx.font = `500 ${nameSize}px ${FUENTE}`;
      const lineas = ajustarTexto(ctx, p.nombre, cellW, 2);
      lineas.forEach((l, k) => ctx.fillText(l, x, y + cellW + 16 + nameSize + k * Math.round(nameSize * 1.25)));
      ctx.fillStyle = "#1c4b3f";
      ctx.font = `700 ${priceSize}px ${FUENTE}`;
      ctx.fillText(money(p.precio), x, y + cellW + 16 + nameH + 8 + priceSize);
    });

    // Pie
    ctx.fillStyle = "#e1ded6";
    ctx.fillRect(M, H - FH, W - 2 * M, 2);
    ctx.fillStyle = "#5c6663";
    ctx.font = `400 30px ${FUENTE}`;
    ctx.textAlign = "center";
    ctx.fillText(LINK_CATALOGO, W / 2, H - FH / 2 + 10);
    ctx.textAlign = "left";
  }

  function canvasABlob(tipo, calidad) {
    return new Promise((resolve, reject) => {
      try {
        $("contactarCanvas").toBlob((b) => (b ? resolve(b) : reject(new Error("No se pudo generar la imagen"))), tipo, calidad);
      } catch (e) { reject(e); }
    });
  }

  // ---------- Modal ----------
  function mensajeBase(c, dias) {
    return `Hola ${c.nombre}, ¿cómo andás? Hace ${dias} días que no te llevamos mercadería. ¿Te preparo lo de siempre? Respondeme con un sí y lo armamos.\n${LINK_CATALOGO}`;
  }

  // Número para WhatsApp en formato internacional de Uruguay (celulares 09x → 5989x).
  function telefonoWA(t) {
    let d = String(t || "").replace(/\D/g, "");
    if (!d) return "";
    if (d.startsWith("00")) d = d.slice(2);
    if (d.startsWith("598")) return d;
    if (/^09\d{7}$/.test(d)) return "598" + d.slice(1);
    if (/^9\d{7}$/.test(d)) return "598" + d;
    return d;
  }

  function mostrarMsg(texto, tipo) {
    const m = $("contactarMsg");
    m.textContent = texto || "";
    m.className = "msg" + (tipo ? " " + tipo : "");
  }

  function setBotones(habilitados) {
    const libre = !!(actual && actual.libre);
    ["contactarCompartir", "contactarDescargar", "contactarCopiarImg"].forEach((id) => { $(id).disabled = !habilitados; });
    // En "mensaje libre" el texto siempre se puede copiar o abrir en WhatsApp, haya tarjeta o no.
    ["contactarCopiarTxt", "contactarAbrirChat"].forEach((id) => { $(id).disabled = libre ? false : !habilitados; });
  }

  // Qué se ve en el modal: en "mensaje libre" la tarjeta y sus botones solo si se la incluye.
  function visibilidadBotones() {
    const libre = !!(actual && actual.libre);
    const conImagen = !libre || $("contactarIncluirTarjeta").checked;
    $("contactarCompartir").classList.toggle("hidden", !conImagen || !navigator.share);
    $("contactarDescargar").classList.toggle("hidden", !conImagen);
    $("contactarCopiarImg").classList.toggle("hidden", !conImagen || !(window.ClipboardItem && navigator.clipboard));
    $("contactarCanvas").classList.toggle("hidden", !conImagen);
    $("contactarChecks").classList.toggle("hidden", !conImagen);
    $("contactarLibreOpc").classList.toggle("hidden", !libre);
    $("contactarHecho").classList.toggle("hidden", libre);
  }

  function renderChecks() {
    const cont = $("contactarChecks");
    cont.innerHTML = "";
    actual.candidatos.forEach((p, i) => {
      const lab = document.createElement("label");
      lab.className = "contactar-check";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = actual.marcados.has(i);
      cb.addEventListener("change", () => {
        if (cb.checked) {
          if (actual.marcados.size >= MAX_EN_TARJETA) {
            cb.checked = false;
            mostrarMsg(`La tarjeta admite hasta ${MAX_EN_TARJETA} productos. Sacá uno para sumar otro.`, "error");
            return;
          }
          actual.marcados.add(i);
        } else {
          actual.marcados.delete(i);
        }
        mostrarMsg("");
        redibujar();
      });
      const txt = document.createElement("span");
      txt.className = "contactar-check-txt";
      txt.dataset.i = String(i);
      txt.textContent = `${p.nombre} — ${money(p.precio)}${p.sinFoto ? " (sin foto)" : ""}`;
      lab.appendChild(cb);
      lab.appendChild(txt);
      cont.appendChild(lab);
    });
  }

  async function redibujar() {
    const token = ++tokenDibujo;
    const idx = [];
    actual.candidatos.forEach((_, i) => { if (actual.marcados.has(i)) idx.push(i); });
    const canvas = $("contactarCanvas");
    if (!idx.length) {
      canvas.width = 1080;
      canvas.height = 10;
      setBotones(false);
      return;
    }
    const sel = idx.map((i) => actual.candidatos[i]);
    const imgs = await Promise.all(sel.map((p) => cargarImagen(p.foto)));
    if (token !== tokenDibujo) return;
    sel.forEach((p, k) => { p.sinFoto = !imgs[k]; });
    dibujarTarjeta(canvas, actual.cliente, sel, imgs);
    document.querySelectorAll(".contactar-check-txt").forEach((s) => {
      const p = actual.candidatos[Number(s.dataset.i)];
      s.textContent = `${p.nombre} — ${money(p.precio)}${p.sinFoto ? " (sin foto)" : ""}`;
    });
    setBotones(true);
  }

  async function abrirContactar(it) {
    const c = it.cliente;
    actual = { cliente: c, dias: it.dias, candidatos: [], marcados: new Set() };
    $("contactarTitulo").textContent = "Mensaje para " + c.nombre;
    $("contactarMensaje").value = mensajeBase(c, it.dias);
    $("contactarChecks").innerHTML = "";
    visibilidadBotones();
    setBotones(false);
    mostrarMsg("Preparando la tarjeta…");
    $("modalContactar").classList.remove("hidden");
    try {
      const cands = await calcularHabituales(c.id);
      if (!actual || actual.cliente !== c) return;
      actual.candidatos = cands;
      if (!cands.length) {
        mostrarMsg("No encontré productos de este cliente que sigan en el catálogo con precio. Podés mandar solo el texto.", "error");
        $("contactarAbrirChat").disabled = false;
        $("contactarCopiarTxt").disabled = false;
        return;
      }
      cands.slice(0, MAX_EN_TARJETA).forEach((_, i) => actual.marcados.add(i));
      renderChecks();
      await redibujar();
      mostrarMsg("");
    } catch (e) {
      console.error(e);
      mostrarMsg("No se pudo preparar la tarjeta: " + (e && e.message ? e.message : e), "error");
    }
  }

  // ---------- Mensaje libre (cualquier cliente, aviso puntual) ----------
  function textoLibre(c) {
    let plantilla = "";
    try { plantilla = localStorage.getItem(LIBRE_KEY) || ""; } catch (e) { /* sin almacenamiento */ }
    return plantilla ? plantilla.split("{nombre}").join(c.nombre) : `Hola ${c.nombre}, `;
  }

  function abrirLibre(c) {
    actual = { cliente: c, dias: null, libre: true, cargado: false, candidatos: [], marcados: new Set() };
    tokenDibujo++;
    $("contactarTitulo").textContent = "Mensaje para " + c.nombre;
    $("contactarMensaje").value = textoLibre(c);
    $("contactarChecks").innerHTML = "";
    $("contactarIncluirTarjeta").checked = false;
    visibilidadBotones();
    setBotones(false);
    mostrarMsg(telefonoWA(c.telefono) ? "" : "Este cliente no tiene celular cargado: en WhatsApp vas a elegir el chat a mano.");
    $("modalContactar").classList.remove("hidden");
    $("contactarMensaje").focus();
  }

  async function alternarTarjetaLibre() {
    visibilidadBotones();
    if (!actual || !actual.libre) return;
    if (!$("contactarIncluirTarjeta").checked) { tokenDibujo++; setBotones(false); mostrarMsg(""); return; }
    const c = actual.cliente;
    if (!actual.cargado) {
      mostrarMsg("Preparando la tarjeta…");
      try {
        const cands = await calcularHabituales(c.id);
        if (!actual || actual.cliente !== c) return;
        actual.candidatos = cands;
        actual.cargado = true;
        cands.slice(0, MAX_EN_TARJETA).forEach((_, i) => actual.marcados.add(i));
      } catch (e) {
        console.error(e);
        mostrarMsg("No se pudo preparar la tarjeta: " + (e && e.message ? e.message : e), "error");
        return;
      }
    }
    if (!actual.candidatos.length) {
      $("contactarIncluirTarjeta").checked = false;
      visibilidadBotones();
      mostrarMsg("Este cliente no tiene productos habituales en el catálogo para armar la tarjeta.", "error");
      return;
    }
    renderChecks();
    await redibujar();
    mostrarMsg("");
  }

  // ---------- Buscador de clientes ----------
  const norm = (s) => String(s == null ? "" : s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

  // Busca por nombre, dirección o número (todas las palabras tienen que aparecer). Sin proveedores.
  function filtrarClientes(texto) {
    const q = norm(texto).trim();
    if (!q) return { total: 0, lista: [] };
    const tokens = q.split(/\s+/);
    const hallados = clientesCache
      .filter((c) => !esProveedor(c))
      .filter((c) => {
        const h = norm(`${c.numero == null ? "" : c.numero} ${c.nombre} ${c.direccion || ""}`);
        return tokens.every((t) => h.includes(t));
      });
    const rank = (c) => (String(c.numero) === q ? 0 : norm(c.nombre).startsWith(q) ? 1 : 2);
    hallados.sort((a, b) => rank(a) - rank(b) || String(a.nombre).localeCompare(String(b.nombre), "es"));
    return { total: hallados.length, lista: hallados.slice(0, MAX_BUSQUEDA) };
  }

  async function buscarClientes() {
    const ul = $("contactarBuscarResultados");
    const info = $("contactarBuscarInfo");
    ul.innerHTML = "";
    info.textContent = "";
    if (!$("contactarBuscar").value.trim()) return;
    if (!clientesCache.length) { try { await cargarClientes(); } catch (e) { /* se muestra vacío */ } }
    const { total, lista } = filtrarClientes($("contactarBuscar").value);
    if (!total) { info.textContent = "No encontré clientes con eso."; return; }
    if (total > lista.length) info.textContent = `Mostrando ${lista.length} de ${total}. Escribí más para afinar.`;
    lista.forEach((c) => {
      const li = document.createElement("li");
      li.className = "contactar-item";
      const sinCel = !telefonoWA(c.telefono);
      li.innerHTML =
        `<div class="contactar-info">` +
        `<div class="cliente-li-nombre">#${c.numero ?? "—"} ${esc(c.nombre)}${sinCel ? ' <span class="contactar-sincel">sin celular</span>' : ""}</div>` +
        `<div class="cliente-li-dir">${esc(c.direccion || "sin dirección")}</div>` +
        `</div>`;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn-secondary";
      b.textContent = "Mensaje libre";
      b.addEventListener("click", () => abrirLibre(c));
      li.appendChild(b);
      ul.appendChild(li);
    });
  }

  function cerrarContactar() {
    $("modalContactar").classList.add("hidden");
    $("contactarIncluirTarjeta").checked = false;
    actual = null;
    tokenDibujo++;
    pintarLista();
  }

  function marcarContactado(auto) {
    if (!actual) return;
    const obj = leerContactados();
    obj[actual.cliente.id] = fechaHoyLocal();
    guardarContactados(obj);
    mostrarMsg(auto ? "Enviado. Quedó marcado como contactado." : "Marcado como contactado.", "ok");
  }

  const slug = (t) => String(t || "cliente").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "cliente";
  const nombreArchivo = () => `PelSAS-${slug(actual && actual.cliente.nombre)}.jpg`;

  async function compartir() {
    try {
      const blob = await canvasABlob("image/jpeg", 0.9);
      const file = new File([blob], nombreArchivo(), { type: "image/jpeg" });
      const datos = { files: [file], text: $("contactarMensaje").value };
      if (!(navigator.canShare && navigator.canShare(datos))) {
        mostrarMsg("Este navegador no puede compartir la imagen. Usá Descargar imagen o Copiar imagen.", "error");
        return;
      }
      await navigator.share(datos);
      if (actual && actual.libre) mostrarMsg("Enviado.", "ok");
      else marcarContactado(true);
    } catch (e) {
      if (e && e.name === "AbortError") return; // cerró el menú de compartir
      console.error(e);
      mostrarMsg("No se pudo compartir: " + (e && e.message ? e.message : e), "error");
    }
  }

  async function descargar() {
    try {
      const blob = await canvasABlob("image/jpeg", 0.9);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = nombreArchivo();
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      mostrarMsg("Imagen descargada.", "ok");
    } catch (e) {
      mostrarMsg("No se pudo descargar: " + (e && e.message ? e.message : e), "error");
    }
  }

  async function copiarImagen() {
    try {
      const blob = await canvasABlob("image/png");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      mostrarMsg("Imagen copiada. Pegala en el chat de WhatsApp.", "ok");
    } catch (e) {
      mostrarMsg("No se pudo copiar la imagen. Usá Descargar imagen.", "error");
    }
  }

  async function copiarTexto() {
    try {
      await navigator.clipboard.writeText($("contactarMensaje").value);
      mostrarMsg("Mensaje copiado.", "ok");
    } catch (e) {
      $("contactarMensaje").select();
      mostrarMsg("Seleccioné el texto: copialo con Ctrl+C.", "");
    }
  }

  function abrirChat() {
    const tel = telefonoWA(actual && actual.cliente.telefono);
    const url = `https://wa.me/${tel}?text=${encodeURIComponent($("contactarMensaje").value)}`;
    window.open(url, "_blank", "noopener");
  }

  // ---------- Arranque ----------
  function init() {
    if (!$("tab-contactar") || !$("modalContactar")) return;
    const tab = document.querySelector('.tab-btn[data-tab="contactar"]');
    if (tab) tab.addEventListener("click", () => renderContactar(false));
    $("contactarBuscar").addEventListener("input", buscarClientes);
    $("contactarIncluirTarjeta").addEventListener("change", alternarTarjetaLibre);
    $("contactarMensaje").addEventListener("input", () => {
      // En mensaje libre se recuerda el texto para el próximo cliente, con el nombre cambiado solo.
      if (!actual || !actual.libre || !actual.cliente.nombre) return;
      const plantilla = $("contactarMensaje").value.split(actual.cliente.nombre).join("{nombre}");
      try { localStorage.setItem(LIBRE_KEY, plantilla); } catch (e) { /* sin almacenamiento */ }
    });
    $("contactarVerHechos").addEventListener("change", pintarLista);
    $("contactarVerInactivos").addEventListener("change", pintarLista);
    $("contactarVerMas").addEventListener("click", () => { verMas = true; pintarLista(); });
    $("contactarActualizar").addEventListener("click", () => renderContactar(true));
    $("contactarX").addEventListener("click", cerrarContactar);
    $("contactarCerrar").addEventListener("click", cerrarContactar);
    $("contactarHecho").addEventListener("click", () => marcarContactado(false));
    $("contactarCompartir").addEventListener("click", compartir);
    $("contactarDescargar").addEventListener("click", descargar);
    $("contactarCopiarImg").addEventListener("click", copiarImagen);
    $("contactarCopiarTxt").addEventListener("click", copiarTexto);
    $("contactarAbrirChat").addEventListener("click", abrirChat);
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && !$("modalContactar").classList.contains("hidden")) cerrarContactar();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  // Solo para pruebas
  window.contactarInterno = { ritmo, calcularLista, telefonoWA, ajustarTexto, buscarEnCatalogo, mensajeBase, filtrarClientes, textoLibre };
})();
