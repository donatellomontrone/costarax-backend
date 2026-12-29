-- Document uploads now pass through /api/upload/access-request-doc, which
-- validates a request-scoped token, file type, size, and document count.
-- Direct client writes would bypass those checks.

REVOKE INSERT ON TABLE public.access_request_documents FROM anon, authenticated;
DROP POLICY IF EXISTS "ard_public_insert" ON public.access_request_documents;

-- A restrictive policy also blocks direct Storage uploads if an older,
-- broader permissive INSERT policy remains on storage.objects. The service
-- role used by the validated API bypasses RLS.
DROP POLICY IF EXISTS "access_request_docs_server_upload_only" ON storage.objects;
CREATE POLICY "access_request_docs_server_upload_only" ON storage.objects
  AS RESTRICTIVE FOR INSERT TO anon, authenticated
  WITH CHECK (bucket_id <> 'access-request-docs');
