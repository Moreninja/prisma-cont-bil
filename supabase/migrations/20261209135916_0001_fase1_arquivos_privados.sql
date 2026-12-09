/*
# Fase 1 — Armazenamento privado de arquivos por entidade

1. Resumo
   - Cria as políticas de acesso ao bucket privado `entity-files`: cada usuário só lê
     e grava arquivos em pastas da sua própria entidade (primeiro segmento do caminho).

2. Segurança
   - Políticas de SELECT/INSERT/UPDATE/DELETE em storage.objects escopadas em
     `authenticated` via `is_entity_member`.
*/

CREATE OR REPLACE FUNCTION public.storage_entity_id(_name text) RETURNS uuid LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
BEGIN
  RETURN split_part(_name, '/', 1)::uuid;
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END $$;

DROP POLICY IF EXISTS "entity files read" ON storage.objects;
CREATE POLICY "entity files read" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'viewer'));

DROP POLICY IF EXISTS "entity files insert" ON storage.objects;
CREATE POLICY "entity files insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'));

DROP POLICY IF EXISTS "entity files update" ON storage.objects;
CREATE POLICY "entity files update" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'))
  WITH CHECK (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'));

DROP POLICY IF EXISTS "entity files delete" ON storage.objects;
CREATE POLICY "entity files delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'));