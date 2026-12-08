// 08-12-2026 (C5): revisa el CSS compilado para Chrome antiguo con herramientas/android/css_viejo_check.py.
// En el PC de Josué corta el build si queda algo sin reserva. En Cloudflare (sin esa carpeta ni Python) se salta
// sin romper la publicación; ahí lo vigila vigilar_apps.py sobre lo publicado.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const revisor = "../../herramientas/android/css_viejo_check.py";
if (!existsSync(revisor)) {
  console.log("css_check: revisor no disponible aquí, se salta");
  process.exit(0);
}
for (const py of ["python", "python3", "py"]) {
  const r = spawnSync(py, [revisor, "dist"], { stdio: "inherit" });
  if (r.error) continue;
  process.exit(r.status ?? 1);
}
console.log("css_check: sin Python, se salta");
