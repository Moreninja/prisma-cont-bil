CREATE OR REPLACE FUNCTION public.storage_entity_id(_name text) RETURNS uuid LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
BEGIN
  RETURN split_part(_name, '/', 1)::uuid;
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END $$;

CREATE POLICY "entity files read" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'viewer'));
CREATE POLICY "entity files insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'));
CREATE POLICY "entity files update" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'))
  WITH CHECK (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'));
CREATE POLICY "entity files delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'entity-files' AND public.is_entity_member(public.storage_entity_id(name), 'editor'));