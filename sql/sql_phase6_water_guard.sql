-- ══════════════════════════════════════════════════════════════
-- Phase 6 — ข้อมูลการผลิตน้ำ / คุณภาพน้ำ แก้ได้เฉพาะผู้ดูแล
-- (รันหลัง sql_phase5_security.sql — และรันซ้ำทุกครั้งที่รัน sql_secure_auth.sql ซ้ำ)
--
--   เดิม: เจ้าหน้าที่ทุกบทบาท (รวมคนจดมิเตอร์) เพิ่ม/แก้ 2 ตารางนี้ได้ ถ้ายิง API ตรง
--   ใหม่: อ่านได้ทุกบทบาทเหมือนเดิม, เพิ่ม/แก้ได้เฉพาะ super_admin และ village_admin
--         (ตรงกับสิทธิ์ของ save_water_production ที่หน้าเว็บใช้ — หน้าเว็บทำงานเหมือนเดิม)
--
--   เพิ่มเติม: ฟังก์ชันรุ่นเก่า auth_role / auth_village / auth_village_id ข้าม RLS ได้แต่ยังไม่ล็อก
--         search_path → กำหนดให้หาตารางจาก public เท่านั้น (ผลลัพธ์ของฟังก์ชันเหมือนเดิม)
--
-- ไม่แตะข้อมูลในตาราง รันซ้ำได้ — SQL Editor → รันทั้งไฟล์ (transaction เดียว)
-- ตรวจผล: รัน verify_permissions.sql
-- ══════════════════════════════════════════════════════════════

BEGIN;

DO $$
DECLARE
  t TEXT;
  c_admin CONSTANT TEXT := '(SELECT app_private.staff_role()) IN (''super_admin'', ''village_admin'')';
BEGIN
  FOREACH t IN ARRAY ARRAY['water_production', 'water_quality'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS staff_insert ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS staff_update ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS admin_insert ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS admin_update ON public.%I', t);
    EXECUTE format('CREATE POLICY admin_insert ON public.%I FOR INSERT TO authenticated WITH CHECK (%s)', t, c_admin);
    EXECUTE format('CREATE POLICY admin_update ON public.%I FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s)', t, c_admin, c_admin);
  END LOOP;
END $$;

DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
      AND p.proname IN ('auth_role', 'auth_village', 'auth_village_id')
      AND NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', r.sig);
  END LOOP;
END $$;

COMMIT;
