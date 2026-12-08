// 08-12-2026 (Cuenta 1): CSS de reserva para Chrome antiguo (Chrome 74 = Android 10 de fábrica; dvh recién en Chrome 108).
// Antes de cada declaración moderna agrega una que el Chrome viejo entiende; los navegadores nuevos usan la última
// (la original), así que para ellos NO cambia nada. Cubre:
//   dvh/svh/lvh (Chrome 108) -> vh · min()/max()/clamp() (Chrome 79) -> un valor fijo · overflow:clip (Chrome 90) -> hidden
//   inset de 1-4 valores (Chrome 87) -> top/right/bottom/left · aspect-ratio (Chrome 88) -> @supports con ::before de relleno.
// Copia idéntica en App Himnario 2026\himnario-2026\scripts y App Estudios Mauri\app\scripts. Revisor: herramientas\android\css_viejo_check.py
const VP = /(\d*\.?\d+)(d|s|l)(vh|vw|vmin|vmax)\b/g;
const FUNC = /(^|[^a-z-])(min|max|clamp)\(/i;

function argumentos(s) { // separa por comas de primer nivel
  const out = []; let n = 0, ini = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') n++; else if (s[i] === ')') n--;
    else if (s[i] === ',' && n === 0) { out.push(s.slice(ini, i).trim()); ini = i + 1; }
  }
  out.push(s.slice(ini).trim()); return out;
}
const relativo = a => /%|vh|vw|vmin|vmax/.test(a);
function sinFunciones(v) {
  for (let vuelta = 0; vuelta < 20; vuelta++) {
    const m = FUNC.exec(v); if (!m) return v;
    const ini = m.index + m[1].length, abre = ini + m[2].length;
    let n = 0, fin = -1;
    for (let i = abre; i < v.length; i++) { if (v[i] === '(') n++; else if (v[i] === ')') { n--; if (n === 0) { fin = i; break; } } }
    if (fin < 0) return v;
    const args = argumentos(v.slice(abre + 1, fin)), f = m[2].toLowerCase();
    let elegido;
    if (f === 'clamp') elegido = args[1] ?? args[0];
    else if (f === 'min') elegido = args.find(relativo) ?? args[args.length - 1];   // el tope que se adapta a pantallas chicas
    else elegido = args.find(a => !relativo(a) && !/env\(|var\(/.test(a)) ?? args.find(a => !relativo(a)) ?? args[0]; // max(): el mínimo fijo
    v = v.slice(0, ini) + elegido + v.slice(fin + 1);
  }
  return v;
}

export default function postcssViejos() {
  return {
    postcssPlugin: 'postcss-viejos',
    Declaration(decl) {
      if (decl.prop.startsWith('--') || decl.__viejo) return;
      const p = decl.prop.toLowerCase(), v = decl.value;
      const antes = [];
      if (/^overflow(-x|-y)?$/.test(p) && v.trim() === 'clip') antes.push(['', 'hidden']);
      if (p === 'inset') {
        const a = v.trim().split(/\s+/);
        if (a.length >= 1 && a.length <= 4 && !FUNC.test(v)) {
          const [t, r = t, b = t, l = r] = a;
          for (const [q, x] of [['top', t], ['right', r], ['bottom', b], ['left', l]]) antes.push([q, x]);
        }
      }
      if (FUNC.test(v) || VP.test(v)) {
        VP.lastIndex = 0;
        const simple = sinFunciones(v).replace(VP, '$1$3');
        const conVh = v.replace(VP, '$1$3');
        if (simple !== v) antes.push(['', simple]);
        if (conVh !== v && conVh !== simple) antes.push(['', conVh]);
      }
      VP.lastIndex = 0;
      for (const [q, x] of antes) { const c = decl.clone({ prop: q || decl.prop, value: x }); c.__viejo = true; decl.before(c); }
      if (p === 'aspect-ratio' && decl.parent && decl.parent.type === 'rule') {
        const m = /^\s*(\d*\.?\d+)\s*(?:\/\s*(\d*\.?\d+))?\s*$/.exec(v);
        const regla = decl.parent;
        const sels = regla.selectors.filter(s => !/(^|[\s>+~])(img|video|canvas|iframe)\s*$/i.test(s) && !/::?(before|after)/.test(s));
        if (m && sels.length && !regla.__viejoAR) {
          regla.__viejoAR = true;
          const pct = (100 * Number(m[2] ?? 1) / Number(m[1])).toFixed(4).replace(/\.?0+$/, '');
          let raiz = regla; while (raiz.parent && raiz.parent.type !== 'root') raiz = raiz.parent;
          const txt = `@supports not (aspect-ratio: 1 / 1) { ${sels.map(s => s + '::before').join(',')} { content: ""; float: left; padding-top: ${pct}%; } `
                    + `${sels.map(s => s + '::after').join(',')} { content: ""; display: block; clear: both; } }`;
          raiz.after(txt);
        }
      }
    },
  };
}
postcssViejos.postcss = true;
