// Conexión con la API (/api, Cloudflare Pages Functions).
// Cada celular tiene una llave secreta propia, creada al azar y guardada solo en este dispositivo.
// La persona nunca la ve; el servidor solo guarda su huella (SHA-256).

const LLAVE_KEY = 'himnario_llave_dispositivo';

function crearLlave(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// (1.34.3, Josué 04-12-2026) A Eliezer y a Uriel el celular les borró los datos guardados de la app (Android libera
// espacio) y con eso la llave: quedaron sin su nombre. Ahora la llave tiene COPIA en una cookie (esa limpieza no
// borra cookies) y se pide almacenamiento persistente; si falta en un lado se restaura desde el otro.
const COOKIE = 'himnario_llave';
const VALIDA = /^[A-Za-z0-9_-]{40,100}$/;

function leerCookie(): string | null {
  try {
    const m = document.cookie.match(/(?:^|;\s*)himnario_llave=([A-Za-z0-9_-]{40,100})/);
    return m ? m[1] : null;
  } catch { return null; }
}

function guardarCookie(llave: string) {
  try {
    const segura = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${COOKIE}=${llave}; Max-Age=34560000; Path=/; SameSite=Lax${segura}`; // 400 días, se renueva al abrir
  } catch { /* nada */ }
}

let llaveMemoria: string | null = null;
let cookieRenovada = false;

export function llaveDispositivo(): string {
  if (llaveMemoria) return llaveMemoria;
  let llave: string | null = null;
  try { llave = localStorage.getItem(LLAVE_KEY); } catch { /* sin localStorage */ }
  if (!llave || !VALIDA.test(llave)) llave = leerCookie();
  if (!llave) llave = crearLlave();
  try { if (localStorage.getItem(LLAVE_KEY) !== llave) localStorage.setItem(LLAVE_KEY, llave); } catch { /* nada */ }
  if (!cookieRenovada || leerCookie() !== llave) { guardarCookie(llave); cookieRenovada = true; }
  llaveMemoria = llave;
  return llave;
}

/** Pide que el navegador no borre los datos de la app al liberar espacio (Chrome lo concede a la app instalada). */
export function protegerDatos() {
  try { navigator.storage?.persist?.().catch(() => {}); } catch { /* nada */ }
  llaveDispositivo();
}

export class ErrorDeRed extends Error {}

export async function api<T = any>(ruta: string, opciones: { metodo?: string; datos?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/${ruta}`, {
      method: opciones.metodo || 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${llaveDispositivo()}`,
      },
      body: opciones.datos !== undefined ? JSON.stringify(opciones.datos) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new ErrorDeRed('Sin conexión a internet.');
  }
  const datos = await res.json().catch(() => null);
  if (!res.ok) throw new Error(datos?.error || `Error ${res.status}`);
  return datos as T;
}
