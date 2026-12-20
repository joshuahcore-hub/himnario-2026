// Proyección (1.12.0, Josué): "Generar proyección" en el computador del culto. Baja (una sola vez por versión) el
// PowerPoint maestro y la Biblia, que el servidor entrega solo a quien tiene el permiso, y arma el archivo
// "PPT Culto DD-MM-AAAA.pptx" con src/lib/armarProyeccion.ts. Todo queda guardado en el computador (Cache Storage):
// la siguiente vez es inmediato.
import { llaveDispositivo, ErrorDeRed } from '@/lib/api';
import type { MinutaData, ParsedSong } from '@/lib/types';
import { cadena, esMarcador, formatearFecha } from '@/lib/minutaUtils';
import { claveTitulo, type IndiceMaestro } from '@/lib/armarProyeccion';

export interface MetaProyeccion { version: string; partes: number; bytes: number; indice: IndiceMaestro }
export interface Biblia { libros: { n: string; c: string[][] }[] }

const CACHE = 'himnario-proyeccion';
const cabeceras = () => ({ Authorization: `Bearer ${llaveDispositivo()}` });

async function pedir(ruta: string): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(`/api/proyeccion/${ruta}`, { headers: cabeceras(), cache: 'no-store' });
  } catch {
    throw new ErrorDeRed('Sin conexión a internet.');
  }
  if (!r.ok) {
    const e = await r.json().catch(() => null);
    throw new Error(e?.error || `Error ${r.status}`);
  }
  return r;
}

/** Con caché: si ya se bajó, se usa lo guardado (sin internet también). */
async function conCache(clave: string, ruta: string, onBytes?: (n: number) => void): Promise<Response> {
  const cache = 'caches' in window ? await caches.open(CACHE) : null;
  const guardado = await cache?.match(clave);
  if (guardado) { onBytes?.(Number(guardado.headers.get('x-bytes') || 0)); return guardado; }
  const r = await pedir(ruta);
  const lector = r.body!.getReader();
  const trozos: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    trozos.push(value);
    n += value.length;
    onBytes?.(value.length);
  }
  const cuerpo = new Blob(trozos as BlobPart[]);
  const respuesta = new Response(cuerpo, { headers: { 'content-type': r.headers.get('content-type') || '', 'x-bytes': String(n) } });
  await cache?.put(clave, respuesta.clone());
  return respuesta;
}

let metaGuardada: MetaProyeccion | null = null;
export async function leerMeta(): Promise<MetaProyeccion> {
  try {
    metaGuardada = await (await pedir('meta')).json();
    // Memoria del navegador llena: igual se proyecta con lo que llegó (antes el error de espacio hacía fallar «Generar proyección»).
    try { localStorage.setItem('himnario_proyeccion_meta', JSON.stringify(metaGuardada)); } catch { /* sin espacio */ }
  } catch (e) {
    // Sin internet: la última que se usó (su maestro ya está guardado).
    const g = localStorage.getItem('himnario_proyeccion_meta');
    if (!g || !(e instanceof ErrorDeRed)) throw e;
    metaGuardada = JSON.parse(g);
  }
  return metaGuardada!;
}

// Versión de la Biblia (10-12-2026, regla 54): antes la Biblia bajada quedaba en el computador PARA SIEMPRE con la clave fija
// '/proyeccion/biblia' (una corrección subida a KV nunca llegaba). Al subir una Biblia corregida a KV, subir V_BIB: cada
// computador la vuelve a bajar y, sin internet, sigue usando la que ya tenía (nunca se queda sin Biblia).
// Lo sube solo herramientas/biblia_cotejo/subir_nube.py.
const V_BIB = 2;
const K_BIB = (v: number) => (v === 1 ? '/proyeccion/biblia' : `/proyeccion/biblia/v${v}`);
let bibliaGuardada: Promise<Biblia> | null = null;
async function bibliaConVersion(): Promise<Response> {
  try {
    const r = await conCache(K_BIB(V_BIB), `biblia?v=${V_BIB}`);
    if ('caches' in window && V_BIB > 1) {
      const cache = await caches.open(CACHE);
      for (let v = 1; v < V_BIB; v++) await cache.delete(K_BIB(v)).catch(() => false);
    }
    return r;
  } catch (e) { // sin señal: la versión anterior que ya estaba guardada
    if (!(e instanceof ErrorDeRed) || !('caches' in window)) throw e;
    const cache = await caches.open(CACHE);
    for (let v = V_BIB - 1; v >= 1; v--) { const g = await cache.match(K_BIB(v)); if (g) return g; }
    throw e;
  }
}
export function leerBiblia(): Promise<Biblia> {
  bibliaGuardada ??= bibliaConVersion().then(r => r.json()).catch(e => { bibliaGuardada = null; throw e; });
  return bibliaGuardada;
}

