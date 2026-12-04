// API del Himnario 2026 (Cloudflare Pages Functions + D1).
// Roles:
//   visor   — cualquiera: usa el himnario. Las minutas solo con permiso "Ver minutas" (1.11.0: hay que registrarse).
//   creador — celular aprobado por el admin: crea/edita/borra minutas.
//   admin   — celular activado con la clave de administrador (secreto ADMIN_KEY): aprueba creadores, ve historial.
// Cada celular se identifica con "Authorization: Bearer <llave>"; aquí solo se guarda el SHA-256 de la llave.

interface Env {
  DB: D1Database;
  ADMIN_KEY?: string;
  /** Clave gratis de Google AI Studio (secreto). Sin ella, la lectura de fotos usa solo el PC de respaldo. */
  GEMINI_API_KEY?: string;
  /** Modelo de Gemini a usar (opcional; por defecto se prueban los de MODELOS_GEMINI). */
  GEMINI_MODELO?: string;
  /** Secreto compartido con el PC de respaldo (Ollama) para que pueda avisar que está en línea. */
  PC_SECRET?: string;
  /** (1.34.0) Secreto del CONECTOR interno: Claude lee los equipos y les pone ajustes (tema) desde el PC, sin tocar su pantalla. */
  CONECTOR_SECRET?: string;
  /** Notificaciones (1.11.0): par de claves VAPID de la app (secretos; ver scripts/claves-notificaciones.mjs).
   *  VAPID_PRIVADA = JWK (JSON) de la clave privada P-256; VAPID_PUBLICA = clave pública (base64url, sin comprimir). */
  VAPID_PRIVADA?: string;
  VAPID_PUBLICA?: string;
  /** Proyección (1.12.0): maestro de PowerPoint en partes, su índice y la Biblia (Cloudflare KV). */
  PROYECCION?: KVNamespace;
  /** Para tareas que siguen después de responder (enviar notificaciones). Lo pone onRequest. */
  esperar?: (p: Promise<unknown>) => void;
}

interface Dispositivo {
  id: string;
  nombre: string;
  color: string;
  rol: 'creador' | 'admin';
  estado: 'pendiente' | 'aprobado' | 'rechazado' | 'deshabilitado';
  /** 0 = músico: tiene nombre (recibe recordatorios) pero no crea minutas (1.7.1). */
  crea_minutas: number;
  /** 1 = puede dejar recordatorios a otras personas (el admin siempre puede). */
  recordatorios_otros: number;
  /** 0 = el admin le quitó "Ver minutas" (1.10.0): solo ve las que creó. Por defecto 1. */
  ve_minutas: number;
  /** 1 = puede generar la proyección (PowerPoint del culto). El admin siempre. (1.12.0) */
  proyeccion: number;
  /** (1.34.0) Ajustes que puso el conector: JSON {tema, n}. */
  ajustes_remotos?: string | null;
}

const COLORES = [
  '#E57373', '#F06292', '#BA68C8', '#9575CD', '#7986CB',
  '#64B5F6', '#4DB6AC', '#81C784', '#FFD54F', '#FF8A65',
];
const MAX_PENDIENTES = 30;        // solicitudes pendientes en total
const MAX_SOLICITUDES_IP_DIA = 30; // registros nuevos por IP en 24 h (1.11.0: todos se registran, a veces desde el mismo wifi)
const MAX_INTENTOS_ADMIN_HORA = 5;

class ErrorApi extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const ahora = () => new Date().toISOString();
const haceHoras = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

