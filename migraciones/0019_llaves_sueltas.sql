-- (1.34.3, Josué 04-12-2026) RECUPERAR PERFILES: a Eliezer y a Uriel el celular les borró los datos guardados de la app
-- (Android libera espacio) y con eso la llave del equipo: la app quedó sin su nombre aunque su cuenta seguía aquí.
-- llaves_sueltas = equipos que abren la app con una llave que no es de nadie (para volver a unirlos a su perfil con el
-- conector, sin que la persona escriba nada). ultimo_uso/ultima_ip/ua = cuándo y desde dónde se vio cada perfil.
CREATE TABLE IF NOT EXISTS llaves_sueltas (
  llave_hash TEXT PRIMARY KEY,
  primera    TEXT NOT NULL,
  ultima     TEXT NOT NULL,
  veces      INTEGER NOT NULL DEFAULT 1,
  ip         TEXT,
  ua         TEXT,
  modelo     TEXT
);
ALTER TABLE dispositivos ADD COLUMN ultimo_uso TEXT;
ALTER TABLE dispositivos ADD COLUMN ultima_ip TEXT;
ALTER TABLE dispositivos ADD COLUMN ua TEXT;
ALTER TABLE dispositivos ADD COLUMN modelo TEXT;
