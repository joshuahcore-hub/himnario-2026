-- (1.34.0, Josué 26-11-2026) CONECTOR INTERNO del himnario: ajustes que Claude le pone a un equipo desde el PC
-- (hoy el tema claro/oscuro), sin tocar la pantalla del celular. El equipo los aplica al abrir la app y avisa que los aplicó.
-- ajustes_remotos = JSON {"tema":"dark"|"light","n":<marca>}; ajustes_vistos = última marca que el equipo aplicó.
ALTER TABLE dispositivos ADD COLUMN ajustes_remotos TEXT;
ALTER TABLE dispositivos ADD COLUMN ajustes_vistos INTEGER;
