-- DEC-027: office collection in an assigned, selected branch. No default grants.
INSERT INTO public.permissions
  (key, module, sub_module, action, display_name, display_order, allowed_scopes)
VALUES ('collections.record_office', 'tasks', 'collections', 'record_office',
        'تسجيل تحصيل من المكتب', 216, ARRAY['BRANCH'])
ON CONFLICT (key) DO UPDATE SET allowed_scopes = EXCLUDED.allowed_scopes;