async function sha256(texto: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function llaveDe(request: Request): string | null {
  const auth = request.headers.get('authorization') || '';
  const llave = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return /^[A-Za-z0-9_-]{40,100}$/.test(llave) ? llave : null;
}

async function dispositivoActual(request: Request, env: Env): Promise<Dispositivo | null> {
  const llave = llaveDe(request);
  if (!llave) return null;
  return env.DB.prepare('SELECT id, nombre, color, rol, estado, crea_minutas, recordatorios_otros, ve_minutas, proyeccion, ajustes_remotos FROM dispositivos WHERE llave_hash = ?')
    .bind(await sha256(llave)).first<Dispositivo>();
}

function exigirEditor(d: Dispositivo | null): Dispositivo {
  if (!d || d.estado !== 'aprobado' || (d.rol !== 'admin' && !d.crea_minutas)) throw new ErrorApi(403, 'No tienes permiso para crear o editar minutas.');
  return d;
}

/** Cualquier persona aprobada con nombre (creador, músico o admin): recordatorios en el servidor. */
function exigirConNombre(d: Dispositivo | null): Dispositivo {
  if (!d || d.estado !== 'aprobado') throw new ErrorApi(403, 'Necesitas tener tu nombre aprobado en la app.');
  return d;
}

/** Dejar recordatorios a otras personas: el admin y quienes él autorice. */
const puedeDejarAOtros = (d: Dispositivo) => d.rol === 'admin' || !!d.recordatorios_otros;

/** Lo que el celular necesita saber de sí mismo. */
const leerAjustesRemotos = (texto?: string | null) => {
  try { const a = texto ? JSON.parse(texto) : null; return a && typeof a === 'object' ? a : undefined; } catch { return undefined; }
};
const datosAcceso = (d: { nombre: string; color: string; rol: string; estado: string; crea_minutas?: number; recordatorios_otros?: number; ve_minutas?: number; proyeccion?: number; ajustes_remotos?: string | null }) => ({
  nombre: d.nombre, color: d.color, rol: d.rol, estado: d.estado,
  ajustes: leerAjustesRemotos(d.ajustes_remotos),
  proyeccion: d.rol === 'admin' || !!d.proyeccion,
  ve_minutas: d.rol === 'admin' || d.ve_minutas !== 0,
  crea_minutas: d.rol === 'admin' || d.crea_minutas !== 0,
  recordatorios_otros: d.rol === 'admin' || !!d.recordatorios_otros,
});

function exigirAdmin(d: Dispositivo | null): Dispositivo {
  if (!d || d.estado !== 'aprobado' || d.rol !== 'admin') throw new ErrorApi(403, 'Solo el administrador puede hacer esto.');
  return d;
}

async function leerJson(request: Request, maximo = 100_000): Promise<any> {
  const texto = await request.text();
  if (texto.length > maximo) throw new ErrorApi(413, 'Datos demasiado grandes.');
  let datos: any;
  try { datos = texto ? JSON.parse(texto) : {}; } catch { throw new ErrorApi(400, 'Datos inválidos.'); }
  if (datos === null || typeof datos !== 'object' || Array.isArray(datos)) throw new ErrorApi(400, 'Datos inválidos.');
  return datos;
}

/** Para fotos (la app las achica antes de enviarlas; aquí se acepta hasta ~6 MB). */
const leerJsonGrande = (request: Request) => leerJson(request, 6_000_000);

function validarNombre(nombre: unknown): string {
  const n = typeof nombre === 'string' ? nombre.trim().replace(/\s+/g, ' ') : '';
  if (n.length < 1 || n.length > 40) throw new ErrorApi(400, 'El nombre debe tener entre 1 y 40 letras.');
  return n;
}

function validarColor(color: unknown): string {
  if (typeof color !== 'string' || !COLORES.includes(color)) throw new ErrorApi(400, 'Color no válido.');
  return color;
}

function validarFecha(fecha: unknown): string {
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new ErrorApi(400, 'Fecha no válida.');
  return fecha;
}

function validarTitulo(titulo: unknown): string {
  const t = typeof titulo === 'string' ? titulo.trim() : '';
  return (t || 'Minuta').slice(0, 80);
}

function validarCantos(cantos: unknown): string {
  if (!Array.isArray(cantos) || cantos.length > 60) throw new ErrorApi(400, 'Lista de cantos no válida.');
  return JSON.stringify(cantos);
}

// ---------- Minutas ----------

const SELECT_MINUTAS = `
  SELECT m.id, m.titulo, m.fecha, m.cantos, m.texto_original, m.fijada, m.creada, m.actualizada,
         m.publicada, m.creada_por, m.duplicada_de, m.espacio,
         c.nombre AS creador_nombre, c.color AS creador_color,
         e.nombre AS editor_nombre, e.color AS editor_color
  FROM minutas m
  LEFT JOIN dispositivos c ON c.id = m.creada_por
  LEFT JOIN dispositivos e ON e.id = m.editada_por`;

// Quién creó/editó cada minuta solo lo ve el administrador: para los demás esos datos no se envían.
// "mia" indica si la creó quien pregunta (para mostrarle si está publicada o es solo suya).
function filaAMinuta(f: any, conAutores: boolean, quienId: string | null) {
  return {
    id: f.id,
    titulo: f.titulo,
    fecha: f.fecha,
    cantos: JSON.parse(f.cantos),
    texto_original: f.texto_original,
    fijada: !!f.fijada,
    publicada: !!f.publicada,
    mia: !!quienId && f.creada_por === quienId,
    creada: f.creada,
    actualizada: f.actualizada,
    creador: conAutores && f.creador_nombre ? { nombre: f.creador_nombre, color: f.creador_color } : null,
    editor: conAutores && f.editor_nombre ? { nombre: f.editor_nombre, color: f.editor_color } : null,
    duplicada: conAutores && !!f.duplicada_de, // el admin ve "Duplicada por" en vez de "Creada por"
    espacio: f.espacio ?? 'batuco',
  };
}

const esAdmin = (d: Dispositivo | null) => !!d && d.estado === 'aprobado' && d.rol === 'admin';

// Visibilidad: las publicadas las ve todo el mundo; las privadas, solo quien las creó.
const VISIBLE = '(m.publicada = 1 OR m.creada_por = ?)';

async function obtenerMinuta(env: Env, id: string, conAutores: boolean, quienId: string | null, verificarVisible = true) {
  const f = verificarVisible
    ? await env.DB.prepare(`${SELECT_MINUTAS} WHERE m.id = ? AND m.borrada = 0 AND ${VISIBLE}`).bind(id, quienId ?? '').first()
    : await env.DB.prepare(`${SELECT_MINUTAS} WHERE m.id = ? AND m.borrada = 0`).bind(id).first();
  if (!f) throw new ErrorApi(404, 'Minuta no encontrada.');
  return filaAMinuta(f, conAutores, quienId);
}

const registrar = (env: Env, minutaId: string, dispositivoId: string, accion: string, titulo: string) =>
  env.DB.prepare('INSERT INTO historial (minuta_id, dispositivo_id, accion, titulo, fecha) VALUES (?, ?, ?, ?, ?)')
    .bind(minutaId, dispositivoId, accion, titulo, ahora());

// ---------- Ajustes globales (1.30.0, Josué 14-11-2026): los pone SOLO el admin y valen para todos. ----------
// Hoy: el modo Compañerismo («yo lo pongo y a todos les sale lo que yo pongo»). Leerlo es libre (lo usa cualquier equipo).
async function leerAjustes(env: Env) {
  const f = await env.DB.prepare("SELECT valor FROM ajustes WHERE clave = 'compa'").first<{ valor: string }>();
  return { compa: f?.valor === '1' };
}
async function rutasAjustes(request: Request, env: Env): Promise<Response> {
  if (request.method === 'GET') return json(await leerAjustes(env));
  if (request.method !== 'PUT') throw new ErrorApi(405, 'Método no permitido.');
  const yo = await dispositivoActual(request, env);
  if (!esAdmin(yo)) throw new ErrorApi(403, 'Solo el administrador cambia este ajuste.');
  const body = await leerJson(request);
  if (typeof body.compa !== 'boolean') throw new ErrorApi(400, 'Falta el valor.');
  await env.DB.prepare('INSERT INTO ajustes (clave, valor, cambiado) VALUES (?, ?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, cambiado = excluded.cambiado')
    .bind('compa', body.compa ? '1' : '0', ahora()).run();
  return json(await leerAjustes(env));
}

// ---------- Espacios (1.16.0, Josué): Batuco, Talca… Cada minuta es de uno. El admin agrega más. ----------
interface Espacio { id: string; nombre: string }
async function listaEspacios(env: Env): Promise<Espacio[]> {
  const { results } = await env.DB.prepare('SELECT id, nombre FROM espacios ORDER BY orden, creado').all<Espacio>();
  return results;
}
async function validarEspacio(env: Env, v: unknown): Promise<Espacio> {
  const lista = await listaEspacios(env);
  return lista.find(e => e.id === v) ?? lista[0] ?? { id: 'batuco', nombre: 'Batuco' };
}
async function rutasEspacios(request: Request, env: Env, partes: string[]): Promise<Response> {
  if (request.method === 'GET') return json(await listaEspacios(env));
  const yo = await dispositivoActual(request, env);
  if (!esAdmin(yo)) throw new ErrorApi(403, 'Solo el administrador cambia los espacios.');
  const lista = await listaEspacios(env);
  const leerNombre = async () => {
    const body = await leerJson(request);
    const nombre = typeof body.nombre === 'string' ? body.nombre.trim().replace(/\s+/g, ' ').slice(0, 30) : '';
    if (!nombre) throw new ErrorApi(400, 'Escribe el nombre del espacio.');
    return nombre;
  };
  const id = partes[1];
  // (1.17.7) Cambiar el nombre.
  if (id && request.method === 'PATCH') {
    if (!lista.some(e => e.id === id)) throw new ErrorApi(404, 'Ese espacio ya no existe.');
    const nombre = await leerNombre();
    if (lista.some(e => e.id !== id && e.nombre.toLowerCase() === nombre.toLowerCase())) throw new ErrorApi(409, 'Ya hay un espacio con ese nombre.');
    await env.DB.prepare('UPDATE espacios SET nombre = ? WHERE id = ?').bind(nombre, id).run();
    return json(await listaEspacios(env));
  }
  // (1.17.7) Eliminar: sus minutas pasan al primero de los que quedan (no se pierde ninguna). No se puede dejar sin espacios.
  if (id && request.method === 'DELETE') {
    const otros = lista.filter(e => e.id !== id);
    if (otros.length === lista.length) throw new ErrorApi(404, 'Ese espacio ya no existe.');
    if (!otros.length) throw new ErrorApi(400, 'Tiene que quedar al menos un espacio.');
    await env.DB.batch([
      env.DB.prepare('UPDATE minutas SET espacio = ? WHERE espacio = ?').bind(otros[0].id, id),
      env.DB.prepare('DELETE FROM espacios WHERE id = ?').bind(id),
    ]);
    return json(await listaEspacios(env));
  }
  if (!id && request.method === 'POST') {
    const nombre = await leerNombre();
    if (lista.some(e => e.nombre.toLowerCase() === nombre.toLowerCase())) throw new ErrorApi(409, 'Ese espacio ya existe.');
    const id = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO espacios (id, nombre, orden, creado) VALUES (?, ?, ?, ?)').bind(id, nombre, lista.length + 1, ahora()).run();
    return json(await listaEspacios(env), 201);
  }
  throw new ErrorApi(405, 'Operación no permitida.');
}

async function rutasMinutas(request: Request, env: Env, partes: string[]): Promise<Response> {
  const metodo = request.method;
  const id = partes[1];
  const quien = await dispositivoActual(request, env);
  const conAutores = true; // (1.5.5, Josué) "Creada por" lo ven todos, no solo el administrador.
  const quienId = quien?.estado === 'aprobado' ? quien.id : null;

  // (1.10.0, Josué) Sin "Ver minutas", la persona registrada solo ve las que ella misma creó.
  // (1.11.0, Josué) Sin registrarse no se ven minutas: hay que poner nombre y color y el admin da el permiso.
  const sinVer = !quien || quien.estado !== 'aprobado' || (quien.rol !== 'admin' && quien.ve_minutas === 0);
  const visible = sinVer ? 'm.creada_por = ?' : VISIBLE;
  if (metodo === 'GET' && !id) {
    const { results } = await env.DB.prepare(
      `${SELECT_MINUTAS} WHERE m.borrada = 0 AND ${visible} ORDER BY m.fecha, m.creada`,
    ).bind(quienId ?? '').all();
    return json(results.map(f => filaAMinuta(f, conAutores, quienId)));
  }
  if (metodo === 'GET' && id) {
    const f = await env.DB.prepare(`${SELECT_MINUTAS} WHERE m.id = ? AND m.borrada = 0 AND ${visible}`).bind(id, quienId ?? '').first();
    if (!f) throw new ErrorApi(404, 'Minuta no encontrada.');
    return json(filaAMinuta(f, conAutores, quienId));
  }

  const yo = exigirEditor(quien);

  if (metodo === 'POST' && !id) {
    const body = await leerJson(request);
    const nueva = crypto.randomUUID();
    const titulo = validarTitulo(body.titulo);
    const publicada = body.publicada === true ? 1 : 0; // por defecto, privada (solo quien la crea)
    const espacio = await validarEspacio(env, body.espacio);
    const t = ahora();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO minutas (id, titulo, fecha, cantos, texto_original, publicada, creada_por, editada_por, creada, actualizada, espacio)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(nueva, titulo, validarFecha(body.fecha), validarCantos(body.cantos),
              typeof body.texto_original === 'string' ? body.texto_original.slice(0, 5000) : null,
              publicada, yo.id, yo.id, t, t, espacio.id),
      registrar(env, nueva, yo.id, 'creada', titulo),
      ...(publicada ? [registrar(env, nueva, yo.id, 'publicada', titulo)] : []),
    ]);
    avisar(env, { tipo: 'creada', autorId: yo.id, autor: yo.nombre, minutaId: nueva, titulo: tituloAviso(titulo, body.fecha), publica: !!publicada, espacio });
    return json(await obtenerMinuta(env, nueva, conAutores, yo.id), 201);
  }

  // Duplicar: copia privada de quien duplica (cualquier minuta que pueda ver). Es suya: puede editarla y
  // dejarla privada, sin tocar la original.
  if (metodo === 'POST' && id && partes[2] === 'duplicar') {
    const original = await obtenerMinuta(env, id, false, yo.id);
    const nueva = crypto.randomUUID();
    const t = ahora();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO minutas (id, titulo, fecha, cantos, texto_original, publicada, creada_por, editada_por, creada, actualizada, duplicada_de, espacio)
                      VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`)
        .bind(nueva, original.titulo, original.fecha, JSON.stringify(original.cantos), original.texto_original,
              yo.id, yo.id, t, t, id, original.espacio),
      registrar(env, nueva, yo.id, 'duplicada', original.titulo),
      // Los recordatorios "solo en esta minuta" pasan a la copia SOLO si quien duplica podía verlos (los escribió o
      // eran para él). Los personales de otra persona no se copian: nadie ve recordatorios ajenos (Josué, 1.7.0).
      env.DB.prepare(`INSERT INTO recordatorios (id, himno, autor_id, para_id, texto, minuta_id, estado, pos_x, pos_y, tam, creado, actualizado)
                      SELECT lower(hex(randomblob(16))), himno, autor_id, para_id, texto, ?, estado, pos_x, pos_y, tam, creado, ?
                      FROM recordatorios WHERE minuta_id = ? AND (autor_id = ? OR para_id = ?)`).bind(nueva, t, id, yo.id, yo.id),
    ]);
    avisar(env, { tipo: 'duplicada', autorId: yo.id, autor: yo.nombre, minutaId: nueva, titulo: tituloAviso(original.titulo, original.fecha),
                  espacio: await validarEspacio(env, original.espacio) });
    return json(await obtenerMinuta(env, nueva, conAutores, yo.id), 201);
  }

  if (metodo === 'PATCH' && id) {
    const actual = await obtenerMinuta(env, id, conAutores, yo.id);
    // Editar (y fijar, publicar o dejar privada) SOLO quien la creó: tampoco el administrador (Josué, 1.5.4).
    // En una minuta ajena se puede solo ver y duplicar; la copia es de quien duplica.
    if (!actual.mia) throw new ErrorApi(403, 'Esta minuta es de otra persona: solo puedes duplicarla y editar tu copia.');
    const body = await leerJson(request);
    const cambios: string[] = [];
    const valores: unknown[] = [];
    if (body.titulo !== undefined) { cambios.push('titulo = ?'); valores.push(validarTitulo(body.titulo)); }
    if (body.fecha !== undefined) { cambios.push('fecha = ?'); valores.push(validarFecha(body.fecha)); }
    if (body.cantos !== undefined) { cambios.push('cantos = ?'); valores.push(validarCantos(body.cantos)); }
    if (body.fijada !== undefined) { cambios.push('fijada = ?'); valores.push(body.fijada ? 1 : 0); }
    // (1.20.0, Josué) Mover a otro espacio (Batuco, Talca…): solo quien la creó, como editar. No avisa a nadie.
    if (body.espacio !== undefined) {
      const e = (await listaEspacios(env)).find(x => x.id === body.espacio);
      if (!e) throw new ErrorApi(404, 'Ese espacio ya no existe.');
      cambios.push('espacio = ?'); valores.push(e.id);
    }
    let cambioVisibilidad: 'publicada' | 'privada' | null = null;
    if (body.publicada !== undefined && !!body.publicada !== actual.publicada) {
      // Publicar o volver a privada: SOLO quien la creó (tampoco el administrador: dejar privada una ajena la
      // escondía para todos menos su autor). Si alguien quiere una para sí, la duplica.
      if (!actual.mia) throw new ErrorApi(403, 'Solo quien creó la minuta puede cambiar si es pública o privada. Si quieres una para ti, duplícala.');
      cambios.push('publicada = ?');
      valores.push(body.publicada ? 1 : 0);
      cambioVisibilidad = body.publicada ? 'publicada' : 'privada';
    }
    if (cambios.length === 0) return json(actual);
    cambios.push('editada_por = ?', 'actualizada = ?');
    valores.push(yo.id, ahora(), id);
    const titulo = validarTitulo(body.titulo ?? actual.titulo);
    const soloVisibilidad = cambioVisibilidad && cambios.length === 3;
    await env.DB.batch([
      env.DB.prepare(`UPDATE minutas SET ${cambios.join(', ')} WHERE id = ?`).bind(...valores),
      ...(soloVisibilidad ? [] : [registrar(env, id, yo.id, 'editada', titulo)]),
      ...(cambioVisibilidad ? [registrar(env, id, yo.id, cambioVisibilidad, titulo)] : []),
    ]);
    // Fijar o desfijar no avisa nada (no cambia la minuta).
    const soloFijar = cambios.length === 3 && (body.fijada !== undefined || body.espacio !== undefined);
    if (!soloFijar) {
      avisar(env, { tipo: cambioVisibilidad ?? 'editada', autorId: yo.id, autor: yo.nombre, minutaId: id,
                    titulo: tituloAviso(titulo, body.fecha ?? actual.fecha), espacio: await validarEspacio(env, actual.espacio),
                    publica: cambioVisibilidad === 'publicada' });
    }
    // Sin verificar visibilidad: si el administrador dejó privada la minuta de otro, igual recibe la respuesta.
    return json(await obtenerMinuta(env, id, conAutores, yo.id, false));
  }

  if (metodo === 'DELETE' && id) {
    // Borrar SOLO quien la creó (tampoco el administrador).
    // Se marca como borrada (no se pierde): el administrador puede restaurarla.
    const actual = await obtenerMinuta(env, id, conAutores, yo.id);
    if (!actual.mia) throw new ErrorApi(403, 'Esta minuta es de otra persona: solo puedes duplicarla y editar tu copia.');
    await env.DB.batch([
      env.DB.prepare('UPDATE minutas SET borrada = 1, editada_por = ?, actualizada = ? WHERE id = ?').bind(yo.id, ahora(), id),
      registrar(env, id, yo.id, 'borrada', actual.titulo),
    ]);
    avisar(env, { tipo: 'borrada', autorId: yo.id, autor: yo.nombre, minutaId: id, titulo: tituloAviso(actual.titulo, actual.fecha),
                  espacio: await validarEspacio(env, actual.espacio) });
    return json({ ok: true });
  }

  throw new ErrorApi(405, 'Operación no permitida.');
}

// ---------- Uso y llaves sueltas (1.34.3, Josué 04-12-2026: recuperar perfiles sin que la persona haga nada) ----------

function modeloDe(request: Request): string | null {
  const m = (request.headers.get('sec-ch-ua-model') || '').replace(/"/g, '').trim();
  return m ? m.slice(0, 60) : null;
}

/** Perfil conocido: anota último uso (máx. 1 escritura cada 10 min). Llave desconocida: la anota como suelta. */
async function anotarUso(request: Request, env: Env, d: Dispositivo | null, ip: string) {
  const llave = llaveDe(request);
  if (!llave) return;
  const t = ahora();
  const ua = (request.headers.get('user-agent') || '').slice(0, 250);
  const modelo = modeloDe(request);
  if (d) {
    await env.DB.prepare(`UPDATE dispositivos SET ultimo_uso = ?, ultima_ip = ?, ua = ?, modelo = COALESCE(?, modelo)
                          WHERE id = ? AND (ultimo_uso IS NULL OR ultimo_uso < ?)`)
      .bind(t, ip, ua, modelo, d.id, new Date(Date.now() - 10 * 60_000).toISOString()).run();
    return;
  }
  await env.DB.prepare(`INSERT INTO llaves_sueltas (llave_hash, primera, ultima, veces, ip, ua, modelo) VALUES (?, ?, ?, 1, ?, ?, ?)
                        ON CONFLICT (llave_hash) DO UPDATE SET ultima = excluded.ultima, veces = veces + 1, ip = excluded.ip,
                          ua = excluded.ua, modelo = COALESCE(excluded.modelo, modelo)`)
    .bind(await sha256(llave), t, t, ip, ua, modelo).run();
}

/** Tablas que apuntan a un perfil: al unir dos perfiles, todo lo del duplicado pasa al original. */
const REFERENCIAS: [string, string][] = [
  ['minutas', 'creada_por'], ['minutas', 'editada_por'], ['historial', 'dispositivo_id'], ['ia_uso', 'dispositivo_id'],
  ['recordatorios', 'autor_id'], ['recordatorios', 'para_id'], ['suscripciones', 'dispositivo_id'],
  ['notificaciones', 'dispositivo_id'], ['canciones_extra', 'creada_por'],
];

/** Devuelve al perfil `id` la llave de un equipo: una llave suelta o la de un perfil duplicado (que se une al original). */
async function vincularLlave(env: Env, id: string, llaveHash: string, duplicadoId: string | null) {
  const destino = await env.DB.prepare('SELECT id, llave_hash FROM dispositivos WHERE id = ?').bind(id).first<{ id: string; llave_hash: string }>();
  if (!destino) throw new ErrorApi(404, 'Ese perfil no existe.');
  let hash = llaveHash;
  const pasos: D1PreparedStatement[] = [];
  if (duplicadoId) {
    if (duplicadoId === id) throw new ErrorApi(400, 'Es el mismo perfil.');
    const dup = await env.DB.prepare('SELECT id, llave_hash, crea_minutas, ve_minutas, recordatorios_otros, proyeccion FROM dispositivos WHERE id = ?')
      .bind(duplicadoId).first<any>();
    if (!dup) throw new ErrorApi(404, 'El duplicado no existe.');
    hash = dup.llave_hash;
    for (const [tabla, col] of REFERENCIAS) {
      pasos.push(env.DB.prepare(`UPDATE ${tabla} SET ${col} = ? WHERE ${col} = ?`).bind(id, duplicadoId));
    }
    // Permisos: lo mejor de los dos (nada que la persona ya tenía se pierde).
    pasos.push(env.DB.prepare(`UPDATE dispositivos SET crea_minutas = MAX(crea_minutas, ?), ve_minutas = MAX(ve_minutas, ?),
      recordatorios_otros = MAX(COALESCE(recordatorios_otros, 0), ?), proyeccion = MAX(COALESCE(proyeccion, 0), ?) WHERE id = ?`)
      .bind(dup.crea_minutas || 0, dup.ve_minutas || 0, dup.recordatorios_otros || 0, dup.proyeccion || 0, id));
    pasos.push(env.DB.prepare('DELETE FROM dispositivos WHERE id = ?').bind(duplicadoId));
  } else {
    const suelta = await env.DB.prepare('SELECT llave_hash FROM llaves_sueltas WHERE llave_hash = ?').bind(hash).first();
    if (!suelta) throw new ErrorApi(404, 'Esa llave suelta no existe.');
    const ocupada = await env.DB.prepare('SELECT id FROM dispositivos WHERE llave_hash = ?').bind(hash).first();
    if (ocupada) throw new ErrorApi(409, 'Esa llave ya es de un perfil: usa duplicado.');
  }
  pasos.push(env.DB.prepare("UPDATE dispositivos SET llave_hash = ?, estado = 'aprobado', oculta = 0, actualizado = ? WHERE id = ?")
    .bind(hash, ahora(), id));
  pasos.push(env.DB.prepare('DELETE FROM llaves_sueltas WHERE llave_hash = ?').bind(hash));
  await env.DB.batch(pasos);
  return { ok: true, id, llave_anterior_reemplazada: destino.llave_hash !== hash };
}

// ---------- Acceso (pedir permiso de creador, ver mi estado) ----------

async function rutasAcceso(request: Request, env: Env, partes: string[], ip: string): Promise<Response> {
  const accion = partes[1];

  if (accion === 'yo' && request.method === 'GET') {
    const d = await dispositivoActual(request, env);
    // (1.34.3) Registro de uso: perfil visto (cuándo/desde dónde) o llave suelta (equipo que perdió su llave y quedó
    // sin nombre): con eso el conector lo vuelve a unir a su perfil sin que la persona escriba nada. No frena la respuesta.
    try { await anotarUso(request, env, d, ip); } catch { /* nunca romper /acceso/yo por el registro */ }
    const r = json(d ? datosAcceso(d) : { estado: 'ninguno' });
    r.headers.set('Accept-CH', 'Sec-CH-UA-Model');
    return r;
  }

  if (accion === 'yo' && request.method === 'PATCH') {
    const d = await dispositivoActual(request, env);
    if (!d) throw new ErrorApi(404, 'Este dispositivo no ha pedido acceso.');
    const body = await leerJson(request);
    // (1.34.0) El equipo avisa que ya aplicó los ajustes del conector (marca n): solo eso, sin tocar nombre ni color.
    if (body.ajustes_vistos !== undefined && body.nombre === undefined && body.color === undefined) {
      const n = Number(body.ajustes_vistos);
      if (!Number.isSafeInteger(n) || n < 0) throw new ErrorApi(400, 'Marca no válida.');
      await env.DB.prepare('UPDATE dispositivos SET ajustes_vistos = ? WHERE id = ?').bind(n, d.id).run();
      return json(datosAcceso(d));
    }
    const nombre = body.nombre !== undefined ? validarNombre(body.nombre) : d.nombre;
    const color = body.color !== undefined ? validarColor(body.color) : d.color;
    await env.DB.prepare('UPDATE dispositivos SET nombre = ?, color = ?, actualizado = ? WHERE id = ?')
      .bind(nombre, color, ahora(), d.id).run();
    return json(datosAcceso({ ...d, nombre, color }));
  }

  if (accion === 'solicitar' && request.method === 'POST') {
    const body = await leerJson(request);
    const nombre = validarNombre(body.nombre);
    const color = validarColor(body.color);
    // (1.7.1, Josué) Registrarse: la persona pone su nombre y color y QUEDA REGISTRADA al instante (sin solicitud):
    // ya se le pueden dejar recordatorios. Crear minutas y dejar recordatorios a otros los activa el admin.
    const creaMinutas = 0;
    const llave = llaveDe(request);
    if (!llave) throw new ErrorApi(400, 'Falta la llave del dispositivo.');
    const hash = await sha256(llave);
    const existente = await env.DB.prepare('SELECT id, rol, estado, crea_minutas, recordatorios_otros, ve_minutas, proyeccion FROM dispositivos WHERE llave_hash = ?')
      .bind(hash).first<Dispositivo>();
    if (existente) {
      if (existente.estado === 'deshabilitado') throw new ErrorApi(403, 'Este dispositivo fue deshabilitado por el administrador.');
      const estado = 'aprobado';
      await env.DB.prepare('UPDATE dispositivos SET nombre = ?, color = ?, estado = ?, oculta = 0, actualizado = ? WHERE id = ?')
        .bind(nombre, color, estado, ahora(), existente.id).run();
      return json(datosAcceso({ ...existente, nombre, color, estado }));
    }
    const pendientes = await env.DB.prepare("SELECT COUNT(*) AS n FROM dispositivos WHERE estado = 'pendiente'").first<{ n: number }>();
    if ((pendientes?.n ?? 0) >= MAX_PENDIENTES) throw new ErrorApi(429, 'Hay demasiadas solicitudes pendientes. Intenta más tarde.');
    const deIp = await env.DB.prepare('SELECT COUNT(*) AS n FROM dispositivos WHERE ip = ? AND creado > ?')
      .bind(ip, haceHoras(24)).first<{ n: number }>();
    if ((deIp?.n ?? 0) >= MAX_SOLICITUDES_IP_DIA) throw new ErrorApi(429, 'Demasiadas solicitudes desde esta conexión. Intenta mañana.');
    const t = ahora();
    // (1.11.0, Josué) Al registrarse NO ve minutas: el admin se lo activa ("Ver minutas" en Administración).
    const nuevoId = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO dispositivos (id, llave_hash, nombre, color, rol, estado, crea_minutas, ve_minutas, ip, creado, actualizado)
                          VALUES (?, ?, ?, ?, 'creador', 'aprobado', ?, 0, ?, ?, ?)`)
      .bind(nuevoId, hash, nombre, color, creaMinutas, ip, t, t).run();
    await env.DB.prepare('DELETE FROM llaves_sueltas WHERE llave_hash = ?').bind(hash).run();
    avisar(env, { tipo: 'registro', autorId: nuevoId, autor: nombre });
    return json(datosAcceso({ nombre, color, rol: 'creador', estado: 'aprobado', crea_minutas: creaMinutas, ve_minutas: 0 }), 201);
  }

  throw new ErrorApi(404, 'Ruta no encontrada.');
}

