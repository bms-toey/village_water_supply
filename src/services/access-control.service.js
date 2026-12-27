// ─── Frontend Role-Based Access Control ──────────────────────
// ควบคุมการมองเห็นและกันการเรียก action จาก UI ตาม role ที่ login
// สิทธิ์จริงต้องบังคับซ้ำที่ฐานข้อมูลด้วย RLS / trigger / RPC เสมอ
import { toast } from '../utils/dom.util.js';

export const roleDescriptions = Object.freeze({
  super_admin:   'เข้าถึงและจัดการได้ทุกส่วน รวมถึงผู้ใช้และสิทธิ์',
  village_admin: 'ดูแลสมาชิก บิล การเงิน งานภาคสนาม และตั้งค่าระบบ (ยกเว้นจัดการผู้ใช้)',
  finance:       'ดูแลสมาชิก บิล รับชำระ อนุมัติรายการ ลูกหนี้ และรายงานการเงิน',
  meter_reader:  'จดมิเตอร์ รับชำระ และแก้ไขเฉพาะพิกัดหรือข้อมูลมิเตอร์',
});

const ROLE_PERMISSIONS = Object.freeze({
  super_admin: new Set(['*']),
  village_admin: new Set([
    'app.access', 'member.view', 'member.create', 'member.edit.full', 'member.delete',
    'meter.record', 'billing.manage', 'payment.create', 'payment.review',
    'debtor.manage', 'maintenance.manage', 'report.view', 'report.export',
    'portal.search', 'portal.manage', 'settings.manage', 'backup.export', 'audit.view',
  ]),
  finance: new Set([
    'app.access', 'member.view', 'member.create', 'member.edit.full',
    'meter.record', 'billing.manage', 'payment.create', 'payment.review',
    'debtor.manage', 'maintenance.manage', 'report.view', 'report.export',
    'portal.search', 'portal.manage',
  ]),
  meter_reader: new Set([
    'app.access', 'member.view', 'member.edit.meter', 'meter.record',
    'payment.create', 'maintenance.manage', 'report.view', 'portal.search',
  ]),
});

const PAGE_PERMISSIONS = Object.freeze({
  settings: 'settings.manage',
  users:    'users.manage',
});

const APP_PAGES = new Set([
  'dashboard', 'members', 'meter', 'maintenance', 'billing', 'payments',
  'debtors', 'reports', 'map', 'settings', 'users', 'portal',
]);

let _activeRole = null;

export function setActiveRole(role) {
  _activeRole = Object.hasOwn(ROLE_PERMISSIONS, role) ? role : null;
}

export function activeRole() {
  return _activeRole;
}

export function can(permission, role = _activeRole) {
  const permissions = ROLE_PERMISSIONS[role];
  return !!permissions && (permissions.has('*') || permissions.has(permission));
}

export function requirePermission(permission, message = 'บัญชีนี้ไม่มีสิทธิ์ดำเนินการ') {
  if (can(permission)) return true;
  toast(message, 'error');
  return false;
}

export function canAccessPage(pageId, role = _activeRole) {
  if (!APP_PAGES.has(pageId) || !can('app.access', role)) return false;
  const permission = PAGE_PERMISSIONS[pageId];
  return !permission || can(permission, role);
}

export function applyRoleAccess(role) {
  setActiveRole(role);
  if (typeof document === 'undefined') return;

  document.body.dataset.userRole = _activeRole || '';
  document.querySelectorAll('[data-page]').forEach(el => {
    const allowed = canAccessPage(el.dataset.page);
    el.hidden = !allowed;
    el.style.display = allowed ? '' : 'none';
    el.setAttribute('aria-hidden', String(!allowed));
  });
  document.querySelectorAll('[data-permission]').forEach(el => {
    const allowed = can(el.dataset.permission);
    el.hidden = !allowed;
    el.style.display = allowed ? '' : 'none';
    el.setAttribute('aria-hidden', String(!allowed));
  });
}