/** El maestro completo (en partes). onProgreso recibe 0..1. Borra versiones viejas guardadas. */
export async function bajarMaestro(meta: MetaProyeccion, onProgreso: (p: number) => void): Promise<Blob> {
  let bajados = 0;
  const partes: Blob[] = [];
  for (let i = 0; i < meta.partes; i++) {
    const r = await conCache(`/proyeccion/maestro/${meta.version}/${i}`, `parte/${meta.version}/${i}`, n => {
      bajados += n;
      onProgreso(Math.min(1, bajados / meta.bytes));
    });
    partes.push(await r.blob());
  }
  if ('caches' in window) {
    const cache = await caches.open(CACHE);
    for (const k of await cache.keys()) {
      const u = new URL(k.url);
      if (u.pathname.startsWith('/proyeccion/maestro/') && !u.pathname.includes(`/${meta.version}/`)) await cache.delete(k);
    }
  }
  return new Blob(partes);
}

/** Qué diapositivas lleva cada canto: número del himnario, o el título si no está en el himnario. */
export function clavesDeMinuta(m: Pick<MinutaData, 'cantos'>): { clave: string; canto: ParsedSong }[] {
  const out: { clave: string; canto: ParsedSong }[] = [];
  const agregar = (c: ParsedSong) => {
    // (1.13.4, Josué) Especial: una diapositiva "ESPECIAL <NOMBRE>" (ver armarProyeccion).
    if (c.isEspecial) { out.push({ clave: `e:${(c.nombre ?? '').toLocaleUpperCase('es')}`, canto: c }); return; }
    if (esMarcador(c)) return;
    out.push({ clave: c.hymnNumber && c.found !== false ? String(c.hymnNumber) : claveTitulo(c.title), canto: c });
  };
  for (const c of m.cantos) cadena(c).forEach(agregar); // (1.18.2) grupos de cualquier tamaño
  return out;
}

/** (1.32.0, Josué) Letra de un Especial a partir de sus fotos subidas (ids separados por coma): el servidor la lee con
 *  la IA una sola vez por imagen y la guarda. Una frase por elemento. Se recuerda en memoria (abrir el panel la pide
 *  antes, así al tocar Generar ya está). */
const letrasPedidas = new Map<string, Promise<string[]>>();
export function letraEspecial(imagen: string): Promise<string[]> {
  const ids = imagen.split(',').map(x => x.trim()).filter(Boolean);
  const k = ids.join(',');
  if (!letrasPedidas.has(k)) {
    letrasPedidas.set(k, (async () => {
      let r: Response;
      try {
        r = await fetch('/api/proyeccion/letra', {
          method: 'POST', headers: { ...cabeceras(), 'content-type': 'application/json' }, body: JSON.stringify({ ids }),
        });
      } catch { throw new ErrorDeRed('Sin conexión a internet.'); }
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `Error ${r.status}`);
      // (1.32.1, Josué) El título de la canción (si la foto lo trae) va primero, en MAYÚSCULAS, en su propia diapositiva.
      const d = await r.json() as { titulo?: string; lineas?: string[] };
      const lineas = d.lineas ?? [];
      return d.titulo && lineas.length ? [d.titulo.toLocaleUpperCase('es'), ...lineas] : lineas;
    })().catch(e => { letrasPedidas.delete(k); throw e; }));
  }
  return letrasPedidas.get(k)!;
}

/** Especiales de la minuta con foto de la letra: posición en clavesDeMinuta → ids de imagen. */
export const especialesConLetra = (m: Pick<MinutaData, 'cantos'>) =>
  clavesDeMinuta(m).map((x, i) => ({ i, nombre: x.canto.nombre ?? '', imagen: x.clave.startsWith('e:') ? x.canto.imagen ?? '' : '' }))
    .filter(x => x.imagen);

export const nombreArchivo = (fecha: string) => `PPT Culto ${formatearFecha(fecha)}.pptx`;

