-- =====================================================================
-- Origen de las conversaciones: de cual anuncio salio cada lead.
--
-- POR QUE ESTO ES URGENTE: Meta manda el objeto "referral" UNA SOLA VEZ,
-- en el mensaje que abre la conversacion. Hoy el codigo lo lee, lo mete en
-- el prompt y lo escribe en el log. No lo guarda en ningun lado. El log de
-- Railway rota, asi que a los pocos dias ese dato ya no existe.
--
-- Eso significa que no se puede reconstruir despues. Los numeros de Meta si
-- se pueden bajar cuando sea (Meta guarda 37 meses). El puente entre un
-- anuncio y una conversacion solo pasa por aqui, y solo pasa una vez.
--
-- Hay que correr esto ANTES de que los conjuntos nuevos apunten al 310.
-- Si no, los leads del primer dia entran sin origen y no hay vuelta atras.
--
-- Correr en el editor SQL de Supabase.
-- =====================================================================

-- 1. Registro append-only: una fila por cada conversacion que nacio de un
--    anuncio o de una publicacion. Append-only a proposito: si la misma
--    persona vuelve a entrar por otro anuncio tres meses despues, eso es un
--    toque nuevo y cuenta aparte. Sobrescribir perderia uno de los dos.
CREATE TABLE IF NOT EXISTS wa_origenes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  chat_id     UUID NOT NULL REFERENCES wa_chats(id) ON DELETE CASCADE,
  telefono    TEXT NOT NULL,
  tipo        TEXT NOT NULL CHECK (tipo IN ('ad','post')),
  anuncio_id  TEXT,                   -- source_id de Meta: se une con pauta_meta_diaria.anuncio_id
  titular     TEXT,
  cuerpo      TEXT,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wa_origenes_anuncio ON wa_origenes (company_id, anuncio_id, ts);
CREATE INDEX IF NOT EXISTS idx_wa_origenes_chat    ON wa_origenes (chat_id);

-- 2. En el chat se deja el PRIMER origen, el de adquisicion. Sirve para que
--    la bandeja pueda mostrar "viene de pauta" sin tener que ir a buscar.
--    El historico completo vive en wa_origenes.
ALTER TABLE wa_chats ADD COLUMN IF NOT EXISTS origen_tipo    TEXT;
ALTER TABLE wa_chats ADD COLUMN IF NOT EXISTS origen_anuncio TEXT;
ALTER TABLE wa_chats ADD COLUMN IF NOT EXISTS origen_titular TEXT;
ALTER TABLE wa_chats ADD COLUMN IF NOT EXISTS origen_en      TIMESTAMPTZ;

-- 3. Seguridad igual que el resto: el backend entra con la llave de servicio,
--    la politica blinda el acceso directo desde el navegador.
ALTER TABLE wa_origenes ENABLE ROW LEVEL SECURITY;