// ---------- Administración ----------

async function rutasAdmin(request: Request, env: Env, partes: string[], ip: string): Promise<Response> {
  const seccion = partes[1];

  if (seccion === 'activar' && request.method === 'POST') {
    if (!env.ADMIN_KEY) throw new ErrorApi(503, 'La clave de administrador no está configurada en el servidor.');
    const fallidos = await env.DB.prepare('SELECT COUNT(*) AS n FROM intentos WHERE ip = ? AND fecha > ?')
      .bind(ip, haceHoras(1)).first<{ n: number }>();
    if ((fallidos?.n ?? 0) >= MAX_INTENTOS_ADMIN_HORA) throw new ErrorApi(429, 'Demasiados intentos. Espera una hora.');
    const body = await leerJson(request);
    const llave = llaveDe(request);
    if (!llave) throw new ErrorApi(400, 'Falta la llave del dispositivo.');
    const correcta = typeof body.clave === 'string' && (await sha256(body.clave)) === (await sha256(env.ADMIN_KEY));
    if (!correcta) {
      await env.DB.prepare('INSERT INTO intentos (ip, fecha) VALUES (?, ?)').bind(ip, ahora()).run();
      throw new ErrorApi(401, 'Clave incorrecta.');
    }
    const nombre = validarNombre(body.nombre);
    const color = validarColor(body.color);
    const hash = await sha256(llave);
    const t = ahora();
    await env.DB.prepare(`INSERT INTO dispositivos (id, llave_hash, nombre, color, rol, estado, ip, creado, actualizado)
                          VALUES (?, ?, ?, ?, 'admin', 'aprobado', ?, ?, ?)
                          ON CONFLICT (llave_hash) DO UPDATE SET nombre = excluded.nombre, color = excluded.color,
                            rol = 'admin', estado = 'aprobado', actualizado = excluded.actualizado`)
      .bind(crypto.randomUUID(), hash, nombre, color, ip, t, t).run();
    return json(datosAcceso({ nombre, color, rol: 'admin', estado: 'aprobado' }));
  }

  const yo = exigirAdmin(await dispositivoActual(request, env));

  if (seccion === 'dispositivos' && request.method === 'GET') {
    const { results } = await env.DB.prepare(`
      SELECT d.id, d.nombre, d.color, d.rol, d.estado, d.creado, d.actualizado, d.crea_minutas, d.recordatorios_otros, d.ve_minutas, d.proyeccion,
             (SELECT COUNT(*) FROM minutas m WHERE m.creada_por = d.id AND m.borrada = 0) AS minutas
      FROM dispositivos d WHERE d.oculta = 0 ORDER BY d.estado = 'pendiente' DESC, d.actualizado DESC`).all();
    return json(results.map((d: any) => ({ ...d, yo: d.id === yo.id })));
  }

  if (seccion === 'dispositivos' && request.method === 'PATCH' && partes[2]) {
    const body = await leerJson(request);
    if (partes[2] === yo.id) throw new ErrorApi(400, 'No puedes cambiar tu propio acceso.');
    // Estado (aprobar, rechazar, deshabilitar) y, desde 1.7.1, los permisos: crear minutas y dejar recordatorios a otros.
    const cambios: string[] = [];
    const valores: unknown[] = [];
    if (body.estado !== undefined) {
      if (!['aprobado', 'rechazado', 'deshabilitado'].includes(body.estado)) throw new ErrorApi(400, 'Estado no válido.');
      cambios.push('estado = ?'); valores.push(body.estado);
    }
    if (body.crea_minutas !== undefined) { cambios.push('crea_minutas = ?'); valores.push(body.crea_minutas ? 1 : 0); }
    if (body.recordatorios_otros !== undefined) { cambios.push('recordatorios_otros = ?'); valores.push(body.recordatorios_otros ? 1 : 0); }
    if (body.ve_minutas !== undefined) { cambios.push('ve_minutas = ?'); valores.push(body.ve_minutas ? 1 : 0); }
    // Orden de permisos (1.12.0, Josué): crear minutas implica verlas; sin verlas, tampoco crea.
    if (body.crea_minutas && body.ve_minutas === undefined) { cambios.push('ve_minutas = 1'); }
    if (body.ve_minutas === false && body.crea_minutas === undefined) { cambios.push('crea_minutas = 0'); }
    if (body.proyeccion !== undefined) { cambios.push('proyeccion = ?'); valores.push(body.proyeccion ? 1 : 0); }
    // (1.11.0, Josué) Quitar de la lista (p. ej. un registro repetido). No se borra nada: sus minutas siguen.
    if (body.oculta !== undefined) { cambios.push('oculta = ?'); valores.push(body.oculta ? 1 : 0); }
    if (cambios.length === 0) throw new ErrorApi(400, 'Nada que cambiar.');
    // Los permisos de otro administrador no se tocan; quitarlo de la lista sí (p. ej. un celular viejo de Josué).
    const soloOcultar = cambios.length === 1 && body.oculta !== undefined;
    type Permisos = { estado: string; ve_minutas: number; crea_minutas: number; recordatorios_otros: number; proyeccion: number };
    const leerPermisos = () => env.DB.prepare('SELECT estado, ve_minutas, crea_minutas, recordatorios_otros, proyeccion FROM dispositivos WHERE id = ?')
      .bind(partes[2]).first<Permisos>();
    const antes = await leerPermisos();
    const r = await env.DB.prepare(`UPDATE dispositivos SET ${cambios.join(', ')}, actualizado = ? WHERE id = ?${soloOcultar ? '' : " AND rol != 'admin'"}`)
      .bind(...valores, ahora(), partes[2]).run();
    if (!r.meta.changes) throw new ErrorApi(404, 'Dispositivo no encontrado.');
    // (1.20.2, Josué) A quien se le HABILITA algo se le avisa ("Se te habilitó como visor…"). Quitar permisos no avisa.
    const despues = await leerPermisos();
    if (antes && despues) {
      const nuevos: string[] = [];
      if (!antes.crea_minutas && despues.crea_minutas) nuevos.push('creador');
      else if (!antes.ve_minutas && despues.ve_minutas) nuevos.push('visor');
      if (!antes.recordatorios_otros && despues.recordatorios_otros) nuevos.push('recordatorios');
      if (!antes.proyeccion && despues.proyeccion) nuevos.push('proyeccion');
      if (antes.estado !== 'aprobado' && despues.estado === 'aprobado' && !nuevos.length) nuevos.push('aprobado');
      if (nuevos.length) {
        const trabajo = avisarHabilitado(env, partes[2], yo.nombre, nuevos).catch(e => console.error('avisos', e));
        if (env.esperar) env.esperar(trabajo);
      }
    }
    return json({ ok: true });
  }

  // Ajustes de la IA: permitir o no la lectura de fotos a los creadores.
  if (seccion === 'config' && request.method === 'GET') {
    return json({ ia_creadores: (await leerConfig(env, 'ia_creadores')) === '1' });
  }
  if (seccion === 'config' && request.method === 'PATCH') {
    const body = await leerJson(request);
    if (typeof body.ia_creadores === 'boolean') await guardarConfig(env, 'ia_creadores', body.ia_creadores ? '1' : '0');
    return json({ ia_creadores: (await leerConfig(env, 'ia_creadores')) === '1' });
  }

  if (seccion === 'historial' && request.method === 'GET') {
    const { results } = await env.DB.prepare(`
      SELECT h.id, h.minuta_id, h.accion, h.titulo, h.fecha, d.nombre, d.color,
             (SELECT borrada FROM minutas m WHERE m.id = h.minuta_id) AS borrada
      FROM historial h LEFT JOIN dispositivos d ON d.id = h.dispositivo_id
      ORDER BY h.fecha DESC LIMIT 200`).all();
    return json(results);
  }

  if (seccion === 'restaurar' && request.method === 'POST' && partes[2]) {
    const f = await env.DB.prepare('SELECT titulo, fecha FROM minutas WHERE id = ? AND borrada = 1').bind(partes[2]).first<{ titulo: string; fecha: string }>();
    if (!f) throw new ErrorApi(404, 'No hay una minuta borrada con ese código.');
    // (1.11.2, Josué) Al restaurar se elige: "publica" (la ven todos, sigue siendo de quien la creó) o "mia" (solo para
    // el administrador: pasa a ser suya y privada, aunque la haya creado otra persona).
    const body = await leerJson(request).catch(() => ({}));
    const cambio = body?.modo === 'mia' ? ', publicada = 0, creada_por = ?' : body?.modo === 'publica' ? ', publicada = 1' : '';
    const extra = body?.modo === 'mia' ? [yo.id] : [];
    await env.DB.batch([
      env.DB.prepare(`UPDATE minutas SET borrada = 0${cambio}, editada_por = ?, actualizada = ? WHERE id = ?`).bind(...extra, yo.id, ahora(), partes[2]),
      registrar(env, partes[2], yo.id, 'restaurada', f.titulo),
    ]);
    avisar(env, { tipo: 'restaurada', autorId: yo.id, autor: yo.nombre, minutaId: partes[2], titulo: tituloAviso(f.titulo, f.fecha) });
    return json({ ok: true });
  }

  throw new ErrorApi(404, 'Ruta no encontrada.');
}

