-- ============================================================
-- 539: «تعديل الزيارات الميدانية» may be given for the user's own team only
-- ============================================================
-- field_visits.edit accepted GLOBAL/BRANCH only (migration 388), so a technician
-- who starts and ends the team's visits could edit any visit of the branch by
-- its number. The API now applies ASSIGNED to this key as «the visit's team
-- includes the user». The scope is only offered here: no role grant is changed.
-- field_visits.view stays GLOBAL/BRANCH; the personal page is my_visits.view.

UPDATE public.permissions
   SET allowed_scopes = ARRAY['GLOBAL', 'BRANCH', 'ASSIGNED']::text[]
 WHERE key = 'field_visits.edit';
