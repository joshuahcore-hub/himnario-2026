// Prueba del cambio de año (21-12-2026, C5): fecha sin año de la minuta (ventana -60 días / +305). La corre herramientas\prueba_cambio_anio.py.
import { leerMinuta } from '../src/lib/leerMinuta.ts';
const casos: [string, Date, string|null][] = [
  ['Minuta 31/12', new Date(2027,0,2), '2026-12-31'],
  ['Minuta 27-12', new Date(2027,0,5), '2026-12-27'],
  ['Minuta 03/01', new Date(2026,11,28), '2027-01-03'],
  ['Minuta 31/12', new Date(2026,11,21), '2026-12-31'],
  ['Minuta 20/12', new Date(2026,11,21), '2026-12-20'],
  ['Minuta 12/10', new Date(2026,9,5), '2026-10-12'],
  ['Minuta 01/02', new Date(2026,11,21), '2027-02-01'],
  ['Minuta 31/12/2026', new Date(2027,0,2), '2026-12-31'],
  ['Minuta 15/03', new Date(2027,0,10), '2027-03-15'],
  ['Minuta 10/11', new Date(2027,0,10), '2027-11-10'],
];
let mal=0;
for (const [t,h,esp] of casos){ const r=leerMinuta(t,h).fecha; const ok=r===esp; if(!ok)mal++; console.log(ok?'OK ':'MAL',t,h.toISOString().slice(0,10),'->',r,'esperado',esp); }
console.log(mal?`FALLAS ${mal}`:'TODO BIEN'); process.exit(mal?1:0);