// ---------- IA: leer fotos de minutas ----------
// La IA SOLO transcribe el texto de la foto; el emparejamiento con el himnario lo hace la app (src/lib/leerMinuta.ts).
// Primero Gemini (cupo gratis, clave en el secreto GEMINI_API_KEY); si falla o se agotó, el PC de respaldo (Ollama).

const MODELOS_GEMINI = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'];
const LIMITE_FOTOS_CREADOR_DIA = 10;
const PC_EN_LINEA_MS = 2.5 * 60_000; // el PC avisa cada minuto; si no avisa en 2,5 min se considera apagado
const PAUSA_GEMINI_MS = 10 * 60_000;  // tras "demasiadas solicitudes", no reintentar Gemini por 10 min
const PAUSA_SATURADO_MS = 2 * 60_000; // tras "saturado" (500/503) aun con reintentos: gris por 2 min

const INSTRUCCION_OCR = `Esta imagen es una minuta: la lista de cantos para un culto, escrita a mano o enviada por WhatsApp.
Transcribe SOLO su contenido, una línea por renglón y en el mismo orden.
Copia los números de himno tal como aparecen. Si dos cantos están en el mismo renglón, déjalos en el mismo renglón.
Incluye las palabras Palabra, Predicación u Oración si aparecen, y la fecha o el día (miércoles, domingo) si aparecen.
Si hay una raya o línea horizontal dibujada entre cantos (un separador), escribe en su lugar un renglón con solo: ---
No agregues explicaciones, títulos ni comentarios: solo el texto.`;

const INSTRUCCION_LETRA = `Esta imagen tiene la letra de una canción (puede traer acordes encima del texto).
Si la imagen trae el título de la canción (normalmente arriba), escríbelo en el PRIMER renglón así: TÍTULO: <título tal como está>. Si no trae título, no pongas ese renglón.
Después transcribe SOLO la letra que se canta, en el mismo orden, para proyectarla como subtítulos: una frase por renglón.
Cada renglón de la letra es una frase; si un renglón es muy largo (más de unas 10 palabras), córtalo en dos donde haya una pausa natural.
Aparte del título, NO incluyas acordes (como C, G7, Am, F#m, D/F#), autor, tono, números, ni nombres de partes (Coro, Estrofa, Intro, Puente, Final), ni indicaciones como x2, bis o (2 veces).
Si algo está encerrado o marcado a mano, transcríbelo igual, en su lugar. Si una palabra queda cortada en el borde, complétala si es obvia.
Respeta tildes, mayúsculas y signos tal como están. No agregues explicaciones ni comentarios: solo la letra.
Si la imagen no tiene letra de canción, responde solo: SIN LETRA`;

/** Letra de Gemini → un renglón por frase, sin renglones vacíos ni restos de acordes o partes. */
function limpiarLetra(texto: string): string {
  const acorde = /^[A-G](#|b)?(m|maj|min|dim|aug|sus|add|M)?\d*(\/[A-G](#|b)?)?$/;
  if (/^\s*SIN LETRA\s*$/i.test(texto)) return '';
  return texto.replace(/```[a-z]*|```/g, '').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim())
    .filter(l => l && !l.split(' ').every(p => acorde.test(p)) && !/^\(?(coro|estrofa|intro|puente|final|x\s?\d|bis)\)?:?$/i.test(l))
    .join('\n');
}

function aBase64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

async function leerConfig(env: Env, clave: string): Promise<string | null> {
  const f = await env.DB.prepare('SELECT valor FROM config WHERE clave = ?').bind(clave).first<{ valor: string }>();
  return f?.valor ?? null;
}

const guardarConfig = (env: Env, clave: string, valor: string) =>
  env.DB.prepare(`INSERT INTO config (clave, valor, actualizado) VALUES (?, ?, ?)
                  ON CONFLICT (clave) DO UPDATE SET valor = excluded.valor, actualizado = excluded.actualizado`)
    .bind(clave, valor, ahora()).run();

async function estadoIa(env: Env, yo: Dispositivo | null) {
  const admin = esAdmin(yo);
  const paraCreadores = (await leerConfig(env, 'ia_creadores')) === '1';
  const permitido = !!yo && yo.estado === 'aprobado' && (admin || (paraCreadores && !!yo.crea_minutas));
  const pausaGemini = Number((await leerConfig(env, 'gemini_pausa_hasta')) ?? 0);
  const pcVisto = Number((await leerConfig(env, 'pc_visto')) ?? 0);
  let restantes: number | null = null;
  if (permitido && !admin) {
    const usadas = await env.DB.prepare('SELECT COUNT(*) AS n FROM ia_uso WHERE dispositivo_id = ? AND fecha > ?')
      .bind(yo!.id, haceHoras(24)).first<{ n: number }>();
    restantes = Math.max(0, LIMITE_FOTOS_CREADOR_DIA - (usadas?.n ?? 0));
  }
  return {
    permitido,
    paraCreadores,
    gemini: !!env.GEMINI_API_KEY && Date.now() > pausaGemini,
    pc: Date.now() - pcVisto < PC_EN_LINEA_MS,
    restantes,
  };
}

/** Error de Gemini con el motivo: 'cupo' (429), 'saturado' (500/503, pasa seguido en el plan gratis) u 'otro'. */
class ErrorGemini extends Error {
  constructor(public motivo: 'cupo' | 'saturado' | 'otro', detalle: string) { super(detalle); }
}

async function ocrGemini(env: Env, imagen: string, mime: string, instruccion = INSTRUCCION_OCR): Promise<string> {
  const modelos = env.GEMINI_MODELO ? [env.GEMINI_MODELO] : MODELOS_GEMINI;
  const detalles: string[] = [];
  let saturado = false;
  for (const modelo of modelos) {
    // "Saturado" (500/503) suele pasar en segundos: se reintenta el mismo modelo una vez antes de pasar al siguiente.
    for (let intento = 0; intento < 2; intento++) {
      let r: Response;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY! },
          body: JSON.stringify({
            contents: [{ parts: [{ text: instruccion }, { inline_data: { mime_type: mime, data: imagen } }] }],
            generationConfig: { temperature: 0 },
          }),
        });
      } catch (e) {
        detalles.push(`${modelo}: red ${(e as Error).message}`);
        saturado = true;
        continue;
      }
      if (r.ok) {
        const datos: any = await r.json();
        const texto = (datos?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('\n').trim();
        if (texto) return texto;
        detalles.push(`${modelo}: sin texto (${datos?.candidates?.[0]?.finishReason ?? '?'})`);
        break; // siguiente modelo
      }
      const cuerpo = (await r.text().catch(() => '')).slice(0, 160).replace(/\s+/g, ' ');
      detalles.push(`${modelo}: ${r.status} ${cuerpo}`);
      if (r.status === 429) {
        await guardarConfig(env, 'gemini_pausa_hasta', String(Date.now() + PAUSA_GEMINI_MS));
        throw new ErrorGemini('cupo', detalles.join(' | ')); // cupo agotado: otro modelo del mismo proyecto tampoco sirve
      }
      if (r.status === 401 || r.status === 403 || /API key not valid|API_KEY_INVALID/i.test(cuerpo)) {
        // Clave inválida o revocada: ningún modelo va a servir; gris por 10 min (no decir "disponible").
        await guardarConfig(env, 'gemini_pausa_hasta', String(Date.now() + PAUSA_GEMINI_MS));
        throw new ErrorGemini('otro', detalles.join(' | '));
      }
      if (r.status >= 500) { saturado = true; await new Promise(ok => setTimeout(ok, 900)); continue; } // reintentar
      break; // 400/404 (modelo no disponible) u otro: probar el siguiente modelo
    }
  }
  throw new ErrorGemini(saturado ? 'saturado' : 'otro', detalles.join(' | '));
}