// ---- Carpeta donde se guarda (1.13.4, Josué: "elegirla una vez y que la recuerde", p. ej. el Escritorio del PC del
// culto). Con la API de archivos del navegador (Chrome/Edge); el permiso de la carpeta queda guardado en IndexedDB.
// Si el navegador no la tiene, se descarga como antes (carpeta de Descargas).
export type Carpeta = FileSystemDirectoryHandle & {
  queryPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
};
export const puedeElegirCarpeta = () => typeof window !== 'undefined' && 'showDirectoryPicker' in window;

function baseCarpeta(): Promise<IDBDatabase> {
  return new Promise((ok, mal) => {
    const r = indexedDB.open('himnario-proyeccion', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('carpeta');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}
export async function carpetaGuardada(): Promise<Carpeta | null> {
  if (!puedeElegirCarpeta()) return null;
  try {
    const db = await baseCarpeta();
    return await new Promise(ok => {
      const r = db.transaction('carpeta').objectStore('carpeta').get('destino');
      r.onsuccess = () => ok((r.result as Carpeta) ?? null);
      r.onerror = () => ok(null);
    });
  } catch { return null; }
}
/** (1.34.1) Corta una espera que Chrome deja colgada para siempre: devuelve COLGADA en vez de quedarse esperando. */
export const COLGADA = Symbol('colgada');
export function conLimite<T>(p: Promise<T>, ms: number): Promise<T | typeof COLGADA> {
  return Promise.race([p, new Promise<typeof COLGADA>(ok => setTimeout(() => ok(COLGADA), ms))]);
}

async function guardarCarpeta(c: Carpeta | null): Promise<void> {
  const db = await baseCarpeta();
  await new Promise<void>((ok, mal) => {
    const tx = db.transaction('carpeta', 'readwrite');
    if (c) tx.objectStore('carpeta').put(c, 'destino'); else tx.objectStore('carpeta').delete('destino');
    tx.oncomplete = () => ok();
    tx.onerror = () => mal(tx.error);
  });
}
/** (1.34.1) Olvida la carpeta guardada: se vuelve a descargar en Descargas. */
export const olvidarCarpeta = () => guardarCarpeta(null).catch(() => {});

export class CarpetaNoSirve extends Error {}
/** Abre el selector de carpetas (empieza en el Escritorio) y la recuerda. null si se canceló.
 *  (1.34.1) Si Chrome se cuelga al revisar el permiso de esa carpeta (le pasa con «Mi unidad» de Google Drive en
 *  Chrome 158: el 25-11-2026 el botón Generar quedó mudo), NO se guarda y lanza CarpetaNoSirve. */
export async function elegirCarpeta(): Promise<Carpeta | null> {
  let c: Carpeta;
  try {
    c = await (window as any).showDirectoryPicker({ id: 'proyeccion', mode: 'readwrite', startIn: 'desktop' });
  } catch { return null; }
  const q = await conLimite(c.queryPermission({ mode: 'readwrite' }).catch(() => 'denied' as PermissionState), 3000);
  if (q === COLGADA) throw new CarpetaNoSirve();
  try { await guardarCarpeta(c); } catch { /* sin base: sirve solo esta vez */ }
  return c;
}

/** Pide (si hace falta) el permiso de escribir en la carpeta. Llamarlo AL TOCAR "Generar" (necesita el toque).
 *  (1.34.1) Nunca se queda esperando: 'colgada' si Chrome no responde (Google Drive). */
export async function permisoCarpeta(c: Carpeta): Promise<'si' | 'no' | 'colgada'> {
  try {
    const q = await conLimite(c.queryPermission({ mode: 'readwrite' }), 3000);
    if (q === COLGADA) return 'colgada';
    if (q === 'granted') return 'si';
    // Aquí sí puede salir el cuadro de Chrome "¿Permitir editar?": se le da tiempo a la persona para contestar.
    const r = await conLimite(c.requestPermission({ mode: 'readwrite' }), 60_000);
    if (r === COLGADA) return 'colgada';
    return r === 'granted' ? 'si' : 'no';
  } catch { return 'no'; }
}

/** (1.22.0) Guarda el archivo en la carpeta (con permiso ya dado) o, si no se puede, lo descarga. Devuelve la carpeta o null. */
export async function guardarArchivo(blob: Blob, nombre: string, carpeta: Carpeta | null): Promise<string | null> {
  if (carpeta) {
    try {
      const archivo = await carpeta.getFileHandle(nombre, { create: true });
      const w = await (archivo as any).createWritable();
      await w.write(blob);
      await w.close();
      return carpeta.name;
    } catch { /* sin permiso o carpeta movida: se descarga */ }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombre;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return null;
}

/** Arma el PowerPoint y lo guarda en la carpeta elegida (o lo descarga). Devuelve dónde quedó. */
export async function generarProyeccion(minuta: Pick<MinutaData, 'cantos' | 'fecha'> & { id?: string },
  portada: { versiculo: string; referencia: string },
  onEstado: (e: { etapa: 'bajando' | 'armando'; progreso?: number }) => void,
  carpeta: Carpeta | null = null,
  predicacion: ArrayBuffer | null = null): Promise<{ carpeta: string | null; sinLetra: string[]; carpetaFallo: boolean }> {
  const meta = await leerMeta();
  // (1.32.0) Letra de los Especiales con foto (en paralelo con la bajada del maestro). Si la IA falla, la proyección
  // sale igual (solo con "ESPECIAL <NOMBRE>") y se avisa cuáles quedaron sin letra.
  const sinLetra: string[] = [];
  const letrasP = Promise.all(especialesConLetra(minuta).map(async e => {
    try { return [e.i, await letraEspecial(e.imagen)] as const; } catch { sinLetra.push(e.nombre); return [e.i, []] as const; }
  })).then(l => Object.fromEntries(l) as Record<number, string[]>);
  onEstado({ etapa: 'bajando', progreso: 0 });
  const maestro = await bajarMaestro(meta, p => onEstado({ etapa: 'bajando', progreso: p }));
  onEstado({ etapa: 'armando' });
  const [{ default: JSZip }, { armarProyeccion }, { diapositivasParaProyeccion }] = await Promise.all([
    import('jszip'), import('@/lib/armarProyeccion'), import('@/lib/predicacion')]);
  const zip = await JSZip.loadAsync(maestro);
  // (1.22.6) Predicación añadida (el "B y N" del hermano): al tamaño de diapositiva del maestro.
  let pred: string[] = [];
  if (predicacion) {
    const pres = (await zip.file('ppt/presentation.xml')?.async('string')) ?? '';
    const cx = +(pres.match(/<p:sldSz\b[^>]*\bcx="(\d+)"/)?.[1] ?? 9144000), cy = +(pres.match(/<p:sldSz\b[^>]*\bcy="(\d+)"/)?.[1] ?? 6858000);
    pred = await diapositivasParaProyeccion(await JSZip.loadAsync(predicacion), cx, cy, await leerBiblia().catch(() => undefined));
  }
  await armarProyeccion(zip, meta.indice, clavesDeMinuta(minuta).map(x => x.clave), portada, pred, await letrasP);
  const blob = await zip.generateAsync({
    type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 },
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  });
  // Aviso al administrador (no atrasa nada; si falla, da igual).
  if (minuta.id) fetch('/api/proyeccion/generada', {
    method: 'POST', headers: { ...cabeceras(), 'content-type': 'application/json' }, body: JSON.stringify({ minutaId: minuta.id }),
  }).catch(() => {});
  let carpetaFallo = false;
  if (carpeta) {
    // (1.34.1) Con límite: si la carpeta (Google Drive) no responde, se descarga igual en vez de quedarse esperando.
    const listo = await conLimite((async () => {
      const archivo = await carpeta.getFileHandle(nombreArchivo(minuta.fecha), { create: true });
      const w = await (archivo as any).createWritable();
      await w.write(blob);
      await w.close();
      return true;
    })().catch(() => false), 30_000);
    if (listo === true) return { carpeta: carpeta.name, sinLetra, carpetaFallo };
    carpetaFallo = listo === COLGADA;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombreArchivo(minuta.fecha);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { carpeta: null, sinLetra, carpetaFallo };
}

/** Computador: mouse y pantalla ancha (en el celular la opción no aparece). */
/** (1.33.5, Josué) Tablet: pantalla táctil grande (lado corto de 600 px o más). Derecha aprovecha todo el ancho. */
export const esTableta = () => typeof window !== 'undefined' && !esComputador()
  && Math.min(window.innerWidth, window.innerHeight) >= 600;
export const esComputador = () => typeof window !== 'undefined'
  && window.matchMedia('(hover: hover) and (pointer: fine)').matches && window.innerWidth >= 900;
