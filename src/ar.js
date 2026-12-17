// Guía AR por QR. Dos modos:
//  · AR con seguimiento (Android: Chrome + ARCore, vía WebXR): las flechas quedan fijas al piso y puedes caminar.
//  · Modo básico (iPad/iPhone u otros sin WebXR): solo sigue la rotación del dispositivo; se alinea en cada QR.
import * as THREE from '../engine/three/three.module.js';
import { normalizar, CONFIG_URL, TIPOS, leerBorrador } from './config.js';
import { crearFlechas, crearMarcador, pulsarFlechas, liberar, longitudRuta } from './signage.js';
import {
  SeguidorGiroscopio, SeguidorManual, Alineacion, AlineacionXR,
  proyectarEnRuta, mejorRuta, siguienteAncla, puntoA, rumboEntre, rumboDeCamara, anguloRelativo
} from './ar-core.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const LOOKAHEAD = 40;        // metros de ruta visibles por delante
const ATRAS = 0.8;           // metros ya recorridos que aún se ven
const METROS_POR_MIN = 72;   // caminata tranquila
const DEG = Math.PI / 180;
const K_AJUSTES = 'gemelo-ar-ajustes-v1', K_DESTINO = 'gemelo-ar-destino-v1';
const leer = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
const guardar = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* modo privado */ } };

const aj = Object.assign({ altura: 1.3, fov: 62 }, leer(K_AJUSTES) || {});
const estado = { config: null, ancla: null, destino: null, modo: 'inicio', guia: null, camara: false, sensor: 'ninguno', xr: null, xrInfo: { ok: false, motivo: '' } };

const video = $('video'), lienzo = $('lienzo');
let renderer = null;
try { renderer = new THREE.WebGLRenderer({ canvas: lienzo, alpha: true, antialias: true }); renderer.setClearColor(0x000000, 0); }
catch (e) { console.error(e); $('msgInicio').textContent = 'Este navegador no permite gráficos 3D (WebGL).'; }
const escena = new THREE.Scene();
const camara = new THREE.PerspectiveCamera(50, 1, 0.05, 300);
const mundo = new THREE.Group();   // contenido en coordenadas del modelo; en AR con seguimiento lleva la transformación modelo→XR
escena.add(mundo);
const al = new Alineacion();       // modo básico
const alXR = new AlineacionXR();   // AR con seguimiento
const posModelo = new THREE.Vector3();   // dónde está la persona, en coordenadas del modelo
const vXR = new THREE.Vector3(), qXR = new THREE.Quaternion();
let rumboCam = 0;                  // hacia dónde mira, en rumbo del modelo
let seguidor = null, grupoGuia = null, rejilla = null, tiempo = 0, ultimoTexto = '', ultimoDebug = 0;

/* ---------- Vista (modo básico) ---------- */
// aj.fov = ángulo de visión del lado largo del cuadro de la cámara; se adapta a la proporción y al recorte «cover».
function ajustarVista() {
  if (estado.xr) return; // en AR con seguimiento la cámara y el tamaño los maneja WebXR
  const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
  if (renderer) { renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2)); renderer.setSize(w, h, false); }
  const vw = video.videoWidth || 4, vh = video.videoHeight || 3;
  const largo = aj.fov * DEG;
  const fovVideoV = vh >= vw ? largo : 2 * Math.atan(Math.tan(largo / 2) * vh / vw);
  const av = vw / vh, ac = w / h;
  const fovV = ac >= av ? 2 * Math.atan(Math.tan(fovVideoV / 2) * av / ac) : fovVideoV;
  camara.aspect = ac; camara.fov = fovV / DEG; camara.updateProjectionMatrix();
}
addEventListener('resize', ajustarVista);
addEventListener('orientationchange', () => setTimeout(ajustarVista, 250));
video.addEventListener('loadedmetadata', ajustarVista);
function pasarA(modo) { estado.modo = modo; document.body.dataset.modo = modo; }

