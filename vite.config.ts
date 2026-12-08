import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { readFileSync, readdirSync } from "fs";
import { createHash } from "crypto";
import { VitePWA, type ManifestOptions } from "vite-plugin-pwa";
import { COLORES_TEMA, FONDOS, archivoManifiesto } from "./src/lib/colores";

// Manifiesto de la app instalable. La pantalla de apertura de Android la arma el celular con
// background_color + ícono, y solo admite UN color: por eso hay dos manifiestos (claro y oscuro)
// y la app enlaza el que corresponde al tema elegido (ver index.html y src/hooks/useTheme.ts).
const manifiesto: Partial<ManifestOptions> = {
  id: "/",
  name: "Himnario NC",
  short_name: "Himnario NC",
  description: "Himnario NC — himnos y minutas, también sin internet",
  lang: "es",
  start_url: "/",
  scope: "/",
  display: "standalone",
  orientation: "any", // se puede girar solo en el himno abierto y el lector (ver src/hooks/useHorizontal.ts)
  background_color: "#ffffff",
  theme_color: "#ffffff",
  icons: [
    { src: "/icono-v5-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icono-v5-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    // Versión con margen para los Android que recortan el ícono en círculo u otra forma.
    { src: "/icono-v5-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

/** Genera manifest-oscuro.webmanifest (fondo oscuro) y, desde 1.8.0, uno por cada color en claro y en oscuro
 *  (manifest-rosa.webmanifest, manifest-rosa-oscuro.webmanifest…): la apertura de Android usa ese fondo. */
const manifiestoOscuro = (): Plugin => ({
  name: "manifiesto-oscuro",
  apply: "build",
  generateBundle() {
    for (const color of COLORES_TEMA) {
      for (const oscuro of [false, true]) {
        const archivo = archivoManifiesto(color, oscuro);
        if (archivo === "manifest.webmanifest") continue; // lo genera vite-plugin-pwa
        const fondo = FONDOS[color][oscuro ? "oscuro" : "claro"];
        this.emitFile({ type: "asset", fileName: archivo, source: JSON.stringify({ ...manifiesto, background_color: fondo, theme_color: fondo }) });
      }
    }
  },
});

// (1.31.4) Huella de cada imagen NÍTIDA (zoom): va en la dirección (?v=) para que el celular baje la nueva cuando cambia.
// Sin esto quedaba la vieja guardada para siempre (CacheFirst) y al ampliar se veía doble (Josué, 163 Él es).
function huellasNitidas() {
  const m: Record<string, string> = {};
  for (const c of ["himnos-hd", "himnos-compa-hd"]) for (const t of ["claro", "oscuro"]) {
    const dir = path.resolve(__dirname, "public", c, t);
    let archivos: string[] = [];
    try { archivos = readdirSync(dir); } catch { continue; }
    for (const f of archivos) if (f.endsWith(".webp"))
      m[`${c}/${t}/${f}`] = createHash("md5").update(readFileSync(path.join(dir, f))).digest("hex").slice(0, 8);
  }
  return m;
}

// 07-12-2026 (C5): Chrome/WebView antiguos (Chrome 74 = Android 10 de fábrica) no entienden ?. ni ?? → la app quedaba EN BLANCO.
// Se baja la sintaxis a Chrome 61 (src/viejos.ts agrega las funciones que faltan). Probar con herramientas/android/chrome_viejo.py.
const VIEJOS = ["chrome61", "safari12", "firefox60", "edge79"];

// 08-12-2026 (C5): sonner (avisos) mete su CSS por JS en un <style>, así que postcss_viejos.js no lo ve.
// Su "inset:0" (Chrome 87+) se cambia por los 4 lados, que entiende todo navegador (mismo resultado).
function sonnerViejos(): Plugin {
  return {
    name: "sonner-viejos",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]node_modules[\\/]sonner[\\/]/.test(id) || !code.includes("inset:0")) return null;
      return { code: code.split("inset:0;").join("top:0;right:0;bottom:0;left:0;"), map: null };
    },
  };
}

export default defineConfig({
  build: { target: VIEJOS, cssTarget: VIEJOS },
  server: {
    host: "0.0.0.0",
    port: 5000,
    proxy: {
      // En desarrollo, las llamadas /api van al Worker local (wrangler dev)
      "/api": { target: "http://localhost:8787", changeOrigin: true },
    },
  },
  define: {
    // Número de versión de package.json ("version"): subirlo en cada publicación
    // (1.0.1, 1.0.2… arreglos; 1.1.0, 1.2.0… funciones nuevas). Se muestra al final de Ajustes.
    __HUELLAS_NITIDAS__: JSON.stringify(huellasNitidas()),
    __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")).version),
  },
  plugins: [
    react(),
    sonnerViejos(),
    manifiestoOscuro(),
    // (1.19.18, Josué) El script de la app "bloquea el dibujo": el navegador no pinta la página vacía mientras carga
    // (al recargar se seguía viendo un instante solo el fondo). Ver src/main.tsx.
    {
      name: "script-bloquea-dibujo",
      transformIndexHtml: (html: string) => html.replace(/<script type="module"( crossorigin)? src=/g, '<script type="module" blocking="render"$1 src='),
    },
    VitePWA({
      // (1.33.8) Cuando se publica una versión nueva, el celular la descarga en silencio y la ACTIVA SOLA (aunque la app
      // esté cerrada o congelada): la próxima apertura ya es la nueva. Si la app está abierta, la pantalla se refresca
      // solo en un momento sin uso; nunca mientras se usa (ver src/main.tsx). Antes quedaba "en espera" y no llegaba.
      registerType: "autoUpdate",
      injectRegister: false,
      // Íconos con versión en el nombre (scripts/iconos/generar.mjs): así nadie ve uno viejo guardado.
      includeAssets: ["icono-v5-64.png", "icono-v5-apple-180.png"],
      manifest: manifiesto,
      workbox: {
        // Todo queda guardado en el celular al instalar: la app y las 326 imágenes de los himnos.
        // (también el PDF del himnario, para poder descargarlo sin internet)
        globPatterns: ["**/*.{js,css,html,png,svg,woff2,webp,pdf}"],
        // Las pantallas de apertura de iPhone las pide el sistema al instalar; no hace falta guardarlas.
        globIgnores: ["apertura/**", "himnos-hd/**", "himnos-compa-hd/**"],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        navigateFallback: "/index.html",
        // 1.33.9: el archivo de la app Android (assetlinks) y el APK se piden al servidor, nunca index.html.
        navigateFallbackDenylist: [/^\/api\//, /^\/\.well-known\//, /\.apk$/],
        // Notificaciones (1.11.0): el service worker carga public/sw-push.js (push, tocar, "Marcar como vista").
        importScripts: ["sw-push.js"],
        runtimeCaching: [
          // Imágenes subidas (canciones fuera del himnario, 1.13.0): no cambian nunca; se guardan para verlas sin internet.
          { urlPattern: ({ url }) => url.pathname.startsWith("/api/imagenes/"), handler: "CacheFirst",
            options: { cacheName: "imagenes-subidas", expiration: { maxEntries: 300 } } },
          // Himnos NÍTIDOS para el zoom (1.17.2): no se bajan al instalar; se guardan la primera vez que se amplía cada uno.
          { urlPattern: ({ url }) => url.pathname.startsWith("/himnos-hd/"), handler: "CacheFirst",
            options: { cacheName: "himnos-hd", expiration: { maxEntries: 400 } } },
          // Nítidas del modo Compañerismo: igual que las anteriores.
          { urlPattern: ({ url }) => url.pathname.startsWith("/himnos-compa-hd/"), handler: "CacheFirst",
            options: { cacheName: "himnos-compa-hd", expiration: { maxEntries: 60 } } },
          { urlPattern: ({ url }) => url.pathname.startsWith("/api/"), handler: "NetworkOnly" },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
