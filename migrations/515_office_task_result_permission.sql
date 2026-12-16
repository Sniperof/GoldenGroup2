-- DEC-027 D6: office results for every office-allowed task except collection
-- (HQ device delivery first). BRANCH scope only; no default grants.
INSERT INTO public.permissions
  (key, module, sub_module, action, display_name, display_order, allowed_scopes)
VALUES ('tasks.results.record_office', 'tasks', 'results', 'record_office',
        'تسجيل نتيجة من المكتب', 321, ARRAY['BRANCH'])
ON CONFLICT (key) DO UPDATE SET allowed_scopes = EXCLUDED.allowed_scopes;
