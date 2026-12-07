// 07-12-2026 (C5): celulares con Chrome/WebView ANTIGUO (Chrome 74 abría Unichord, Ark y el Himnario EN BLANCO).
// vite.config.ts baja la sintaxis a Chrome 61 (build.target); aquí se agregan las funciones que esos Chrome no traen.
// Va como PRIMER import de src/main.tsx. Copia común: herramientas\android\viejos_comun.ts (misma en las apps web).
/* eslint-disable */
const def = (o: any, n: string, f: any) => { if (o && !o[n]) Object.defineProperty(o, n, { value: f, writable: true, configurable: true }); };
function at(this: any, i: number) { i = Math.trunc(i) || 0; if (i < 0) i += this.length; return i < 0 || i >= this.length ? undefined : this[i]; }
def(Array.prototype, 'at', at);
def(String.prototype, 'at', at);
def(Array.prototype, 'flat', function (this: any[], d = 1): any[] {
  return d < 1 ? this.slice() : this.reduce((a: any[], x: any) => a.concat(Array.isArray(x) ? (x as any).flat(d - 1) : [x]), []);
});
def(Array.prototype, 'flatMap', function (this: any[], f: any, t?: any) { return (this.map(f, t) as any).flat(1); });
def(Array.prototype, 'findLast', function (this: any[], f: any, t?: any) { for (let i = this.length - 1; i >= 0; i--) if (f.call(t, this[i], i, this)) return this[i]; return undefined; });
def(Array.prototype, 'findLastIndex', function (this: any[], f: any, t?: any) { for (let i = this.length - 1; i >= 0; i--) if (f.call(t, this[i], i, this)) return i; return -1; });
def(Object, 'fromEntries', (it: any) => { const o: any = {}; for (const [k, v] of it) o[k] = v; return o; });
def(Object, 'hasOwn', (o: any, k: any) => Object.prototype.hasOwnProperty.call(o, k));
def(String.prototype, 'replaceAll', function (this: string, a: any, b: any) { return typeof a === 'string' ? this.split(a).join(b) : this.replace(a, b); });
def(String.prototype, 'trimStart', String.prototype.trimLeft);
def(String.prototype, 'trimEnd', String.prototype.trimRight);
def(Promise, 'allSettled', (ps: any) => Promise.all([...ps].map((p: any) => Promise.resolve(p).then((value: any) => ({ status: 'fulfilled', value }), (reason: any) => ({ status: 'rejected', reason })))));
// Blob.arrayBuffer / Blob.text llegaron en Chrome 76 (leer fotos, PowerPoint, proyectos).
if (typeof Blob !== 'undefined') {
  def(Blob.prototype, 'arrayBuffer', function (this: Blob) { return new Response(this).arrayBuffer(); });
  def(Blob.prototype, 'text', function (this: Blob) { return new Response(this).text(); });
}
if (typeof globalThis === 'undefined') (window as any).globalThis = window;
if (typeof queueMicrotask === 'undefined') (window as any).queueMicrotask = (f: () => void) => Promise.resolve().then(f);
if (window.crypto && !(crypto as any).randomUUID && crypto.getRandomValues)
  def(crypto, 'randomUUID', () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c: any) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
export {};
