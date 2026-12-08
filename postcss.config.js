import viejos from "./scripts/postcss_viejos.js";

export default {
  plugins: [
    // tailwind y autoprefixer como siempre; después, reservas para Chrome antiguo (08-12-2026, ver scripts/postcss_viejos.js)
    (await import("tailwindcss")).default(),
    (await import("autoprefixer")).default(),
    viejos(),
  ],
};
