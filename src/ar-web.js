// Motor WebAR experimental para iPad/Safari basado en 8th Wall SLAM + Three.js.
// Reutiliza las mismas coordenadas de rutas, destinos y objetos de señalética del editor.
import * as THREE from '../engine/three/three.module.js';
import { normalizar, CONFIG_URL, TIPOS } from './config.js';
import { crearFlechas, crearMarcador, pulsarFlechas, liberar, longitudRuta } from './signage.js';
import { AlineacionXR, proyectarEnRuta, mejorRuta, puntoA, rumboEntre, rumboDeCamara, anguloRelativo } from './ar-core.js';

window.THREE = THREE;
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DEG = Math.PI / 180, LOOKAHEAD = 40, ATRAS = 0.8, METROS_POR_MIN = 72;
const alXR = new AlineacionXR();
const estado = { config:null, ancla:null, destino:null, escena:null, camara:null, mundo:null, grupo:null, ruta:null, posModelo:new THREE.Vector3(), rumbo:0, iniciado:false, error:null };
let tiempo=0, ultimoDebug=0;

async function cargarConfig(){
  const r=await fetch(`${CONFIG_URL}?t=${Date.now()}`,{cache:'no-store'});
  if(!r.ok) throw new Error(`No se pudo cargar ${CONFIG_URL} (HTTP ${r.status})`);
  estado.config=normalizar(await r.json()).config;
  const pedido=params.get('a');
  estado.ancla=estado.config.anclajes.find(a=>a.id===pedido)||estado.config.anclajes[0]||null;
  $('webTitle').textContent=estado.config.sitio.nombre;
  $('webSite').textContent=estado.config.sitio.nombre;
  $('webSubtitle').textContent=estado.config.sitio.subtitulo+' · Seguimiento espacial WebAR';
  if(!estado.ancla) throw new Error('Este paquete no tiene anclajes QR configurados. Crea al menos un anclaje desde el editor y vuelve a exportar.');
  $('webDest').innerHTML='<option value="">Selecciona un destino</option>'+estado.config.puntos.map(p=>`<option value="${esc(p.id)}">${esc(p.nombre)}</option>`).join('');
  const d=params.get('d')||estado.ancla.destino;
  if(d && estado.config.puntos.some(p=>p.id===d)) $('webDest').value=d;
}
function esc(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function aviso(t){$('webInfo').textContent=t;}
function error(t){$('webError').textContent=t;}
function quitarGrupo(){if(estado.grupo&&estado.mundo){estado.mundo.remove(estado.grupo);liberar(estado.grupo);}estado.grupo=null;estado.ruta=null;}
function reconstruirGuia(){
  quitarGrupo();
  if(!estado.destino){aviso('Selecciona un destino para mostrar su recorrido.');return;}
  const p=estado.destino;
  const ruta=mejorRuta(estado.config.rutas.filter(r=>r.destino===p.id),[estado.posModelo.x,estado.posModelo.y,estado.posModelo.z]);
  estado.grupo=new THREE.Group();estado.mundo.add(estado.grupo);
  estado.grupo.add(crearMarcador(p,{resaltado:true}));
  if(!ruta){aviso(`Hacia ${p.nombre}: todavía no hay una ruta asociada.`);return;}
  estado.ruta=ruta;
  const flechas=crearFlechas({id:'webar',color:ruta.color,puntos:ruta.puntos},{pulso:true});
  estado.grupo.add(flechas);
  estado.grupo.userData.flechas=flechas.userData.flechas;
  actualizarGuia();
}
function actualizarGuia(){
  if(!estado.ruta||!estado.grupo)return;
  const g=proyectarEnRuta(estado.ruta.puntos,[estado.posModelo.x,estado.posModelo.y,estado.posModelo.z]);
  const total=longitudRuta(estado.ruta.puntos),restante=Math.max(0,total-g.s);
  for(const f of estado.grupo.userData.flechas)f.m.visible=f.s>g.s-ATRAS&&f.s<g.s+LOOKAHEAD;
  const objetivo=restante>1?puntoA(estado.ruta.puntos,Math.min(total,g.s+4)):estado.destino.pos;
  const rumbo=rumboEntre([estado.posModelo.x,0,estado.posModelo.z],objetivo);
  const rel=anguloRelativo(rumbo,estado.rumbo);
  const dir=Math.abs(rel)<0.35?'Sigue de frente':rel>0?'Gira a la izquierda':'Gira a la derecha';
  const min=Math.max(1,Math.round(restante/METROS_POR_MIN));
  aviso(restante<3?`¡Llegaste a ${estado.destino.nombre}!`:`${dir} · ${estado.destino.nombre}
${Math.round(restante)} m · ${min} min a pie · Desvío ${g.dist.toFixed(1)} m`);
}
// Fuerza el canvas de video a ocupar el viewport completo en Safari iPadOS.
function ajustarCanvasPantalla(canvas){
  if(!canvas) return;
  const aplicar=()=>{
    canvas.style.setProperty('position','fixed','important');
    canvas.style.setProperty('left','0','important');
    canvas.style.setProperty('top','0','important');
    canvas.style.setProperty('right','auto','important');
    canvas.style.setProperty('bottom','auto','important');
    canvas.style.setProperty('width','100vw','important');
    canvas.style.setProperty('height','100vh','important');
    canvas.style.setProperty('width','100dvw','important');
    canvas.style.setProperty('height','100dvh','important');
    canvas.style.setProperty('max-width','none','important');
    canvas.style.setProperty('max-height','none','important');
    canvas.style.setProperty('margin','0','important');
    canvas.style.setProperty('display','block','important');
  };
  aplicar();
  window.addEventListener('resize',aplicar,{passive:true});
  window.addEventListener('orientationchange',()=>setTimeout(aplicar,250),{passive:true});
  window.visualViewport?.addEventListener('resize',aplicar,{passive:true});
  if(window.ResizeObserver){
    const ro=new ResizeObserver(aplicar);
    ro.observe(document.documentElement);
  }
}

function iniciarPipeline(){
  const initScenePipelineModule=()=>({
    name:'chilquinta-ar-world-scene',
    onStart:({canvas})=>{
      ajustarCanvasPantalla(canvas || $('camerafeed'));
      const xr=XR8.Threejs.xrScene();
      estado.escena=xr.scene;estado.camara=xr.camera;estado.renderer=xr.renderer;
      const hemi=new THREE.HemisphereLight(0xffffff,0x687080,1.25);estado.escena.add(hemi);
      const amb=new THREE.AmbientLight(0xffffff,0.65);estado.escena.add(amb);
      estado.mundo=new THREE.Group();estado.escena.add(estado.mundo);
      XR8.XrController.updateCameraProjectionMatrix({origin:estado.camara.position,facing:estado.camara.quaternion});
      canvas.addEventListener('touchmove',e=>e.preventDefault(),{passive:false});
      $('webInicio').style.display='none';$('webPanel').style.display='flex';$('webExit').style.display='block';
      $('webAlign').disabled=false;
      aviso('Seguimiento activo. Mueve el iPad lentamente durante unos segundos, apunta al QR desde el punto de observación y toca «Alinear con QR».');
      estado.iniciado=true;
    },
    onUpdate:()=>{
      if(!estado.camara)return;
      tiempo+=1/30;
      if(estado._pendienteAlinear){
        estado._pendienteAlinear=false;
        const a=estado.ancla;
        alXR.calibrar({pos:estado.camara.position.clone(),quat:estado.camara.quaternion.clone()},a.pie,a.qr,{altura:1.3,sueloXR:0});
        alXR.aplicar(estado.mundo);
        alXR.aModelo(estado.camara.position,estado.posModelo);
        estado.rumbo=alXR.rumboModelo(estado.camara.quaternion);
        reconstruirGuia();
        aviso('Alineación completada. Camina despacio y mantén detalles del entorno dentro de la cámara.');
      }
      if(alXR.listo){
        alXR.aplicar(estado.mundo);
        alXR.aModelo(estado.camara.position,estado.posModelo);
        estado.rumbo=alXR.rumboModelo(estado.camara.quaternion);
        actualizarGuia();
        if(estado.grupo){for(const h of estado.grupo.children)if(h.userData.tipo==='ruta')pulsarFlechas(h,tiempo);}
      }
      if(params.has('debug')&&performance.now()-ultimoDebug>300){ultimoDebug=performance.now();$('webDebug').style.display='block';$('webDebug').textContent=`8th Wall SLAM
tracking: activo
modelo x:${estado.posModelo.x.toFixed(2)} y:${estado.posModelo.y.toFixed(2)} z:${estado.posModelo.z.toFixed(2)}
rumbo:${(estado.rumbo/DEG).toFixed(1)}°
phi:${(alXR.phi/DEG).toFixed(1)}°
ancla:${estado.ancla.nombre}`;}
    },
  });
  XR8.XrController.configure({});
  XR8.addCameraPipelineModules([
    XR8.GlTextureRenderer.pipelineModule(),
    XR8.Threejs.pipelineModule(),
    XR8.XrController.pipelineModule(),
    initScenePipelineModule(),
  ]);
  const canvas=$('camerafeed');
  ajustarCanvasPantalla(canvas);
  XR8.run({canvas,allowedDevices:XR8.XrConfig.device().MOBILE});
}
function esperarXR8(){return new Promise((resolve,reject)=>{
  if(window.XR8){resolve();return;}
  const t=setTimeout(()=>reject(new Error('No se pudo cargar el motor WebAR. Revisa la conexión a internet y vuelve a cargar la página.')),18000);
  window.addEventListener('xrloaded',()=>{clearTimeout(t);resolve();},{once:true});
});}
$('webStart').onclick=async()=>{
  $('webStart').disabled=true;$('webStart').textContent='Iniciando cámara y seguimiento…';
  try{await esperarXR8();iniciarPipeline();}catch(e){error(e.message);$('webStart').disabled=false;$('webStart').textContent='Reintentar';}
};
$('webFallback').onclick=()=>{const u=new URL('ar.html',location.href);u.search=location.search;u.searchParams.set('modo','giro');u.searchParams.set('webar','0');location.href=u.href;};
$('webAlign').onclick=()=>{if(estado.camara)estado._pendienteAlinear=true;};
$('webReAlign').onclick=()=>{estado._pendienteAlinear=true;aviso('Vuelve a apuntar al QR desde el círculo de observación y toca Alinear.');};
$('webDest').onchange=()=>{estado.destino=estado.config.puntos.find(p=>p.id===$('webDest').value)||null;if(alXR.listo)reconstruirGuia();};
$('webLeft').onclick=()=>{if(alXR.listo)alXR.girar(-1*DEG,estado.camara.position);};
$('webRight').onclick=()=>{if(alXR.listo)alXR.girar(1*DEG,estado.camara.position);};
$('webExit').onclick=()=>{try{XR8.stop();}catch{}location.href='ar.html?modo=giro&webar=0';};

(async()=>{try{await cargarConfig();$('webStart').disabled=false;$('webStart').textContent='Iniciar cámara y AR';}catch(e){error(e.message);$('webStart').disabled=true;}})();
