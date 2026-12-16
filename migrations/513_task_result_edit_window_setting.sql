-- DEC-023 D8: admin-set window for correcting a recorded result.
-- Default two days (48 hours). For an office result it starts at recording
-- (DEC-027 §3); edits never extend it.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.
INSERT INTO public.system_settings (key, value, value_type, category, description)
VALUES ('task_result_edit_window_hours', '48', 'integer', 'visits',
        'مهلة تصحيح نتيجة المهمة بالساعات (الافتراضي يومان)، تبدأ من أول اكتمال للزيارة أو من تسجيل نتيجة المكتب')
ON CONFLICT (key) DO NOTHING;