/* ---------- Datos y capacidades ---------- */
async function detectarXR() {
  if (params.get('modo') === 'giro') return { ok: false, motivo: 'modo básico solicitado en el enlace' };
  if (!navigator.xr) return { ok: false, motivo: 'este navegador no ofrece WebXR (iPad/iPhone)' };
  try {
    return (await navigator.xr.isSessionSupported('immersive-ar')) ? { ok: true, motivo: '' }
      : { ok: false, motivo: 'este equipo no ofrece AR con seguimiento (¿Chrome actualizado y «Servicios de Google Play para RA» instalados?)' };
  } catch (e) { return { ok: false, motivo: e.message }; }
}

async function cargar() {
  estado.xrInfo = await detectarXR();
  try {
    let crudo = params.has('borrador') ? leerBorrador() : null; // prueba desde el editor, sin publicar
    if (!crudo) {
      const r = await fetch(`${CONFIG_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      crudo = await r.json();
    }
    estado.config = normalizar(crudo).config;
  } catch (e) {
    $('msgInicio').textContent = `No se pudo cargar la configuración del sitio (${e.message}).`;
    return;
  }
  const c = estado.config;
  $('inSitio').textContent = c.sitio.nombre;
  $('inSub').textContent = params.has('borrador') ? 'Vista de prueba con el borrador del editor' : c.sitio.subtitulo;
  $('hSitio').textContent = c.sitio.nombre;
  const pedido = params.get('a');
  estado.ancla = c.anclajes.find((a) => a.id === pedido) || null;
  const caja = $('inAncla');
  if (estado.ancla) {
    caja.className = 'ok'; caja.textContent = `📍 Estás en: ${estado.ancla.nombre}`;
  } else if (c.anclajes.length) {
    caja.className = 'mal';
    caja.innerHTML = `${pedido ? 'No reconocí este QR.' : 'Falta indicar el QR.'} Elige dónde estás:<select id="selInicio"></select>`;
    const sel = $('selInicio');
    sel.innerHTML = c.anclajes.map((a) => `<option value="${a.id}">${a.nombre.replace(/</g, '&lt;')}</option>`).join('');
    sel.onchange = () => { estado.ancla = c.anclajes.find((a) => a.id === sel.value); revisarListo(); };
    estado.ancla = c.anclajes[0];
  } else {
    caja.className = 'mal'; caja.textContent = 'Este sitio todavía no tiene anclajes QR configurados.';
  }
  if (!isSecureContext) $('msgInicio').textContent = 'Para usar la cámara esta página debe abrirse por HTTPS.';
  const xr = estado.xrInfo;
  $('capacidad').textContent = xr.ok ? '✔ AR con seguimiento disponible en este equipo.' : `Modo básico (sin seguimiento): ${xr.motivo}.`;
  $('btnIniciar').textContent = xr.ok ? 'Iniciar AR' : 'Iniciar cámara y sensores';
  $('btnModoGiro').classList.toggle('oculto', !xr.ok);
  $('notaModo').textContent = xr.ok
    ? 'Alinea con el QR y luego camina siguiendo las flechas: quedan fijas al piso. Si se corren, usa Ajustes o vuelve a alinear en otro QR.'
    : 'La guía se alinea en cada QR y sigue solo el giro del dispositivo, no tus pasos. Si caminas varios metros, escanea el siguiente QR del camino.';
  revisarListo();
}
function revisarListo() { $('btnIniciar').disabled = !(estado.config && estado.ancla && renderer); $('btnModoGiro').disabled = $('btnIniciar').disabled; }

/* ---------- Inicio: AR con seguimiento (WebXR) ---------- */
async function iniciarXR() {
  $('btnIniciar').disabled = true; $('btnModoGiro').disabled = true; $('msgInicio').textContent = 'Abriendo AR…';
  let sesion = null;
  try { // requestSession debe llamarse dentro del toque del usuario
    sesion = await navigator.xr.requestSession('immersive-ar', { requiredFeatures: ['local'], optionalFeatures: ['hit-test', 'dom-overlay'], domOverlay: { root: document.body } });
    if (!sesion.domOverlayState) throw new Error('el navegador no puede mostrar los controles sobre la cámara');
    renderer.xr.enabled = true; renderer.xr.setReferenceSpaceType('local');
    await renderer.xr.setSession(sesion);
  } catch (e) {
    console.warn('AR con seguimiento no disponible:', e);
    try { await sesion?.end(); } catch { /* ya cerrada */ }
    renderer.xr.enabled = false;
    $('msgInicio').textContent = `No se pudo abrir el AR con seguimiento (${e.message}). Prueba el modo básico.`;
    revisarListo();
    return;
  }
  const xr = { sesion, ref: renderer.xr.getReferenceSpace(), hit: null, pendienteAlinear: false, pendienteSuelo: false, perdido: false, rumbo: 0, frames: 0, inicio: performance.now() };
  try { // hit-test: opcional, para medir el piso real
    const visor = await sesion.requestReferenceSpace('viewer');
    xr.hit = await sesion.requestHitTestSource({ space: visor });
  } catch { xr.hit = null; }
  sesion.addEventListener('end', alTerminarXR);
  estado.xr = xr; estado.sensor = 'xr';
  document.documentElement.classList.add('xr'); document.body.dataset.xr = '1';
  $('btnSalir').classList.remove('oculto'); $('btnAjustarPiso').classList.toggle('oculto', !xr.hit);
  $('hAncla').textContent = ` · ${estado.ancla.nombre}`;
  pasarA('alinear');
}
function alTerminarXR() {
  if (estado.xr?.hit) { try { estado.xr.hit.cancel(); } catch { /* nada */ } }
  estado.xr = null; alXR.listo = false; estado.sensor = 'ninguno';
  document.documentElement.classList.remove('xr'); delete document.body.dataset.xr;
  $('btnSalir').classList.add('oculto'); $('bannerSeg').classList.add('oculto');
  if (renderer) renderer.xr.enabled = false;
  mundo.position.set(0, 0, 0); mundo.rotation.set(0, 0, 0);
  if (grupoGuia) { mundo.remove(grupoGuia); liberar(grupoGuia); grupoGuia = null; } estado.guia = null;
  ajustarVista(); pasarA('inicio'); $('msgInicio').textContent = 'La sesión AR terminó.'; revisarListo();
}

/* ---------- Inicio: modo básico (giroscopio) ---------- */
async function iniciarGiro() {
  $('btnIniciar').disabled = true; $('btnModoGiro').disabled = true; $('msgInicio').textContent = 'Solicitando permisos…';
  let permiso = 'granted';
  try { // iOS exige pedirlo dentro del toque del usuario
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') permiso = await DeviceOrientationEvent.requestPermission();
  } catch (e) { permiso = 'denied'; }
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('sin cámara');
    const flujo = await Promise.race([
      navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }),
      new Promise((_, rechazar) => setTimeout(() => rechazar(new Error('la cámara no respondió')), 10000))
    ]);
    video.srcObject = flujo; await video.play(); estado.camara = true;
  } catch (e) { estado.camara = false; console.warn('Cámara no disponible:', e); if (/no respondió/.test(e.message)) toast('La cámara no respondió. Recarga la página y vuelve a intentar.', 8000); }
  const giro = new SeguidorGiroscopio();
  if (permiso !== 'denied') giro.iniciar();
  const hayGiro = permiso !== 'denied' && await giro.esperarPrimero(1500);
  seguidor = hayGiro ? giro : new SeguidorManual(lienzo);
  estado.sensor = seguidor.nombre;
  if (!estado.camara) { rejilla = new THREE.GridHelper(60, 60, 0x4a6a90, 0x22344f); rejilla.position.y = estado.ancla.pie[1]; escena.add(rejilla); }
  ajustarVista();
  $('hAncla').textContent = ` · ${estado.ancla.nombre}`;
  pasarA('alinear');
  const nota = [];
  if (!estado.camara) nota.push('Sin cámara: se muestra solo la guía.');
  if (!hayGiro) nota.push('Sin sensores de movimiento: arrastra el dedo para girar la vista.');
  if (nota.length) toast(nota.join(' '), 7000);
}

/* ---------- Alinear ---------- */
function alinear() {
  if (estado.xr) { estado.xr.pendienteAlinear = true; return; } // se resuelve en el próximo cuadro, con la pose real
  const a = estado.ancla;
  al.calibrar(seguidor.cuaternion(), a.pie, a.qr, aj.altura);
  if (rejilla) rejilla.position.y = a.pie[1];
  completarAlineacion();
}
function completarAlineacion() {
  pasarA('guia');
  const recordado = leer(K_DESTINO);
  if (!estado.destino && recordado && Date.now() - recordado.t < 2 * 3600 * 1000) estado.destino = estado.config.puntos.find((p) => p.id === recordado.id) || null;
  const pedido = params.get('d') || estado.ancla.destino; // un QR puede estar dedicado a un destino
  if (pedido) estado.destino = estado.config.puntos.find((p) => p.id === pedido) || estado.destino;
  if (!estado.xr) posModelo.set(estado.ancla.pie[0], estado.ancla.pie[1], estado.ancla.pie[2]);
  renderDestinos(); reconstruirGuia();
}

/* ---------- Guía ---------- */
function elegirDestino(p) {
  estado.destino = estado.destino && estado.destino.id === p.id ? null : p;
  if (estado.destino) guardar(K_DESTINO, { id: p.id, t: Date.now() });
  renderDestinos(); reconstruirGuia();
}
function renderDestinos() {
  const cont = $('destinos'); cont.innerHTML = '';
  for (const p of estado.config.puntos) {
    const tipo = TIPOS[p.tipo] || TIPOS.otro;
    const b = document.createElement('button');
    b.className = `btn ${estado.destino && estado.destino.id === p.id ? 'activo' : ''}`;
    b.textContent = `${tipo.icono} ${p.nombre}`;
    b.onclick = () => elegirDestino(p);
    cont.appendChild(b);
  }
}
function reconstruirGuia() {
  if (grupoGuia) { mundo.remove(grupoGuia); liberar(grupoGuia); grupoGuia = null; }
  estado.guia = null; ultimoTexto = '';
  const d = estado.destino;
  if (!d) { mostrarGuia('Elige a dónde quieres ir', 'Toca un destino abajo'); $('brujula').classList.add('oculto'); return; }
  grupoGuia = new THREE.Group(); mundo.add(grupoGuia);
  grupoGuia.add(crearMarcador(d, { resaltado: true }));
  const ruta = mejorRuta(estado.config.rutas.filter((r) => r.destino === d.id), [posModelo.x, posModelo.y, posModelo.z]);
  if (!ruta) { mostrarGuia(`Hacia ${d.nombre}`, 'Este destino aún no tiene camino marcado'); $('brujula').classList.add('oculto'); return; }
  // Todas las flechas de la ruta, fijas al mundo; en cada cuadro solo se muestran las cercanas por delante.
  const flechas = crearFlechas({ id: 'ar', color: ruta.color, puntos: ruta.puntos }, { pulso: true });
  grupoGuia.add(flechas);
  estado.guia = { ruta, total: longitudRuta(ruta.puntos), flechas: flechas.userData.flechas, s: 0, desvio: 0, restante: 0, sig: null, sSig: -99, rumbo: 0 };
  actualizarGuia();
}
function actualizarGuia() {
  const g = estado.guia;
  if (!g) return;
  const pr = proyectarEnRuta(g.ruta.puntos, [posModelo.x, posModelo.y, posModelo.z]);
  g.s = pr.s; g.desvio = pr.dist; g.restante = Math.max(0, g.total - pr.s);
  for (const f of g.flechas) f.m.visible = f.s > pr.s - ATRAS && f.s < pr.s + LOOKAHEAD;
  if (Math.abs(pr.s - g.sSig) > 1) { g.sSig = pr.s; g.sig = siguienteAncla(estado.config, g.ruta, pr.s, estado.ancla.id); }
  const objetivo = g.restante > 1 ? puntoA(g.ruta.puntos, Math.min(g.total, pr.s + 4)) : estado.destino.pos;
  g.rumbo = rumboEntre([posModelo.x, 0, posModelo.z], objetivo);
  $('brujula').classList.toggle('oculto', g.restante <= 1);
}
function mostrarGuia(titulo, detalle) {
  const t = `${titulo}|${detalle}`;
  if (t === ultimoTexto) return;
  ultimoTexto = t;
  $('guiaTexto').innerHTML = `${titulo.replace(/</g, '&lt;')}<small>${detalle.replace(/</g, '&lt;')}</small>`;
}
function textoGuia(rel) {
  const g = estado.guia, d = estado.destino;
  if (!g) return;
  if (estado.xr && g.desvio > 6) return mostrarGuia(`Hacia ${d.nombre}`, `Te alejaste ${Math.round(g.desvio)} m de la ruta. Vuelve hacia las flechas.`);
  if (!estado.xr && g.desvio > 8) return mostrarGuia(`Hacia ${d.nombre}`, `Este QR está a ${Math.round(g.desvio)} m del camino. Ve al QR de la entrada o elige otro punto en Ajustes.`);
  if (g.restante < 3) return mostrarGuia(`¡Llegaste a ${d.nombre}!`, 'Está justo aquí');
  const min = Math.max(1, Math.round(g.restante / METROS_POR_MIN));
  const dir = Math.abs(rel) < 0.35 ? 'Sigue de frente' : rel > 0 ? 'Gira a la izquierda' : 'Gira a la derecha';
  const sig = g.sig ? `Próximo QR: ${g.sig.ancla.nombre} (a ${Math.round(g.sig.metros)} m)` : (g.restante > 25 ? 'Sigue las flechas hasta el destino' : 'Ya casi llegas');
  mostrarGuia(`${dir} · ${d.nombre}`, `${Math.round(g.restante)} m · ${min} min a pie · ${sig}`);
}

/* ---------- Ciclo de dibujo ---------- */
const pose = { pos: new THREE.Vector3(), quat: new THREE.Quaternion() };
let anterior = 0;
function cicloGiro() {
  if (!seguidor) return;
  al.altura = aj.altura;
  if (al.listo && estado.modo === 'guia') al.camara(seguidor.cuaternion(), pose);
  else { pose.quat.copy(seguidor.cuaternion()); pose.pos.set(estado.ancla.pie[0], estado.ancla.pie[1] + aj.altura, estado.ancla.pie[2]); }
  camara.position.copy(pose.pos); camara.quaternion.copy(pose.quat);
  rumboCam = rumboDeCamara(pose.quat);
}
function cicloXR(frame) {
  const xr = estado.xr;
  if (!frame) return;
  xr.frames++;
  const p = frame.getViewerPose(xr.ref);
  xr.perdido = !p || p.emulatedPosition === true;
  if (!p) return;
  const t = p.transform;
  vXR.set(t.position.x, t.position.y, t.position.z); qXR.set(t.orientation.x, t.orientation.y, t.orientation.z, t.orientation.w);
  xr.rumbo = rumboDeCamara(qXR);
  if (xr.pendienteAlinear) {
    xr.pendienteAlinear = false;
    if (xr.perdido) toast('El seguimiento aún no está listo. Mueve un poco el teléfono y vuelve a tocar Alinear.', 5000);
    else {
      const a = estado.ancla;
      alXR.calibrar({ pos: vXR, quat: qXR }, a.pie, a.qr, { altura: aj.altura });
      alXR.aModelo(vXR, posModelo); // la guía se construye con la posición ya alineada
      completarAlineacion();
      toast(`Alineado en «${a.nombre}». Camina siguiendo las flechas.`, 4500);
    }
  }
  if (xr.pendienteSuelo) {
    xr.pendienteSuelo = false;
    const r = xr.hit ? frame.getHitTestResults(xr.hit) : [];
    const hp = r.length ? r[0].getPose(xr.ref) : null;
    const bajo = hp ? vXR.y - hp.transform.position.y : null; // cuántos metros bajo el dispositivo está la superficie medida
    xr.ultimoHit = hp ? { y: hp.transform.position.y, bajo } : null;
    if (!hp || !alXR.listo) toast(alXR.listo ? 'No encontré el piso: apunta al suelo, mueve un poco el teléfono y vuelve a intentar.' : 'Primero alinea con el QR.', 5000);
    else if (bajo < 0.7 || bajo > 2.0) toast(`Esa superficie está a ${bajo.toFixed(2)} m bajo el teléfono: no parece el piso (¿un auto, una pared?). Apunta al suelo.`, 6000);
    else { alXR.fijarSuelo(hp.transform.position.y, estado.ancla.pie[1]); toast(`Piso ajustado (${bajo.toFixed(2)} m bajo el teléfono).`, 3500); }
  }
  if (alXR.listo) {
    alXR.aplicar(mundo);
    alXR.aModelo(vXR, posModelo);
    rumboCam = alXR.rumboModelo(qXR);
  }
}
function ciclo(ahora, frame) {
  const dt = Math.min(0.1, (ahora - anterior) / 1000); anterior = ahora; tiempo += dt;
  if (!renderer) return;
  if (estado.modo === 'inicio' && !estado.xr) return; // la pantalla de inicio tapa todo: no gastar batería dibujando
  if (estado.xr) cicloXR(frame); else cicloGiro();
  const guiando = estado.modo === 'guia' && (estado.xr ? alXR.listo : al.listo);
  if (grupoGuia) { grupoGuia.visible = guiando; for (const h of grupoGuia.children) if (h.userData.tipo === 'ruta') pulsarFlechas(h, tiempo); }
  if (guiando && estado.guia) {
    actualizarGuia();
    const rel = anguloRelativo(estado.guia.rumbo, rumboCam);
    $('brujula').firstElementChild.style.transform = `rotate(${(-rel * 180 / Math.PI).toFixed(1)}deg)`;
    textoGuia(rel);
  }
  if (estado.xr) {
    $('bannerSeg').classList.toggle('oculto', !(estado.xr.perdido && guiando));
    if (estado.modo === 'alinear') { // ARCore necesita unos segundos de movimiento para estabilizar su mapa
      const listo = performance.now() - estado.xr.inicio > 3000 && !estado.xr.perdido, b = $('btnAlinear');
      if (b.disabled === listo) { b.disabled = !listo; b.textContent = listo ? 'Alinear' : 'Preparando seguimiento… mueve el teléfono despacio'; }
    }
  }
  if (params.has('debug') && ahora - ultimoDebug > 250) { ultimoDebug = ahora; pintarDebug(); }
  renderer.render(escena, camara);
}
function pintarDebug() {
  const g = estado.guia, el = $('debug'); el.classList.remove('oculto');
  const n = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '—');
  el.textContent = [
    `modo ${estado.xr ? 'XR' : 'giro'}  cuadros ${estado.xr ? estado.xr.frames : '-'}  seguimiento ${estado.xr ? (estado.xr.perdido ? 'PERDIDO' : 'ok') : '-'}`,
    `pos modelo x ${n(posModelo.x)} z ${n(posModelo.z)} y ${n(posModelo.y)}`,
    `rumbo ${n(((rumboCam / DEG) % 360 + 360) % 360, 1)}°  phi ${n(alXR.phi / DEG, 1)}°  tg ${n(alXR.tg.x)} ${n(alXR.tg.y)} ${n(alXR.tg.z)}`,
    g ? `ruta s ${n(g.s, 1)}/${n(g.total, 1)}  desvío ${n(g.desvio, 1)}  rumbo-obj ${n(g.rumbo / DEG, 0)}°` : 'sin ruta',
    `altura ${n(aj.altura)}  ancla ${estado.ancla ? estado.ancla.nombre : '-'}`
  ].join('\n');
}

/* ---------- Ajustes y avisos ---------- */
let temporizadorAviso = 0;
function toast(msg, ms = 4000) {
  let el = $('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.style.cssText = 'position:fixed;z-index:9;left:12px;right:12px;top:calc(env(safe-area-inset-top,0px) + 64px);margin:auto;max-width:520px;padding:10px 14px;border-radius:12px;background:rgba(11,22,38,.94);border:1px solid #25395a;text-align:center'; document.body.appendChild(el); }
  el.textContent = msg; el.style.display = 'block';
  clearTimeout(temporizadorAviso); temporizadorAviso = setTimeout(() => { el.style.display = 'none'; }, ms);
}
function pintarAjustes() {
  $('rAltura').value = aj.altura; $('vAltura').textContent = Number(aj.altura).toFixed(2);
  $('rFov').value = aj.fov; $('vFov').textContent = aj.fov;
  $('selAncla').innerHTML = estado.config.anclajes.map((a) => `<option value="${a.id}" ${estado.ancla && a.id === estado.ancla.id ? 'selected' : ''}>${a.nombre.replace(/</g, '&lt;')}</option>`).join('');
}
$('btnIniciar').onclick = () => (estado.xrInfo.ok ? iniciarXR() : iniciarGiro());
// Recarga con ?modo=giro: así el modo básico nunca consulta WebXR (mismo camino ya probado en iPad).
$('btnModoGiro').onclick = () => {
  // Cambia al modo básico en la misma página: evita recargar el inicio y vuelve
  // a pedir cámara/sensores directamente desde el gesto del usuario.
  estado.xrInfo = { ok: false, motivo: 'modo básico elegido por el usuario' };
  $('btnModoGiro').classList.add('oculto');
  $('btnIniciar').textContent = 'Iniciar cámara y sensores';
  $('capacidad').textContent = 'Modo básico seleccionado: la guía sigue el giro, no la posición al caminar.';
  $('notaModo').textContent = 'Alinea en cada QR durante el recorrido.';
  iniciarGiro();
};
$('btnAlinear').onclick = alinear;
$('btnRealinear').onclick = () => { pasarA('alinear'); };
$('btnSalir').onclick = () => { try { estado.xr?.sesion.end(); } catch { /* ya cerrada */ } };
$('btnAjustes').onclick = () => { if (!estado.config) return; pintarAjustes(); $('ajustes').classList.toggle('oculto'); };
$('btnCerrarAjustes').onclick = () => $('ajustes').classList.add('oculto');
$('rAltura').oninput = (e) => {
  const nueva = Number(e.target.value);
  if (estado.xr && alXR.listo) alXR.subir(-(nueva - aj.altura)); // la altura corrige dónde está el piso respecto al dispositivo
  aj.altura = nueva; $('vAltura').textContent = aj.altura.toFixed(2); guardar(K_AJUSTES, aj);
};
$('rFov').oninput = (e) => { aj.fov = Number(e.target.value); $('vFov').textContent = aj.fov; guardar(K_AJUSTES, aj); ajustarVista(); };
$('btnIzq').onclick = () => { al.ajuste -= 2 * DEG; };
$('btnDer').onclick = () => { al.ajuste += 2 * DEG; };
// AR con seguimiento: afinar la alineación. ◀/▶ mueven las flechas en pantalla; el giro es alrededor de la persona.
const xrListo = () => estado.xr && alXR.listo;
$('btnXrIzq').onclick = () => { if (xrListo()) alXR.girar(+1 * DEG, vXR); };
$('btnXrDer').onclick = () => { if (xrListo()) alXR.girar(-1 * DEG, vXR); };
$('btnXrAdelante').onclick = () => { if (xrListo()) alXR.desplazar(0.1, 0, estado.xr.rumbo); };
$('btnXrAtras').onclick = () => { if (xrListo()) alXR.desplazar(-0.1, 0, estado.xr.rumbo); };
$('btnXrIzqLado').onclick = () => { if (xrListo()) alXR.desplazar(0, -0.1, estado.xr.rumbo); };
$('btnXrDerLado').onclick = () => { if (xrListo()) alXR.desplazar(0, 0.1, estado.xr.rumbo); };
$('btnPisoSube').onclick = () => { if (xrListo()) alXR.subir(0.05); };
$('btnPisoBaja').onclick = () => { if (xrListo()) alXR.subir(-0.05); };
$('btnAjustarPiso').onclick = () => { if (estado.xr) { estado.xr.pendienteSuelo = true; $('ajustes').classList.add('oculto'); } };
$('selAncla').onchange = (e) => {
  estado.ancla = estado.config.anclajes.find((a) => a.id === e.target.value) || estado.ancla;
  $('hAncla').textContent = ` · ${estado.ancla.nombre}`; $('ajustes').classList.add('oculto'); pasarA('alinear');
};

window.AR = { estado, camara, al, alXR, escena, mundo, aj, posModelo, get rumboCam() { return rumboCam; }, get seguidor() { return seguidor; } };
if (renderer) renderer.setAnimationLoop(ciclo);
cargar();