async function ocrPc(env: Env, imagen: string): Promise<string> {
  const url = await leerConfig(env, 'pc_url');
  if (!url || !env.PC_SECRET) throw new Error('PC no configurado');
  const r = await fetch(`${url}/leer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pc-secreto': env.PC_SECRET },
    body: JSON.stringify({ imagen, instruccion: INSTRUCCION_OCR }),
  });
  if (!r.ok) throw new Error(`PC: ${r.status}`);
  const datos: any = await r.json();
  if (!datos?.texto) throw new Error('PC: sin texto');
  return String(datos.texto).trim();
}

async function rutasIa(request: Request, env: Env, partes: string[]): Promise<Response> {
  const yo = await dispositivoActual(request, env);

  if (partes[1] === 'estado' && request.method === 'GET') return json(await estadoIa(env, yo));

  if (partes[1] === 'leer' && request.method === 'POST') {
    const estado = await estadoIa(env, yo);
    if (!estado.permitido) throw new ErrorApi(403, 'La lectura de fotos con IA no está habilitada para ti.');
    if (estado.restantes === 0) throw new ErrorApi(429, `Llegaste al límite de ${LIMITE_FOTOS_CREADOR_DIA} fotos por día. Usa el modo manual o pega el texto.`);
    const body = await leerJsonGrande(request);
    const imagen = typeof body.imagen === 'string' ? body.imagen.replace(/^data:[^,]+,/, '') : '';
    const mime = typeof body.mime === 'string' && /^image\/(jpeg|png|webp)$/.test(body.mime) ? body.mime : 'image/jpeg';
    if (!imagen) throw new ErrorApi(400, 'Falta la imagen.');

    let texto = '', fuente = '';
    const errores: string[] = [];
    let motivo: ErrorGemini['motivo'] | null = null;
    if (estado.gemini) {
      try { texto = await ocrGemini(env, imagen, mime); fuente = 'gemini'; } catch (e) {
        errores.push(String((e as Error).message));
        motivo = e instanceof ErrorGemini ? e.motivo : 'otro';
      }
    }
    if (!texto && estado.pc) {
      try { texto = await ocrPc(env, imagen); fuente = 'pc'; } catch (e) { errores.push(String((e as Error).message)); }
    }
    if (!texto) {
      console.error('IA sin resultado', errores);
      // Queda registrado el último error (para revisarlo desde el PC con wrangler d1 execute … "SELECT * FROM config").
      await guardarConfig(env, 'ia_ultimo_error', `${ahora()} ${errores.join(' || ')}`.slice(0, 1500));
      // Saturado: el indicador pasa a gris un par de minutos (que no diga "disponible" si no lo está).
      if (motivo === 'saturado') await guardarConfig(env, 'gemini_pausa_hasta', String(Date.now() + PAUSA_SATURADO_MS));
      throw new ErrorApi(503, motivo === 'cupo'
        ? 'Se acabó por ahora el cupo gratis de la IA. Pega el texto o usa el modo manual; vuelve a estar disponible más tarde.'
        : motivo === 'saturado'
          ? 'La IA está saturada en este momento. Intenta de nuevo en un par de minutos, o pega el texto.'
          : 'La IA no pudo leer la foto. Intenta con otra foto, o pega el texto.');
    }
    await env.DB.prepare('INSERT INTO ia_uso (dispositivo_id, fecha, fuente) VALUES (?, ?, ?)').bind(yo!.id, ahora(), fuente).run();
    return json({ texto, fuente });
  }

  throw new ErrorApi(404, 'Ruta no encontrada.');
}

/** El PC de respaldo avisa que está en línea y en qué dirección (túnel), con el secreto compartido. */
async function rutasPc(request: Request, env: Env, partes: string[]): Promise<Response> {
  if (partes[1] !== 'latido' || request.method !== 'POST') throw new ErrorApi(404, 'Ruta no encontrada.');
  if (!env.PC_SECRET || request.headers.get('x-pc-secreto') !== env.PC_SECRET) throw new ErrorApi(401, 'No autorizado.');
  const body = await leerJson(request);
  if (typeof body.url !== 'string' || !/^https:\/\/[a-z0-9.-]+$/i.test(body.url)) throw new ErrorApi(400, 'URL no válida.');
  await guardarConfig(env, 'pc_url', body.url);
  await guardarConfig(env, 'pc_visto', String(Date.now()));
  return json({ ok: true });
}

// ---------- Conector interno (1.34.0, Josué 26-11-2026: «con el conector del himnario, que lo maneje en el celular») ----------
// Solo para Claude desde el PC (cabecera x-conector-secreto = secreto CONECTOR_SECRET). Lista los equipos y les pone
// ajustes (tema claro/oscuro) que la app aplica sola al abrirse; el equipo devuelve la marca y aquí se ve si ya lo aplicó.
async function rutasConector(request: Request, env: Env, partes: string[]): Promise<Response> {
  if (!env.CONECTOR_SECRET || (request.headers.get('x-conector-secreto') || '') !== env.CONECTOR_SECRET) throw new ErrorApi(401, 'No autorizado.');
  if (partes[1] === 'dispositivos' && !partes[2] && request.method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT id, nombre, color, rol, estado, crea_minutas, ve_minutas, ajustes_remotos, ajustes_vistos,
      creado, actualizado FROM dispositivos ORDER BY creado`).all<any>();
    return json(results.map(f => ({ ...f, ajustes_remotos: leerAjustesRemotos(f.ajustes_remotos) ?? null })));
  }
  // (1.34.3) Perfiles con su último uso, llaves sueltas y unir una llave a su perfil.
  if (partes[1] === 'uso' && request.method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT id, nombre, estado, creado, ultimo_uso, ultima_ip, ua, modelo,
      (SELECT MAX(fecha) FROM historial h WHERE h.dispositivo_id = d.id) AS ult_minuta FROM dispositivos d ORDER BY creado`).all<any>();
    return json(results);
  }
  if (partes[1] === 'sueltas' && request.method === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM llaves_sueltas ORDER BY ultima DESC LIMIT 200').all<any>();
    return json(results);
  }
  if (partes[1] === 'dispositivos' && partes[2] && partes[3] === 'vincular' && request.method === 'POST') {
    const body = await leerJson(request);
    const llave = typeof body.llave_hash === 'string' ? body.llave_hash : '';
    const dup = typeof body.duplicado === 'string' ? body.duplicado : null;
    if (!dup && !/^[0-9a-f]{64}$/.test(llave)) throw new ErrorApi(400, 'Falta llave_hash o duplicado.');
    return json(await vincularLlave(env, partes[2], llave, dup));
  }
  if (partes[1] === 'dispositivos' && partes[2] && partes[3] === 'ajustes' && request.method === 'POST') {
    const body = await leerJson(request);
    if (body.tema !== 'dark' && body.tema !== 'light') throw new ErrorApi(400, 'Tema no válido (dark o light).');
    const ajustes = { tema: body.tema, n: Date.now() };
    const r = await env.DB.prepare('UPDATE dispositivos SET ajustes_remotos = ? WHERE id = ?').bind(JSON.stringify(ajustes), partes[2]).run();
    if (!r.meta.changes) throw new ErrorApi(404, 'Ese equipo no existe.');
    return json({ ok: true, ajustes });
  }
  throw new ErrorApi(404, 'Ruta no encontrada.');
}

// ---------- Recordatorios (1.7.0) ----------
// Personas con nombre aprobado (creadores, músicos y admin). Cada una recibe los que escribió y los que le dejaron.
// Solo el autor edita. Dejar a otros: admin y autorizados. Quien recibe uno lo puede borrar: deja de verlo y el autor
// ve "Eliminado por …" (1.7.1). Los visores no pasan por aquí: los suyos quedan en su celular.

const MAX_RECORDATORIOS_AUTOR = 500;

function validarTexto(texto: unknown): string {
  const t = typeof texto === 'string' ? texto.trim() : '';
  if (t.length < 1 || t.length > 300) throw new ErrorApi(400, 'El recordatorio debe tener entre 1 y 300 letras.');
  return t;
}

/** null = siempre en este canto; un id = solo en esa minuta. */
function validarMinutaId(minuta: unknown): string | null {
  if (minuta === undefined || minuta === null || minuta === '') return null;
  if (typeof minuta !== 'string' || minuta.length > 64) throw new ErrorApi(400, 'Minuta no válida.');
  return minuta;
}

function validarHimno(himno: unknown): number {
  const n = Number(himno);
  // (1.17.1) Desde 1.000.000: páginas que no son himnos (Palabra, Oración, Especial, canciones fuera del himnario);
  // el número lo calcula la app a partir del nombre de la página (ver claveVirtual en src/lib/recordatorios.ts).
  if (!Number.isInteger(n) || n < 1 || (n > 9999 && n < 1_000_000) || n > 1_999_999_999) throw new ErrorApi(400, 'Himno no válido.');
  return n;
}

/** El destinatario debe ser una persona aprobada. Sin "para" = para uno mismo. Para otros: solo con permiso. */
async function validarPara(env: Env, para: unknown, yo: Dispositivo): Promise<string> {
  if (para === undefined || para === null || para === '' || para === yo.id) return yo.id;
  if (!puedeDejarAOtros(yo)) throw new ErrorApi(403, 'No tienes permiso para dejar recordatorios a otras personas.');
  if (typeof para !== 'string') throw new ErrorApi(400, 'Destinatario no válido.');
  const d = await env.DB.prepare("SELECT id FROM dispositivos WHERE id = ? AND estado = 'aprobado'").bind(para).first();
  if (!d) throw new ErrorApi(400, 'Esa persona ya no está en la app.');
  return para;
}

const SELECT_RECORDATORIOS = `
  SELECT r.id, r.himno, r.texto, r.minuta_id, r.estado, r.pos_x, r.pos_y, r.tam, r.creado, r.actualizado, r.autor_id, r.para_id,
         r.pos_x_para, r.pos_y_para, r.tam_para, r.texto_para,
         a.nombre AS autor_nombre, a.color AS autor_color, p.nombre AS para_nombre, p.color AS para_color
  FROM recordatorios r
  LEFT JOIN dispositivos a ON a.id = r.autor_id
  LEFT JOIN dispositivos p ON p.id = r.para_id`;

function filaARecordatorio(f: any, yo: Dispositivo) {
  // (1.13.2) Quien lo recibió puede moverlo/estirarlo: eso se guarda aparte (pos_*_para). Él lo ve donde lo dejó; quien
  // lo envió lo ve igual en la vista "Enviados" (posPara/tamPara).
  const posAutor = f.pos_x != null && f.pos_y != null ? { x: f.pos_x, y: f.pos_y } : null;
  const posPara = f.pos_x_para != null && f.pos_y_para != null ? { x: f.pos_x_para, y: f.pos_y_para } : null;
  const recibido = f.para_id === yo.id && f.autor_id !== yo.id;
  return {
    id: f.id, himno: f.himno, texto: recibido ? (f.texto_para ?? f.texto) : f.texto, estado: f.estado ?? 'enviado', minuta: f.minuta_id ?? null,
    pos: recibido ? (posPara ?? posAutor) : posAutor,
    tam: recibido ? (f.tam_para ?? f.tam ?? null) : (f.tam ?? null),
    ...(f.autor_id === yo.id && f.para_id && f.para_id !== yo.id ? { posPara: posPara ?? posAutor, tamPara: f.tam_para ?? f.tam ?? null } : {}),
    creado: f.creado, actualizado: f.actualizado,
    mio: f.autor_id === yo.id, // lo escribí yo: puedo editarlo y borrarlo
    autor: f.autor_id === yo.id ? null : { nombre: f.autor_nombre ?? '—', color: f.autor_color ?? '#999' },
    para: f.para_id === yo.id ? null : { id: f.para_id, nombre: f.para_nombre ?? '—', color: f.para_color ?? '#999' },
  };
}

async function rutasRecordatorios(request: Request, env: Env, partes: string[]): Promise<Response> {
  const yo = exigirConNombre(await dispositivoActual(request, env));
  const id = partes[1];

  if (!id && request.method === 'GET') {
    // Los que me dejaron y borré ya no los veo (quien los dejó sí, como "Eliminado por …").
    const { results } = await env.DB.prepare(`${SELECT_RECORDATORIOS}
      WHERE r.autor_id = ? OR (r.para_id = ? AND r.estado != 'eliminado') ORDER BY r.creado`)
      .bind(yo.id, yo.id).all();
    return json(results.map(f => filaARecordatorio(f, yo)));
  }

  if (!id && request.method === 'POST') {
    const body = await leerJson(request);
    const himno = validarHimno(body.himno);
    const texto = validarTexto(body.texto);
    const para = await validarPara(env, body.para, yo);
    const minuta = validarMinutaId(body.minuta);
    const cuantos = await env.DB.prepare('SELECT COUNT(*) AS n FROM recordatorios WHERE autor_id = ?').bind(yo.id).first<{ n: number }>();
    if ((cuantos?.n ?? 0) >= MAX_RECORDATORIOS_AUTOR) throw new ErrorApi(429, 'Tienes demasiados recordatorios. Borra algunos.');
    const nuevo = crypto.randomUUID(), t = ahora();
    // (1.17.15, Josué) Puede venir con posición y tamaño (al enviar uno que ya estaba ubicado): así le aparece a la otra
    // persona en ese mismo lugar y, en "Enviados", se ve ahí mientras ella no lo mueva.
    const valido = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= -5 && v <= 5;
    const pos = body.pos && valido(body.pos.x) && valido(body.pos.y) ? body.pos : null;
    const tam = typeof body.tam === 'number' && body.tam >= 0.3 && body.tam <= 4 ? body.tam : null;
    await env.DB.prepare('INSERT INTO recordatorios (id, himno, autor_id, para_id, texto, minuta_id, creado, actualizado, pos_x, pos_y, tam) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(nuevo, himno, yo.id, para, texto, minuta, t, t, pos?.x ?? null, pos?.y ?? null, tam).run();
    const f = await env.DB.prepare(`${SELECT_RECORDATORIOS} WHERE r.id = ?`).bind(nuevo).first();
    if (para && para !== yo.id) {
      const titulo = typeof body.titulo_himno === 'string' ? body.titulo_himno.slice(0, 80) : '';
      const trabajo = avisarRecordatorio(env, { paraId: para, autor: yo.nombre, himno, titulo, recId: nuevo }).catch(e => console.error('aviso', e));
      if (env.esperar) env.esperar(trabajo);
    }
    return json(filaARecordatorio(f, yo), 201);
  }

  // Mover un post-it sobre la letra (1.9.0): solo quien lo escribió guarda la posición en el servidor.
  if (id && request.method === 'PATCH' && partes[2] === 'posicion') {
    const actual = await env.DB.prepare('SELECT autor_id, para_id FROM recordatorios WHERE id = ?').bind(id).first<{ autor_id: string; para_id: string | null }>();
    if (!actual) throw new ErrorApi(404, 'Ese recordatorio ya no existe.');
    // Quien lo escribió guarda la suya; quien lo RECIBIÓ, la suya aparte (1.13.2).
    const deQuienRecibe = actual.para_id === yo.id && actual.autor_id !== yo.id;
    if (actual.autor_id !== yo.id && !deQuienRecibe) throw new ErrorApi(403, 'Este recordatorio no es tuyo.');
    const body = await leerJson(request);
    // (1.17.16, Josué) Quien lo envió, moviéndolo en "Enviados", cambia DÓNDE lo ve la otra persona (y el suyo igual).
    const ambos = !deQuienRecibe && body.ambos === true;
    const colX = deQuienRecibe ? 'pos_x_para' : ambos ? 'pos_x = ?, pos_x_para' : 'pos_x';
    const colY = deQuienRecibe ? 'pos_y_para' : ambos ? 'pos_y = ?, pos_y_para' : 'pos_y';
    const colT = deQuienRecibe ? 'tam_para' : ambos ? 'tam = ?, tam_para' : 'tam';
    const valido = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= -5 && v <= 5; // fuera de la letra también (arriba del título, a los lados)
    // Posición y/o tamaño (1.9.1): lo que no venga, no cambia.
    if (body.pos !== undefined) {
      const pos = body.pos == null ? null : valido(body.pos.x) && valido(body.pos.y) ? body.pos : undefined;
      if (pos === undefined) throw new ErrorApi(400, 'Posición no válida.');
      const x = pos?.x ?? null, y = pos?.y ?? null;
      await env.DB.prepare(`UPDATE recordatorios SET ${colX} = ?, ${colY} = ? WHERE id = ?`).bind(...(ambos ? [x, x, y, y] : [x, y]), id).run();
    }
    if (body.tam !== undefined) {
      const tam = body.tam == null ? null : typeof body.tam === 'number' && body.tam >= 0.3 && body.tam <= 4 ? body.tam : undefined; // 1.17.7
      if (tam === undefined) throw new ErrorApi(400, 'Tamaño no válido.');
      await env.DB.prepare(`UPDATE recordatorios SET ${colT} = ? WHERE id = ?`).bind(...(ambos ? [tam, tam] : [tam]), id).run();
    }
    return json({ ok: true });
  }

  if (id && (request.method === 'PATCH' || request.method === 'DELETE' || (request.method === 'POST' && partes[2] === 'visto'))) {
    const actual = await env.DB.prepare('SELECT autor_id, para_id FROM recordatorios WHERE id = ?').bind(id).first<{ autor_id: string; para_id: string }>();
    if (!actual) throw new ErrorApi(404, 'Ese recordatorio ya no existe.');
    // Visto: lo marca el celular de quien lo recibe cuando le aparece.
    if (request.method === 'POST') {
      if (actual.para_id !== yo.id) throw new ErrorApi(403, 'Este recordatorio no es para ti.');
      await env.DB.prepare("UPDATE recordatorios SET estado = 'visto' WHERE id = ? AND estado = 'enviado'").bind(id).run();
      // Ver el post-it en la canción también cuenta como ver su notificación (1.13.2, Josué).
      await env.DB.prepare("UPDATE notificaciones SET vista = 1, entregada = 1 WHERE dispositivo_id = ? AND tipo = 'recordatorio' AND datos LIKE ?")
        .bind(yo.id, `%"rec":"${id}"%`).run();
      return json({ ok: true });
    }
    // Borrar: quien lo escribió lo elimina del todo. Quien lo recibió deja de verlo y quien lo dejó ve
    // "Eliminado por …" (Josué, 1.7.1).
    if (request.method === 'DELETE') {
      if (actual.autor_id === yo.id) {
        await env.DB.prepare('DELETE FROM recordatorios WHERE id = ?').bind(id).run();
        return json({ ok: true });
      }
      if (actual.para_id !== yo.id) throw new ErrorApi(403, 'Este recordatorio no es tuyo.');
      await env.DB.prepare("UPDATE recordatorios SET estado = 'eliminado' WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
    // (1.15.1, Josué) Quien lo RECIBIÓ también lo edita, pero solo para sí (texto_para): es su cuaderno.
    if (actual.para_id === yo.id && actual.autor_id !== yo.id) {
      const body = await leerJson(request);
      await env.DB.prepare('UPDATE recordatorios SET texto_para = ? WHERE id = ?').bind(validarTexto(body.texto), id).run();
      const f = await env.DB.prepare(`${SELECT_RECORDATORIOS} WHERE r.id = ?`).bind(id).first();
      return json(filaARecordatorio(f, yo));
    }
    // Editar el texto que ven los dos: solo quien lo escribió.
    if (actual.autor_id !== yo.id) throw new ErrorApi(403, 'Solo quien escribió el recordatorio puede cambiarlo.');
    const body = await leerJson(request);
    const texto = validarTexto(body.texto);
    const para = await validarPara(env, body.para, yo);
    const minuta = validarMinutaId(body.minuta);
    // Cambiado: vuelve a "enviado" (la otra persona lo verá de nuevo, aunque lo hubiera borrado).
    // Su versión nueva reemplaza lo que la otra persona hubiera cambiado (texto_para).
    await env.DB.prepare(`UPDATE recordatorios SET texto = ?, para_id = ?, minuta_id = ?, actualizado = ?, estado = 'enviado',
                          texto_para = NULL WHERE id = ?`)
      .bind(texto, para, minuta, ahora(), id).run();
    const f = await env.DB.prepare(`${SELECT_RECORDATORIOS} WHERE r.id = ?`).bind(id).first();
    return json(filaARecordatorio(f, yo));
  }

  throw new ErrorApi(404, 'Ruta no encontrada.');
}

/** Personas a quienes se les puede dejar un recordatorio: todas las aprobadas (músicos incluidos), menos uno mismo. */
async function rutasPersonas(request: Request, env: Env): Promise<Response> {
  const yo = exigirConNombre(await dispositivoActual(request, env));
  if (!puedeDejarAOtros(yo)) throw new ErrorApi(403, 'No tienes permiso para dejar recordatorios a otras personas.');
  if (request.method !== 'GET') throw new ErrorApi(404, 'Ruta no encontrada.');
  const { results } = await env.DB.prepare("SELECT id, nombre, color FROM dispositivos WHERE estado = 'aprobado' AND id != ? ORDER BY nombre")
    .bind(yo.id).all();
  return json(results);
}

// ---------- Entrada ----------

// ---------- Notificaciones (1.11.0, Josué) ----------
// Web Push estándar, sin servicios externos: el servidor solo le dice al servicio de notificaciones del navegador
// "despierta a este celular" (push SIN contenido, firmado con las claves VAPID de la app); el service worker del
// celular despierta, pide aquí sus avisos pendientes (identificándose con su suscripción) y los muestra.
// Así no hay que cifrar contenido y lo que se muestra siempre sale de la base de datos.
//  - Administrador: un aviso por cada acción (registro, minuta creada/editada/publicada/privada/duplicada/eliminada/
//    restaurada), cada tipo con su interruptor.
//  - Los demás: SOLO "Nueva minuta" (cuando se publica una) y solo si tienen "Ver minutas". No se enteran de nada más.
// Nadie recibe aviso de lo que hizo él mismo.

const TIPOS_ADMIN = ['registro', 'creada', 'editada', 'publicada', 'privada', 'duplicada', 'borrada', 'restaurada', 'recordatorio', 'proyeccion'] as const;
// (1.13.2) "recordatorio" = alguien te dejó un post-it. Le llega a cualquiera (también al admin).
// (1.20.2, Josué) "habilitado" = el administrador te habilitó algo (visor, creador, recordatorios, proyección).
const TIPOS_OTROS = ['nueva_minuta', 'recordatorio', 'habilitado'] as const;
type TipoAviso = (typeof TIPOS_ADMIN)[number] | (typeof TIPOS_OTROS)[number];

interface Aviso {
  tipo: (typeof TIPOS_ADMIN)[number];
  autorId: string;
  autor: string;
  minutaId?: string;
  titulo?: string;
  /** La minuta quedó visible para todos (creada publicada o pasó a publicada): avisa también a los demás. */
  publica?: boolean;
  /** (1.20.4, Josué) Espacio de la minuta: va en el texto ("publicó una nueva minuta en Batuco") y cada persona elige
   *  de qué espacios recibir avisos (en notif_apagadas como "espacio:<id>"). */
  espacio?: { id: string; nombre: string };
}

/** Texto de un aviso guardado. Los avisos con espacio: "nueva_minuta" lo dice en la frase; los del admin, junto al título. */
function textoDe(texto: TextoAviso[1], tipo: string, d: { autor: string; titulo: string; publica?: boolean; espacio?: string; minuta?: string }) {
  const titulo = d.espacio && tipo !== 'nueva_minuta' ? `${d.titulo} · ${d.espacio}` : d.titulo;
  return texto(d.autor, titulo, !!d.publica, d.espacio);
}

/** "Minuta" sola se muestra con su fecha, como en la app. */
function tituloAviso(titulo: string, fecha: unknown): string {
  if (titulo !== 'Minuta' || typeof fecha !== 'string') return titulo;
  const [y, m, d] = fecha.split('-');
  return d && m && y ? `Minuta ${d}-${m}-${y}` : titulo;
}

type Idioma = 'es' | 'en' | 'pt';
type TextoAviso = [string, (autor: string, titulo: string, publica: boolean, espacio?: string) => string];
const TEXTOS_AVISO: Record<Idioma, { vista: string; tipos: Record<TipoAviso, TextoAviso> }> = {
  es: {
    vista: 'Marcar como vista',
    tipos: {
      registro: ['Nueva persona registrada', a => `${a} se registró en la app.`],
      creada: ['Minuta creada', (a, t, p) => `${a} creó ${p ? 'y publicó ' : ''}«${t}».`],
      editada: ['Minuta editada', (a, t) => `${a} editó «${t}».`],
      publicada: ['Minuta publicada', (a, t) => `${a} publicó «${t}».`],
      privada: ['Minuta privada', (a, t) => `${a} dejó «${t}» solo para sí.`],
      duplicada: ['Minuta duplicada', (a, t) => `${a} duplicó «${t}».`],
      borrada: ['Minuta eliminada', (a, t) => `${a} eliminó «${t}».`],
      restaurada: ['Minuta restaurada', (a, t) => `${a} restauró «${t}».`],
      nueva_minuta: ['Nueva minuta', (a, t, _p, e) => (e ? `${a} publicó una nueva minuta en ${e}: «${t}».` : `«${t}» · ${a}`)],
      recordatorio: ['Nuevo recordatorio', (a, t) => `${a} te dejó un recordatorio en «${t}».`],
      proyeccion: ['Proyección generada', (a, t) => `${a} generó la proyección de «${t}».`],
      habilitado: ['Nuevo permiso', (_a, t) => ({
        visor: 'Se te habilitó como visor: ya puedes ver las minutas.',
        creador: 'Se te habilitó como creador: ya puedes crear minutas.',
        recordatorios: 'Se te habilitó para dejar recordatorios a otras personas.',
        proyeccion: 'Se te habilitó para generar la proyección del culto.',
        aprobado: 'Tu acceso a la app fue aprobado.',
      } as Record<string, string>)[t] ?? 'Se te habilitó un permiso nuevo.'],
    },
  },
  en: {
    vista: 'Mark as seen',
    tipos: {
      registro: ['New person signed up', a => `${a} signed up in the app.`],
      creada: ['Service created', (a, t, p) => `${a} created ${p ? 'and published ' : ''}“${t}”.`],
      editada: ['Service edited', (a, t) => `${a} edited “${t}”.`],
      publicada: ['Service published', (a, t) => `${a} published “${t}”.`],
      privada: ['Service made private', (a, t) => `${a} made “${t}” private.`],
      duplicada: ['Service duplicated', (a, t) => `${a} duplicated “${t}”.`],
      borrada: ['Service deleted', (a, t) => `${a} deleted “${t}”.`],
      restaurada: ['Service restored', (a, t) => `${a} restored “${t}”.`],
      nueva_minuta: ['New service', (a, t, _p, e) => (e ? `${a} published a new service in ${e}: “${t}”.` : `“${t}” · ${a}`)],
      recordatorio: ['New reminder', (a, t) => `${a} left you a reminder on “${t}”.`],
      proyeccion: ['Slideshow generated', (a, t) => `${a} generated the slideshow for “${t}”.`],
      habilitado: ['New permission', (_a, t) => ({
        visor: 'You were enabled as a viewer: you can now see the services.',
        creador: 'You were enabled as a creator: you can now create services.',
        recordatorios: 'You were enabled to leave reminders for other people.',
        proyeccion: 'You were enabled to generate the service slideshow.',
        aprobado: 'Your access to the app was approved.',
      } as Record<string, string>)[t] ?? 'You were given a new permission.'],
    },
  },
  pt: {
    vista: 'Marcar como vista',
    tipos: {
      registro: ['Nova pessoa cadastrada', a => `${a} se cadastrou no app.`],
      creada: ['Minuta criada', (a, t, p) => `${a} criou ${p ? 'e publicou ' : ''}«${t}».`],
      editada: ['Minuta editada', (a, t) => `${a} editou «${t}».`],
      publicada: ['Minuta publicada', (a, t) => `${a} publicou «${t}».`],
      privada: ['Minuta privada', (a, t) => `${a} deixou «${t}» só para si.`],
      duplicada: ['Minuta duplicada', (a, t) => `${a} duplicou «${t}».`],
      borrada: ['Minuta excluída', (a, t) => `${a} excluiu «${t}».`],
      restaurada: ['Minuta restaurada', (a, t) => `${a} restaurou «${t}».`],
      nueva_minuta: ['Nova minuta', (a, t, _p, e) => (e ? `${a} publicou uma nova minuta em ${e}: «${t}».` : `«${t}» · ${a}`)],
      recordatorio: ['Novo lembrete', (a, t) => `${a} deixou um lembrete para você em «${t}».`],
      proyeccion: ['Projeção gerada', (a, t) => `${a} gerou a projeção de «${t}».`],
      habilitado: ['Nova permissão', (_a, t) => ({
        visor: 'Você foi habilitado como visualizador: já pode ver as minutas.',
        creador: 'Você foi habilitado como criador: já pode criar minutas.',
        recordatorios: 'Você foi habilitado para deixar lembretes para outras pessoas.',
        proyeccion: 'Você foi habilitado para gerar a projeção do culto.',
        aprobado: 'Seu acesso ao app foi aprovado.',
      } as Record<string, string>)[t] ?? 'Você recebeu uma nova permissão.'],
    },
  },
};

const apagadasDe = (texto: string | null): string[] => {
  try { const v = JSON.parse(texto ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};

/** Registra el aviso para quien corresponda y despierta sus celulares. Sigue DESPUÉS de responder (no atrasa nada). */
function avisar(env: Env, aviso: Aviso) {
  const trabajo = enviarAvisos(env, aviso).catch(e => console.error('avisos', e));
  if (env.esperar) env.esperar(trabajo);
}

async function enviarAvisos(env: Env, a: Aviso) {
  type Fila = { id: string; notif_apagadas: string | null };
  const destinos: { id: string; tipo: TipoAviso; url: string }[] = [];
  const { results: admins } = await env.DB.prepare(
    `SELECT id, notif_apagadas FROM dispositivos WHERE rol = 'admin' AND estado = 'aprobado' AND notif_activas = 1 AND id != ?`,
  ).bind(a.autorId).all<Fila>();
  // (1.20.2, Josué) Un aviso de una minuta lleva a Minutas con ESA minuta al frente (verla ahí lo da por visto);
  // la eliminada ya no está en la lista: va a los avisos.
  const urlAdmin = a.tipo === 'registro' ? '/admin' : a.tipo === 'proyeccion' && a.minutaId ? `/minuta/${a.minutaId}`
    : a.minutaId && a.tipo !== 'borrada' ? `/minutas?ver=${a.minutaId}` : '/settings?avisos=1';
  const fueraDeSusEspacios = (apagadas: string[]) => !!a.espacio && apagadas.includes(`espacio:${a.espacio.id}`);
  for (const d of admins) {
    const apagadas = apagadasDe(d.notif_apagadas);
    if (!apagadas.includes(a.tipo) && !fueraDeSusEspacios(apagadas)) destinos.push({ id: d.id, tipo: a.tipo, url: urlAdmin });
  }
  if (a.publica && a.minutaId) {
    const { results: otros } = await env.DB.prepare(
      `SELECT d.id, d.notif_apagadas FROM dispositivos d
       WHERE d.rol != 'admin' AND d.estado = 'aprobado' AND d.ve_minutas = 1 AND d.notif_activas = 1 AND d.id != ?
         AND EXISTS (SELECT 1 FROM suscripciones s WHERE s.dispositivo_id = d.id)`,
    ).bind(a.autorId).all<Fila>();
    for (const d of otros) {
      const apagadas = apagadasDe(d.notif_apagadas);
      if (!apagadas.includes('nueva_minuta') && !fueraDeSusEspacios(apagadas)) destinos.push({ id: d.id, tipo: 'nueva_minuta', url: `/minutas?ver=${a.minutaId}` });
    }
  }
  if (destinos.length === 0) return;
  const t = ahora();
  const datos = JSON.stringify({ autor: a.autor, titulo: a.titulo ?? '', publica: !!a.publica, minuta: a.minutaId ?? null, espacio: a.espacio?.nombre });
  await env.DB.batch([
    ...destinos.map(d => env.DB.prepare('INSERT INTO notificaciones (dispositivo_id, tipo, datos, url, creada) VALUES (?, ?, ?, ?, ?)')
      .bind(d.id, d.tipo, datos, d.url, t)),
    // Limpieza: lo visto de hace más de 30 días ya no hace falta.
    env.DB.prepare('DELETE FROM notificaciones WHERE vista = 1 AND creada < ?').bind(new Date(Date.now() - 30 * 86400_000).toISOString()),
  ]);
  const marcas = destinos.map(() => '?').join(',');
  const { results: subs } = await env.DB.prepare(`SELECT endpoint FROM suscripciones WHERE dispositivo_id IN (${marcas})`)
    .bind(...destinos.map(d => d.id)).all<{ endpoint: string }>();
  await Promise.all(subs.map(s => despertar(env, s.endpoint)));
}

/** (1.13.2) Te dejaron un post-it: aviso a quien lo recibe (si tiene las notificaciones y ese tipo encendidos). */
async function avisarRecordatorio(env: Env, d: { paraId: string; autor: string; himno: number; titulo: string; recId: string }) {
  const f = await env.DB.prepare('SELECT notif_activas, notif_apagadas FROM dispositivos WHERE id = ?').bind(d.paraId)
    .first<{ notif_activas: number; notif_apagadas: string | null }>();
  if (!f || !f.notif_activas || apagadasDe(f.notif_apagadas).includes('recordatorio')) return;
  const virtual = d.himno >= 1_000_000; // página que no es himno: solo su nombre, y el aviso lleva a Minutas
  const datos = JSON.stringify({ autor: d.autor, titulo: virtual ? d.titulo || 'Minuta' : d.titulo ? `${d.himno} ${d.titulo}` : String(d.himno), rec: d.recId });
  await env.DB.prepare('INSERT INTO notificaciones (dispositivo_id, tipo, datos, url, creada) VALUES (?, ?, ?, ?, ?)')
    .bind(d.paraId, 'recordatorio', datos, virtual ? '/minutas' : `/hymnal/${d.himno}`, ahora()).run();
  const { results } = await env.DB.prepare('SELECT endpoint FROM suscripciones WHERE dispositivo_id = ?').bind(d.paraId).all<{ endpoint: string }>();
  await Promise.all(results.map(s => despertar(env, s.endpoint)));
}

/** (1.20.2) Le habilitaron algo: queda en sus Avisos siempre; la notificación sale si las tiene encendidas. */
async function avisarHabilitado(env: Env, paraId: string, autor: string, permisos: string[]) {
  const f = await env.DB.prepare('SELECT notif_activas, notif_apagadas FROM dispositivos WHERE id = ?').bind(paraId)
    .first<{ notif_activas: number; notif_apagadas: string | null }>();
  if (!f) return;
  const t = ahora();
  await env.DB.batch(permisos.map(p => env.DB.prepare('INSERT INTO notificaciones (dispositivo_id, tipo, datos, url, creada) VALUES (?, ?, ?, ?, ?)')
    .bind(paraId, 'habilitado', JSON.stringify({ autor, titulo: p }), p === 'visor' || p === 'creador' ? '/minutas' : '/settings', t)));
  if (!f.notif_activas || apagadasDe(f.notif_apagadas).includes('habilitado')) return;
  const { results } = await env.DB.prepare('SELECT endpoint FROM suscripciones WHERE dispositivo_id = ?').bind(paraId).all<{ endpoint: string }>();
  await Promise.all(results.map(s => despertar(env, s.endpoint)));
}

const b64u = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
let claveFirma: Promise<CryptoKey> | null = null;

/** Firma de la app ante el servicio de notificaciones (JWT ES256, "VAPID"). */
async function firmaVapid(env: Env, endpoint: string): Promise<string> {
  claveFirma ??= crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVADA!), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const enc = new TextEncoder();
  const cabecera = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const datos = b64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://himnario-2026.pages.dev',
  })));
  const firma = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await claveFirma, enc.encode(`${cabecera}.${datos}`));
  return `${cabecera}.${datos}.${b64u(new Uint8Array(firma))}`;
}

/** Despierta a un celular (push vacío). Si el navegador dice que esa suscripción ya no existe, se borra. */
async function despertar(env: Env, endpoint: string) {
  if (!env.VAPID_PRIVADA || !env.VAPID_PUBLICA) return;
  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      headers: { TTL: String(3 * 86400), Urgency: 'high', Authorization: `vapid t=${await firmaVapid(env, endpoint)}, k=${env.VAPID_PUBLICA}` },
    });
    if (r.status === 404 || r.status === 410) await env.DB.prepare('DELETE FROM suscripciones WHERE endpoint = ?').bind(endpoint).run();
    else if (!r.ok) console.error('push', r.status, (await r.text()).slice(0, 200));
  } catch (e) {
    console.error('push', e);
  }
}

function validarEndpoint(v: unknown): string {
  if (typeof v !== 'string' || v.length > 1000 || !/^https:\/\/\S+$/.test(v)) throw new ErrorApi(400, 'Suscripción no válida.');
  return v;
}

/** El service worker se identifica con su suscripción (dirección larga e imposible de adivinar). */
async function dispositivoPorSuscripcion(request: Request, env: Env) {
  const endpoint = request.headers.get('x-endpoint');
  if (!endpoint) return null;
  return env.DB.prepare('SELECT dispositivo_id, idioma FROM suscripciones WHERE endpoint = ?').bind(endpoint)
    .first<{ dispositivo_id: string; idioma: Idioma }>();
}

async function rutasNotificaciones(request: Request, env: Env, partes: string[]): Promise<Response> {
  const accion = partes[1];
  const metodo = request.method;

  if (accion === 'clave' && metodo === 'GET') return json({ clave: env.VAPID_PUBLICA ?? null });

  // Del service worker (sin llave: con su suscripción).
  if (accion === 'pendientes' && metodo === 'GET') {
    const s = await dispositivoPorSuscripcion(request, env);
    if (!s) return json([]);
    const desde = new Date(Date.now() - 3 * 86400_000).toISOString();
    const { results } = await env.DB.prepare(
      'SELECT id, tipo, datos, url FROM notificaciones WHERE dispositivo_id = ? AND entregada = 0 AND vista = 0 AND creada > ? ORDER BY id LIMIT 10',
    ).bind(s.dispositivo_id, desde).all<{ id: number; tipo: TipoAviso; datos: string; url: string }>();
    if (results.length) {
      await env.DB.prepare(`UPDATE notificaciones SET entregada = 1 WHERE id IN (${results.map(() => '?').join(',')})`)
        .bind(...results.map(f => f.id)).run();
    }
    const textos = TEXTOS_AVISO[s.idioma] ?? TEXTOS_AVISO.es;
    return json(results.map(f => {
      const d = JSON.parse(f.datos);
      const [titulo, texto] = textos.tipos[f.tipo] ?? textos.tipos.editada;
      return { id: f.id, titulo, texto: textoDe(texto, f.tipo, d), url: f.url, accion: textos.vista };
    }));
  }

  // Marcar como vista: desde la notificación (service worker) o desde la app (llave).
  if (accion === 'vista' && metodo === 'POST') {
    const body = await leerJson(request);
    const quien = (await dispositivoPorSuscripcion(request, env))?.dispositivo_id ?? (await dispositivoActual(request, env))?.id;
    if (!quien) throw new ErrorApi(403, 'Sin permiso.');
    if (Array.isArray(body.ids) && body.ids.length) {
      const ids = body.ids.filter((x: unknown) => Number.isInteger(x)).slice(0, 50);
      if (ids.length) {
        await env.DB.prepare(`UPDATE notificaciones SET vista = 1, entregada = 1 WHERE dispositivo_id = ? AND id IN (${ids.map(() => '?').join(',')})`)
          .bind(quien, ...ids).run();
      }
    } else if (typeof body.minuta === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.minuta)) {
      // (1.20.2, Josué) La minuta se vio (al frente en Minutas o abierta): sus avisos quedan vistos.
      const m = body.minuta;
      await env.DB.prepare(`UPDATE notificaciones SET vista = 1, entregada = 1 WHERE dispositivo_id = ? AND vista = 0
                            AND (url = ? OR url = ? OR datos LIKE ?)`).bind(quien, `/minuta/${m}`, `/minutas?ver=${m}`, `%"minuta":"${m}"%`).run();
    } else if (Array.isArray(body.tipos) && body.tipos.length) {
      // (1.20.2, Josué) Se entró a la pantalla de esos avisos (p. ej. Administración → "registro").
      const tipos = body.tipos.filter((x: unknown) => typeof x === 'string' && (TIPOS_ADMIN as readonly string[]).concat(TIPOS_OTROS).includes(x)).slice(0, 20);
      if (tipos.length) {
        await env.DB.prepare(`UPDATE notificaciones SET vista = 1, entregada = 1 WHERE dispositivo_id = ? AND vista = 0 AND tipo IN (${tipos.map(() => '?').join(',')})`)
          .bind(quien, ...tipos).run();
      }
    } else if (body.todas === true) {
      await env.DB.prepare('UPDATE notificaciones SET vista = 1, entregada = 1 WHERE dispositivo_id = ? AND vista = 0').bind(quien).run();
    }
    return json({ ok: true });
  }

  const yo = exigirConNombre(await dispositivoActual(request, env));
  const tipos: readonly string[] = yo.rol === 'admin' ? TIPOS_ADMIN : TIPOS_OTROS;

  if (accion === 'sin-ver' && metodo === 'GET') {
    // (1.20.3) Con los ids: la app cierra en la barra del celular las notificaciones que ya no están sin ver.
    const { results } = await env.DB.prepare('SELECT id FROM notificaciones WHERE dispositivo_id = ? AND vista = 0 ORDER BY id DESC LIMIT 300')
      .bind(yo.id).all<{ id: number }>();
    return json({ n: results.length, ids: results.map(r => r.id) });
  }

  // (1.15.0, Josué) ⋮ → Notificaciones → "Avisos": lo que le llegó a esta persona (los últimos 100), ya en texto.
  if (accion === 'lista' && metodo === 'GET') {
    const idioma = new URL(request.url).searchParams.get('idioma') as Idioma;
    const textos = TEXTOS_AVISO[idioma] ?? TEXTOS_AVISO.es;
    const { results } = await env.DB.prepare(
      'SELECT id, tipo, datos, url, creada, vista FROM notificaciones WHERE dispositivo_id = ? ORDER BY id DESC LIMIT 100',
    ).bind(yo.id).all<{ id: number; tipo: TipoAviso; datos: string; url: string; creada: string; vista: number }>();
    return json(results.map(f => {
      const d = JSON.parse(f.datos);
      const [titulo, texto] = textos.tipos[f.tipo] ?? textos.tipos.editada;
      return { id: f.id, tipo: f.tipo, titulo, texto: textoDe(texto, f.tipo, d), url: f.url, creada: f.creada, vista: !!f.vista };
    }));
  }

  if (accion === 'suscripcion' && metodo === 'POST') {
    const body = await leerJson(request);
    const endpoint = validarEndpoint(body.endpoint);
    const idioma: Idioma = ['es', 'en', 'pt'].includes(body.idioma) ? body.idioma : 'es';
    await env.DB.prepare(`INSERT INTO suscripciones (endpoint, dispositivo_id, idioma, creada) VALUES (?, ?, ?, ?)
                          ON CONFLICT (endpoint) DO UPDATE SET dispositivo_id = excluded.dispositivo_id, idioma = excluded.idioma`)
      .bind(endpoint, yo.id, idioma, ahora()).run();
    return json({ ok: true });
  }
  if (accion === 'suscripcion' && metodo === 'DELETE') {
    const body = await leerJson(request);
    await env.DB.prepare('DELETE FROM suscripciones WHERE endpoint = ? AND dispositivo_id = ?').bind(validarEndpoint(body.endpoint), yo.id).run();
    return json({ ok: true });
  }

  if (accion === 'preferencias') {
    const f = await env.DB.prepare('SELECT notif_activas, notif_apagadas FROM dispositivos WHERE id = ?').bind(yo.id)
      .first<{ notif_activas: number; notif_apagadas: string | null }>();
    let activas = !!f?.notif_activas;
    let apagadas = apagadasDe(f?.notif_apagadas ?? null);
    // (1.20.4, Josué) De qué espacios recibir avisos de minutas: van como "tipos" más ("espacio:<id>") con su nombre.
    const veMinutas = yo.rol === 'admin' || !!yo.ve_minutas;
    const espacios = veMinutas ? await listaEspacios(env) : [];
    const deEspacios = espacios.length > 1 ? espacios.map(e => ({ tipo: `espacio:${e.id}`, nombre: e.nombre })) : [];
    if (metodo === 'PATCH') {
      const body = await leerJson(request);
      if (typeof body.activas === 'boolean') activas = body.activas;
      if (typeof body.tipo === 'string' && (tipos.includes(body.tipo) || deEspacios.some(e => e.tipo === body.tipo)) && typeof body.activo === 'boolean') {
        apagadas = body.activo ? apagadas.filter(x => x !== body.tipo) : [...new Set([...apagadas, body.tipo])];
      }
      await env.DB.prepare('UPDATE dispositivos SET notif_activas = ?, notif_apagadas = ? WHERE id = ?')
        .bind(activas ? 1 : 0, JSON.stringify(apagadas), yo.id).run();
    } else if (metodo !== 'GET') {
      throw new ErrorApi(405, 'Operación no permitida.');
    }
    return json({ activas, tipos: [...tipos.map(tipo => ({ tipo, activo: !apagadas.includes(tipo) })),
                                   ...deEspacios.map(e => ({ ...e, activo: !apagadas.includes(e.tipo) }))] });
  }

  throw new ErrorApi(404, 'Ruta no encontrada.');
}

// ---------- Proyección (1.12.0, Josué) ----------
// El PowerPoint maestro (en partes de 20 MB: KV admite hasta 25 MB por valor), su índice y la Biblia RVR1960 viven en
// Cloudflare KV y SOLO se entregan a quien tiene el permiso "Generar proyección" (o al admin). La RVR1960 tiene
// derechos de autor: nunca se publica abiertamente. Claves: "meta" (JSON), "maestro-<version>-<n>", "biblia".
async function rutasProyeccion(request: Request, env: Env, partes: string[]): Promise<Response> {
  const yo = await dispositivoActual(request, env);
  if (!yo || yo.estado !== 'aprobado' || (yo.rol !== 'admin' && !yo.proyeccion)) throw new ErrorApi(403, 'No tienes permiso para generar la proyección.');
  if (!env.PROYECCION) throw new ErrorApi(503, 'La proyección no está configurada en el servidor.');
  const accion = partes[1];
  // (1.13.4, Josué) Aviso al administrador: "X generó la proyección de «Minuta…»".
  if (accion === 'generada' && request.method === 'POST') {
    const body = await leerJson(request);
    const m = typeof body.minutaId === 'string'
      ? await env.DB.prepare('SELECT id, titulo, fecha FROM minutas WHERE id = ?').bind(body.minutaId).first<{ id: string; titulo: string; fecha: string }>()
      : null;
    avisar(env, { tipo: 'proyeccion', autorId: yo.id, autor: yo.nombre, minutaId: m?.id, titulo: m ? tituloAviso(m.titulo, m.fecha) : 'Minuta' });
    return json({ ok: true });
  }
  // (1.32.0, Josué) Letra de un ESPECIAL: la foto subida (imagen con la letra) la transcribe Gemini UNA vez por imagen
  // (los ids no cambian nunca: queda guardada en KV "letra2-<id>", con el título); la app hace una diapositiva por frase.
  if (accion === 'letra' && request.method === 'POST') {
    const body = await leerJson(request);
    const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown) => typeof x === 'string' && /^[\w-]{10,60}$/.test(x)).slice(0, 10) : [];
    if (!ids.length) throw new ErrorApi(400, 'Faltan las imágenes.');
    const lineas: string[] = [];
    let titulo = '';
    let fallos = 0;
    for (const id of ids as string[]) {
      // (1.32.1) "letra2-": la lectura trae también el título (las guardadas en 1.32.0 se vuelven a leer una vez).
      let texto = await env.PROYECCION.get(`letra2-${id}`);
      if (texto === null) {
        const v = await env.PROYECCION.getWithMetadata<{ tipo: string }>(`img-${id}`, 'arrayBuffer');
        if (!v.value) continue;
        if (!env.GEMINI_API_KEY) throw new ErrorApi(503, 'La IA no está configurada en el servidor.');
        try {
          texto = limpiarLetra(await ocrGemini(env, aBase64(v.value), v.metadata?.tipo || 'image/webp', INSTRUCCION_LETRA));
        } catch (e) {
          const motivo = e instanceof ErrorGemini ? e.motivo : 'otro';
          // Foto sin letra (p. ej. una captura negra): no hay texto y se sigue con las demás fotos.
          if (motivo === 'otro' && /sin texto/.test(String((e as Error).message))) texto = '';
          else if (motivo === 'otro' && ids.length > 1) { fallos++; continue; }
          else throw new ErrorApi(503, motivo === 'cupo'
            ? 'Se acabó por ahora el cupo gratis de la IA para leer la letra del especial.'
            : 'La IA no pudo leer la letra del especial. Intenta de nuevo en un par de minutos.');
        }
        await env.PROYECCION.put(`letra2-${id}`, texto);
      }
      for (const l of texto.split('\n').filter(Boolean)) {
        const t = l.match(/^\s*T[IÍ]TULO\s*:\s*(.+)$/i);
        // Solo el título de la 1.ª foto (las siguientes suelen ser la continuación de la misma canción).
        if (t) { if (!titulo && !lineas.length) titulo = t[1].replace(/^["“«]+|["”»]+$/g, '').trim(); }
        else lineas.push(l);
      }
    }
    if (!lineas.length && fallos) throw new ErrorApi(503, 'La IA no pudo leer la letra del especial. Intenta de nuevo en un par de minutos.');
    return json({ titulo, lineas });
  }
  if (request.method !== 'GET') throw new ErrorApi(405, 'Operación no permitida.');
  if (accion === 'meta') {
    const meta = await env.PROYECCION.get('meta');
    if (!meta) throw new ErrorApi(404, 'Todavía no se subió el PowerPoint maestro.');
    return new Response(meta, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }
  // Archivos que no cambian (llevan la versión en el nombre): el computador los guarda y no los vuelve a bajar.
  const privado = { 'cache-control': 'private, max-age=31536000, immutable' };
  if (accion === 'parte' && partes[2] && partes[3] !== undefined && /^[\w.:-]+$/.test(partes[2]) && /^\d+$/.test(partes[3])) {
    const v = await env.PROYECCION.get(`maestro-${partes[2]}-${partes[3]}`, 'stream');
    if (!v) throw new ErrorApi(404, 'Parte no encontrada.');
    return new Response(v, { headers: { 'content-type': 'application/octet-stream', ...privado } });
  }
  if (accion === 'biblia') {
    const v = await env.PROYECCION.get('biblia', 'stream');
    if (!v) throw new ErrorApi(404, 'Todavía no se subió la Biblia.');
    return new Response(v, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, max-age=86400' } });
  }
  throw new ErrorApi(404, 'Ruta no encontrada.');
}

// ---------- Canciones fuera del himnario e imágenes (1.13.0, Josué) ----------
// Una alabanza que no está en el himnario se escribe a mano (título, tonalidad opcional) y puede llevar una IMAGEN
// subida (foto o captura con letra y acordes: sustituto provisorio). Queda GUARDADA para volver a usarla: aparece en
// Himnario → "Canciones que no están en el himnario" y en los buscadores. Las imágenes van a KV ("img-<id>").
const IMG_MAX = 4 * 1024 * 1024;
const TIPOS_IMG = ['image/webp', 'image/jpeg', 'image/png'];

const claveTitulo = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

async function rutasImagenes(request: Request, env: Env, partes: string[]): Promise<Response> {
  if (!env.PROYECCION) throw new ErrorApi(503, 'Las imágenes no están configuradas en el servidor.');
  if (request.method === 'GET' && partes[1] && /^[\w-]{10,60}$/.test(partes[1])) {
    const v = await env.PROYECCION.getWithMetadata<{ tipo: string }>(`img-${partes[1]}`, 'stream');
    if (!v.value) throw new ErrorApi(404, 'Imagen no encontrada.');
    // No cambia nunca (id nuevo por imagen): el celular la guarda para verla sin internet.
    return new Response(v.value, { headers: { 'content-type': v.metadata?.tipo || 'image/webp', 'cache-control': 'public, max-age=31536000, immutable' } });
  }
  if (request.method === 'POST' && !partes[1]) {
    exigirEditor(await dispositivoActual(request, env));
    const tipo = (request.headers.get('content-type') || '').split(';')[0];
    if (!TIPOS_IMG.includes(tipo)) throw new ErrorApi(400, 'Formato de imagen no válido.');
    const datos = await request.arrayBuffer();
    if (datos.byteLength > IMG_MAX) throw new ErrorApi(413, 'La imagen es demasiado grande.');
    const id = crypto.randomUUID();
    await env.PROYECCION.put(`img-${id}`, datos, { metadata: { tipo } });
    return json({ id }, 201);
  }
  throw new ErrorApi(404, 'Ruta no encontrada.');
}

async function rutasCancionesExtra(request: Request, env: Env, partes: string[]): Promise<Response> {
  const CAMPOS = 'id, titulo, tonalidad, tempo, imagen, actualizado';
  const leerDatos = (body: Record<string, unknown>) => {
    const titulo = typeof body.titulo === 'string' ? body.titulo.trim().replace(/\s+/g, ' ') : '';
    if (titulo.length < 1 || titulo.length > 80) throw new ErrorApi(400, 'El título debe tener entre 1 y 80 letras.');
    const tonalidad = typeof body.tonalidad === 'string' && body.tonalidad.length <= 8 ? body.tonalidad : null;
    // (1.18.2) Tempo: lenta o rápida (las apps viejas no lo mandan: queda vacío).
    const tempo = body.tempo === 'lenta' || body.tempo === 'rapida' ? body.tempo : null;
    const imagen = typeof body.imagen === 'string' && /^[\w-]{10,60}(,[\w-]{10,60}){0,9}$/.test(body.imagen) ? body.imagen : null; // hasta 10 ids (1.13.4)
    return { titulo, tonalidad, tempo, imagen };
  };
  if (request.method === 'GET' && !partes[1]) {
    const { results } = await env.DB.prepare(`SELECT ${CAMPOS} FROM canciones_extra ORDER BY clave`).all();
    return json(results);
  }
  if (request.method === 'POST' && !partes[1]) {
    const yo = exigirEditor(await dispositivoActual(request, env));
    const { titulo, tonalidad, tempo, imagen } = leerDatos(await leerJson(request));
    const t = ahora();
    // Misma canción (mismo título) = se actualiza; tonalidad, tempo e imagen solo se reemplazan si vienen nuevos
    // (escribirla de nuevo sin tono no le borra el tono guardado). Quitárselos a propósito es PATCH.
    await env.DB.prepare(`INSERT INTO canciones_extra (id, clave, titulo, tonalidad, tempo, imagen, creada_por, creado, actualizado)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                          ON CONFLICT (clave) DO UPDATE SET titulo = excluded.titulo, tonalidad = COALESCE(excluded.tonalidad, canciones_extra.tonalidad),
                            tempo = COALESCE(excluded.tempo, canciones_extra.tempo),
                            imagen = COALESCE(excluded.imagen, canciones_extra.imagen), actualizado = excluded.actualizado`)
      .bind(crypto.randomUUID(), claveTitulo(titulo), titulo, tonalidad, tempo, imagen, yo.id, t, t).run();
    return json(await env.DB.prepare(`SELECT ${CAMPOS} FROM canciones_extra WHERE clave = ?`)
      .bind(claveTitulo(titulo)).first());
  }
  // (1.18.2, Josué) Editar UNA alabanza (por su id): cambiar el título la reemplaza, no crea otra. Solo creadores.
  if (request.method === 'PATCH' && partes[1] && !partes[2]) {
    exigirEditor(await dispositivoActual(request, env));
    const { titulo, tonalidad, tempo, imagen } = leerDatos(await leerJson(request));
    const otra = await env.DB.prepare('SELECT id FROM canciones_extra WHERE clave = ? AND id != ?').bind(claveTitulo(titulo), partes[1]).first();
    if (otra) throw new ErrorApi(409, 'Ya hay otra alabanza guardada con ese título.');
    const r = await env.DB.prepare(`UPDATE canciones_extra SET clave = ?, titulo = ?, tonalidad = ?, tempo = ?, imagen = ?, actualizado = ? WHERE id = ?`)
      .bind(claveTitulo(titulo), titulo, tonalidad, tempo, imagen, ahora(), partes[1]).run();
    if (!r.meta.changes) throw new ErrorApi(404, 'Esa alabanza ya no está.');
    return json(await env.DB.prepare(`SELECT ${CAMPOS} FROM canciones_extra WHERE id = ?`).bind(partes[1]).first());
  }
  // (1.18.2) Eliminarla de la lista (las minutas que la tienen guardan su propia copia y no cambian).
  if (request.method === 'DELETE' && partes[1] && !partes[2]) {
    exigirEditor(await dispositivoActual(request, env));
    await env.DB.prepare('DELETE FROM canciones_extra WHERE id = ?').bind(partes[1]).run();
    return json({ ok: true });
  }
  throw new ErrorApi(404, 'Ruta no encontrada.');
}

export const onRequest: PagesFunction<Env> = async ({ request, env: envBase, params, waitUntil }) => {
  const env: Env = { ...envBase, esperar: p => waitUntil(p) };
  const partes = (Array.isArray(params.ruta) ? params.ruta : [params.ruta]).filter(Boolean) as string[];
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  try {
    switch (partes[0]) {
      case 'minutas': return await rutasMinutas(request, env, partes);
      case 'espacios': return await rutasEspacios(request, env, partes);
      case 'ajustes': return await rutasAjustes(request, env);
      case 'acceso': return await rutasAcceso(request, env, partes, ip);
      case 'admin': return await rutasAdmin(request, env, partes, ip);
      case 'ia': return await rutasIa(request, env, partes);
      case 'pc': return await rutasPc(request, env, partes);
      case 'conector': return await rutasConector(request, env, partes);
      case 'recordatorios': return await rutasRecordatorios(request, env, partes);
      case 'personas': return await rutasPersonas(request, env);
      case 'notificaciones': return await rutasNotificaciones(request, env, partes);
      case 'proyeccion': return await rutasProyeccion(request, env, partes);
      case 'imagenes': return await rutasImagenes(request, env, partes);
      case 'canciones-extra': return await rutasCancionesExtra(request, env, partes);
      case 'salud': return json({ ok: true });
      default: throw new ErrorApi(404, 'Ruta no encontrada.');
    }
  } catch (e) {
    if (e instanceof ErrorApi) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: 'Error del servidor.' }, 500);
  }
};
