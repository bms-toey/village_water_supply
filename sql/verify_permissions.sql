-- ══════════════════════════════════════════════════════════════
-- ตรวจสิทธิ์ฐานข้อมูล (อ่านอย่างเดียว ไม่แก้ข้อมูล) — SQL Editor → รันทั้งไฟล์
-- ใช้คู่กับ verify_install.sql: ไฟล์นั้นตรวจว่าติดตั้งครบ ไฟล์นี้ตรวจว่าใครเข้าถึงอะไรได้
-- ทุกแถวควรเป็น ✅ ถ้ามี ❌ ให้ดูคอลัมน์ detail
-- ══════════════════════════════════════════════════════════════
WITH rel AS (
  SELECT c.oid, c.relname, c.relkind, c.reloptions
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
), fn AS (
  SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.prosrc
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.prorettype <> 'trigger'::regtype
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
), bad(ord, item, what) AS (
  SELECT 1, 'คนที่ไม่ล็อกอินไม่มีสิทธิ์ในตาราง/view ใดเลย',
         (SELECT string_agg(relname, ', ' ORDER BY relname) FROM rel
          WHERE has_table_privilege('anon', oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'))
  UNION ALL
  SELECT 2, 'ตารางลับอ่าน/เขียนตรงไม่ได้ แม้ล็อกอินแล้ว',
         (SELECT string_agg(relname, ', ' ORDER BY relname) FROM rel
          WHERE relname IN ('profiles', 'member_access', 'notification_outbox', 'portal_login_attempts', 'privacy_requests', 'doc_counters')
            AND has_table_privilege('authenticated', oid, 'SELECT, INSERT, UPDATE, DELETE'))
  UNION ALL
  SELECT 3, 'ฟังก์ชันของ LINE/คิวข้อความ เรียกได้เฉพาะ Edge Function',
         (SELECT string_agg(proname, ', ' ORDER BY proname) FROM fn
          WHERE proname IN ('outbox_claim', 'outbox_complete', 'line_link_member', 'line_unlink', 'line_member_summary')
            AND has_function_privilege('authenticated', oid, 'EXECUTE'))
  UNION ALL
  SELECT 4, 'ไม่มี policy ที่อนุญาตทุกคน (true)',
         (SELECT string_agg(tablename || '.' || policyname, ', ' ORDER BY tablename, policyname) FROM pg_policies
          WHERE schemaname = 'public' AND (qual = 'true' OR with_check = 'true'))
  UNION ALL
  SELECT 5, 'ไม่มี policy ที่ครอบคลุมคนไม่ล็อกอิน (ตาราง + ไฟล์แนบ)',
         (SELECT string_agg(schemaname || '.' || tablename || '.' || policyname, ', ' ORDER BY tablename, policyname) FROM pg_policies
          WHERE schemaname IN ('public', 'storage') AND roles && ARRAY['anon', 'public']::name[])
  UNION ALL
  SELECT 6, 'view เคารพ RLS ของผู้เรียก (security_invoker)',
         (SELECT string_agg(relname, ', ' ORDER BY relname) FROM rel
          WHERE relkind = 'v' AND has_table_privilege('authenticated', oid, 'SELECT')
            AND NOT COALESCE(reloptions && ARRAY['security_invoker=true', 'security_invoker=on', 'security_invoker=1'], false))
  UNION ALL
  SELECT 7, 'ฟังก์ชันที่ข้าม RLS ตรวจบทบาทเองทุกตัว',
         (SELECT string_agg(proname, ', ' ORDER BY proname) FROM fn
          WHERE prosecdef AND has_function_privilege('authenticated', oid, 'EXECUTE')
            AND proname NOT IN ('verify_login', 'member_login')
            AND prosrc !~ '(staff_role|require_|jwt_|auth\.uid)')
  UNION ALL
  SELECT 8, 'ฟังก์ชันที่ข้าม RLS กำหนด search_path แล้ว',
         (SELECT string_agg(proname, ', ' ORDER BY proname) FROM fn
          WHERE prosecdef AND NOT EXISTS (SELECT 1 FROM unnest(proconfig) c WHERE c LIKE 'search_path=%'))
  UNION ALL
  SELECT 9, 'คนจดมิเตอร์แก้ข้อมูลการผลิตน้ำ/คุณภาพน้ำตรงไม่ได้',
         (SELECT string_agg(tablename || '.' || policyname, ', ' ORDER BY tablename, policyname) FROM pg_policies
          WHERE schemaname = 'public' AND tablename IN ('water_production', 'water_quality')
            AND cmd IN ('INSERT', 'UPDATE', 'ALL') AND COALESCE(with_check, qual, '') !~ 'super_admin')
)
SELECT CASE WHEN what IS NULL THEN '✅' ELSE '❌' END AS status, item, COALESCE(what, '') AS detail
FROM bad ORDER BY ord;
