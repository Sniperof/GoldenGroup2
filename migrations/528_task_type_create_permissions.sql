-- 528_task_type_create_permissions.sql
--
-- DEC-032: a create key per task type, required together with the path's
-- general key, and a key for opening an emergency ticket.
--
--   1) tasks.create.<task_type> for every ACTIVE type in task_type_config
--      (scopes GLOBAL / BRANCH / ASSIGNED). A type activated later adds its
--      key in the migration that activates it.
--   2) emergency_tickets.create (GLOBAL / BRANCH).
--   3) Grants, so no role loses what it can create today (D6):
--        open_tasks.edit              → every type key
--        tasks.periodic.create_manual → tasks.create.periodic_maintenance (D3)
--        telemarketing.calls.create   → the four appointment-desk types
--        contract_gifts.create_delivery_task → tasks.create.gift_delivery
--      Each role gets one grant per key, at the widest scope among its
--      sources (GLOBAL > BRANCH > ASSIGNED), clipped to the key's scopes.
--      emergency_tickets.create → SYSTEM_ADMIN only (D5).
--   4) Removes tasks.periodic.create_manual (replaced, D3) and tasks.create
--      (never checked by any route, D4). Their grants go with them (FK cascade).

BEGIN;

-- ── 1) Type keys ───────────────────────────────────────────────────────────
INSERT INTO public.permissions
  (key, module, sub_module, action, display_name, display_order, allowed_scopes)
SELECT 'tasks.create.' || ttc.task_type,
       'tasks',
       'task_creation',
       'create',
       'إنشاء مهمة: ' || ttc.arabic_label,
       240 + ROW_NUMBER() OVER (ORDER BY ttc.display_order, ttc.task_type),
       ARRAY['GLOBAL', 'BRANCH', 'ASSIGNED']
  FROM public.task_type_config ttc
 WHERE ttc.is_active = TRUE
ON CONFLICT (key) DO UPDATE
SET module = EXCLUDED.module,
    sub_module = EXCLUDED.sub_module,
    action = EXCLUDED.action,
    display_name = EXCLUDED.display_name,
    display_order = EXCLUDED.display_order,
    allowed_scopes = EXCLUDED.allowed_scopes;

-- ── 2) Emergency ticket key ────────────────────────────────────────────────
INSERT INTO public.permissions
  (key, module, sub_module, action, display_name, display_order, allowed_scopes)
VALUES
  ('emergency_tickets.create', 'tasks', 'task_creation', 'create',
   'فتح بلاغ طوارئ', 239, ARRAY['GLOBAL', 'BRANCH'])
ON CONFLICT (key) DO UPDATE
SET module = EXCLUDED.module,
    sub_module = EXCLUDED.sub_module,
    action = EXCLUDED.action,
    display_name = EXCLUDED.display_name,
    display_order = EXCLUDED.display_order,
    allowed_scopes = EXCLUDED.allowed_scopes;

-- ── 3) Grants ──────────────────────────────────────────────────────────────
WITH sources AS (
  -- open_tasks.edit → every type key
  SELECT g.role_id, target.id AS permission_id, g.scope_type
    FROM public.role_permission_grants g
    JOIN public.permissions source ON source.id = g.permission_id
                                  AND source.key = 'open_tasks.edit'
    JOIN public.permissions target ON target.key LIKE 'tasks.create.%'
  UNION ALL
  -- old manual-periodic key → its type key
  SELECT g.role_id, target.id, g.scope_type
    FROM public.role_permission_grants g
    JOIN public.permissions source ON source.id = g.permission_id
                                  AND source.key = 'tasks.periodic.create_manual'
    JOIN public.permissions target ON target.key = 'tasks.create.periodic_maintenance'
  UNION ALL
  -- appointment desk → the types it creates (TELEMARKETING_SERVICE_REQUEST_TASK_TYPES)
  SELECT g.role_id, target.id, g.scope_type
    FROM public.role_permission_grants g
    JOIN public.permissions source ON source.id = g.permission_id
                                  AND source.key = 'telemarketing.calls.create'
    JOIN public.permissions target ON target.key IN (
           'tasks.create.device_demo',
           'tasks.create.golden_warranty_offer',
           'tasks.create.emergency_maintenance',
           'tasks.create.periodic_maintenance')
  UNION ALL
  -- gift record → gift delivery task
  SELECT g.role_id, target.id, g.scope_type
    FROM public.role_permission_grants g
    JOIN public.permissions source ON source.id = g.permission_id
                                  AND source.key = 'contract_gifts.create_delivery_task'
    JOIN public.permissions target ON target.key = 'tasks.create.gift_delivery'
),
allowed AS (
  SELECT s.role_id, s.permission_id, s.scope_type
    FROM sources s
    JOIN public.permissions p ON p.id = s.permission_id
   WHERE s.scope_type = ANY (p.allowed_scopes)
)
INSERT INTO public.role_permission_grants (role_id, permission_id, scope_type)
SELECT DISTINCT ON (role_id, permission_id) role_id, permission_id, scope_type
  FROM allowed
 ORDER BY role_id, permission_id,
          CASE scope_type WHEN 'GLOBAL' THEN 1 WHEN 'BRANCH' THEN 2 ELSE 3 END
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO public.role_permission_grants (role_id, permission_id, scope_type)
SELECT r.id, p.id, 'GLOBAL'
  FROM public.roles r
  JOIN public.permissions p ON p.key = 'emergency_tickets.create'
 WHERE r.name = 'SYSTEM_ADMIN'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ── 4) Retired keys ────────────────────────────────────────────────────────
DELETE FROM public.permissions
 WHERE key IN ('tasks.periodic.create_manual', 'tasks.create');

COMMIT;
