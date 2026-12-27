// ─── Authentication Service ────────────────────────────────────
// Login ด้วย email / username / เบอร์โทร ผ่าน RPC verify_login
// ซึ่งคืน JWT ที่ฐานข้อมูลเซ็นเอง → RLS บังคับสิทธิ์ทุก request
// Session อายุ 12 ชม. ต่ออายุอัตโนมัติเมื่อเหลือ < 2 ชม.
// (ดู sql/sql_secure_auth.sql)
// ──────────────────────────────────────────────────────────────
import { _sb, syncRealtimeAuth } from './supabase.service.js';
import { getSession, setSession, clearSession, secondsLeft } from './session.service.js';
import { loadAllFromSupabase } from './data-loader.service.js';
import { loadFromStorage, loadRateConfig, loadMaintenanceFromStorage } from './storage.service.js';
import { syncOverdueStatus } from '../utils/date.util.js';
import { saveToStorage, clearOfflineCache } from './storage.service.js';
import { toast, showConfirm } from '../utils/dom.util.js';
import { roleLabels } from '../config/ui.config.js';
import { applyRoleAccess, canAccessPage, setActiveRole } from './access-control.service.js';

const REFRESH_BEFORE_SEC = 2 * 3600;
const RETRY_SEC          = 5 * 60;
const IDLE_TIMEOUT_MS    = 15 * 60 * 1000;

export let currentUser    = null;
export let currentProfile = null;

/** ผู้ใช้ปัจจุบันมี role ใด role หนึ่งที่ระบุ (ใช้ซ่อน/แสดงปุ่ม — สิทธิ์จริงบังคับที่ server) */
export function hasRole(...roles) {
  return roles.includes(currentProfile?.role);
}

let _refreshTimer = null;
let _idleTimer = null;
let _lastActivityAt = Date.now();
let _idleLocking = false;

function _armIdleLock() {
  clearTimeout(_idleTimer);
  if (!getSession()) return;
  const remaining = IDLE_TIMEOUT_MS - (Date.now() - _lastActivityAt);
  if (remaining <= 0) {
    _lockForInactivity();
    return;
  }
  _idleTimer = setTimeout(_lockForInactivity, remaining);
}

function _noteActivity() {
  if (!getSession()) return;
  _lastActivityAt = Date.now();
  _armIdleLock();
}

async function _lockForInactivity() {
  if (_idleLocking || !getSession()) return;
  _idleLocking = true;
  _showLogin('ระบบถูกล็อกเนื่องจากไม่มีการใช้งาน 15 นาที กรุณาเข้าสู่ระบบใหม่');
  await Promise.race([_sb.rpc('logout_session'), new Promise(r => setTimeout(r, 3000))]).catch(() => {});
  _endSession();
  clearOfflineCache();
  _idleLocking = false;
}

['pointerdown', 'keydown', 'touchstart', 'scroll'].forEach(type => {
  document.addEventListener(type, _noteActivity, { passive: true });
});

// ─── Session lifecycle ────────────────────────────────────────
// ใช้ session ใหม่ (หลัง login / ต่ออายุ / เปลี่ยนรหัสผ่าน)
export function adoptSession(session, remember) {
  const relogin = currentProfile?.id !== session.profile?.id;
  setSession(session, remember);
  currentProfile = session.profile;
  currentUser    = session.profile;
  syncRealtimeAuth();
  _scheduleRefresh();
  _lastActivityAt = Date.now();
  _armIdleLock();
  // ผู้ใช้เปลี่ยน (login ใหม่) → realtime ต้อง subscribe ใหม่ด้วยสิทธิ์ของผู้ใช้คนนี้
  window.dispatchEvent(new CustomEvent('aquaflow:session', { detail: { loggedIn: true, relogin } }));
}

function _scheduleRefresh() {
  clearTimeout(_refreshTimer);
  const left = secondsLeft();
  if (left <= 0) { _expireSession(); return; }
  const wait = Math.max(0, left - REFRESH_BEFORE_SEC);
  _refreshTimer = setTimeout(_refreshNow, wait * 1000);
}

async function _refreshNow() {
  const { data, error } = await _sb.rpc('refresh_session');
  if (data?.token) {
    adoptSession(data);
    loadCurrentProfile();
    return;
  }
  if (_isNetworkError(error) && secondsLeft() > 0) {
    clearTimeout(_refreshTimer);
    _refreshTimer = setTimeout(_refreshNow, Math.min(RETRY_SEC, secondsLeft()) * 1000);
    return;
  }
  _expireSession();
}

function _expireSession() {
  _endSession();
  clearOfflineCache();   // เครื่องที่ใช้ร่วมกัน: ไม่ทิ้งข้อมูลสมาชิกไว้หลังหมดเวลา
  _showLogin('เซสชันหมดอายุหรือถูกยกเลิก กรุณาเข้าสู่ระบบใหม่');
}

function _endSession() {
  clearTimeout(_refreshTimer);
  clearTimeout(_idleTimer);
  clearSession();
  currentUser    = null;
  currentProfile = null;
  setActiveRole(null);
  syncRealtimeAuth();
  window.dispatchEvent(new CustomEvent('aquaflow:session', { detail: { loggedIn: false } }));
}

// timer ในแท็บที่ถูกพักอาจไม่ทำงาน — เช็กใหม่ทุกครั้งที่กลับมาเปิดแอป
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && getSession()) {
    _scheduleRefresh();
    _armIdleLock();
  }
});

// fetch ล้มเหลว (ออฟไลน์) จะไม่มี error.code — ต่างจาก error จาก server
function _isNetworkError(error) {
  if (!error) return false;
  return !navigator.onLine || !error.code || /fetch|network|load failed/i.test(error.message || '');
}

function _showLogin(message) {
  _hideLoadingOverlay();
  const errEl = document.getElementById('login-error');
  if (errEl) {
    errEl.textContent   = message || '';
    errEl.style.display = message ? 'block' : 'none';
  }
  document.getElementById('auth-overlay').style.display = 'flex';
}

// ─── Sign In ──────────────────────────────────────────────────
export async function doSignIn() {
  const idEl   = document.getElementById('login-identifier');
  const passEl = document.getElementById('login-password');
  const errEl  = document.getElementById('login-error');
  const btn    = document.getElementById('login-btn');

  const identifier = idEl.value.trim();
  const password   = passEl.value;
  errEl.style.display = 'none';

  if (!identifier || !password) {
    errEl.textContent   = 'กรุณากรอกข้อมูลและรหัสผ่าน';
    errEl.style.display = 'block';
    return;
  }

  btn.disabled  = true;
  btn.innerHTML = '<i class="ti ti-loader-2" style="animation:spin .8s linear infinite"></i> กำลังเข้าสู่ระบบ...';

  const { data, error } = await _sb.rpc('verify_login', {
    p_identifier: identifier,
    p_password:   password,
  });

  btn.disabled  = false;
  btn.innerHTML = '<i class="ti ti-login"></i> เข้าสู่ระบบ';

  if (error || !data?.token) {
    errEl.textContent = data?.error
      || (_isNetworkError(error) ? 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาตรวจสอบอินเทอร์เน็ต' : 'เข้าสู่ระบบไม่ได้ กรุณาลองใหม่');
    errEl.style.display = 'block';
    return;
  }

  passEl.value = '';
  const remember = !!document.getElementById('login-remember')?.checked;
  adoptSession(data, remember);
  await _initApp();
}

// ─── Sign Out ─────────────────────────────────────────────────
// มิเตอร์ที่จดไว้ในเครื่องของผู้ใช้นี้ แต่ยังไม่ได้ส่ง (คิวอยู่ใน field.js — อ่านตรงเพื่อไม่ import โมดูลหน้าจอ)
function _pendingQueue() {
  try {
    const me = currentProfile?.id;
    return JSON.parse(localStorage.getItem('aq_meter_queue') || '[]')
      .filter(i => i.status === 'pending' && (!i.profileId || i.profileId === me)).length;
  } catch { return 0; }
}

export async function doSignOut(force = false) {
  const n = _pendingQueue();
  if (n && force !== true) {
    showConfirm({
      title: 'ยังมีมิเตอร์ที่จดไว้ในเครื่อง', okText: 'ออกจากระบบ',
      message: `${n} รายการยังไม่ได้ส่งขึ้นระบบ
รายการจะเก็บไว้ในเครื่องนี้ และส่งได้เมื่อคุณเข้าสู่ระบบอีกครั้ง`,
      onOk: () => doSignOut(true),
    });
    return;
  }
  // เพิกถอน token นี้ที่ server ก่อน (ถ้า token หลุดไปก็ใช้ต่อไม่ได้) — รอไม่เกิน 3 วินาที
  await Promise.race([_sb.rpc('logout_session'), new Promise(r => setTimeout(r, 3000))]).catch(() => {});
  _endSession();
  clearOfflineCache();
  _showLogin();
}

// ─── Load Profile — อัปเดต UI จาก session ที่เก็บไว้ ────────
export async function loadCurrentProfile() {
  if (!currentProfile) return;
  const data = currentProfile;

  const initials = (data.full_name || '?').substring(0, 2).toUpperCase();
  const el = {
    name:   document.querySelector('.user-name'),
    role:   document.querySelector('.user-role'),
    avatar: document.querySelector('.user-avatar'),
  };
  if (el.name)   el.name.textContent   = data.full_name;
  if (el.role)   el.role.textContent   = roleLabels[data.role] || data.role;
  if (el.avatar) el.avatar.textContent = initials;

  const bnavName   = document.getElementById('bnav-name');
  const bnavRole   = document.getElementById('bnav-role');
  const bnavAvatar = document.getElementById('bnav-avatar');
  if (bnavName)   bnavName.textContent   = data.full_name;
  if (bnavRole)   bnavRole.textContent   = roleLabels[data.role] || data.role;
  if (bnavAvatar) bnavAvatar.textContent = initials;

  const topbarAvatar = document.getElementById('topbar-user-avatar');
  if (topbarAvatar) topbarAvatar.textContent = initials;
}

// ─── App Init (เรียกหลัง login สำเร็จ) ───────────────────────
let _renderCallbacks = null;

export function registerRenderCallbacks(callbacks) {
  _renderCallbacks = callbacks;
}

export async function _initApp() {
  _showLoadingOverlay('กำลังโหลดข้อมูล...');
  let ok = false;
  try {
    loadCurrentProfile();
    applyRoleAccess(currentProfile?.role);
    ok = await loadAllFromSupabase();
  } catch (e) {
    console.error('[initApp] unexpected error:', e);
  } finally {
    _hideLoadingOverlay();
  }

  if (ok) {
    saveToStorage();   // cache ไว้ใช้ตอนออฟไลน์
  } else {
    const hasFreshCache = loadFromStorage();
    loadRateConfig();
    loadMaintenanceFromStorage();
    syncOverdueStatus();   // ออฟไลน์: ปรับสถานะค้างชำระเพื่อแสดงผลเท่านั้น
    toast(
      hasFreshCache ? 'ใช้ข้อมูล local (offline mode)' : 'เชื่อมต่อไม่ได้ และไม่มีข้อมูล offline ที่ยังไม่หมดอายุ',
      hasFreshCache ? 'warn' : 'error',
    );
  }

  document.getElementById('auth-overlay').style.display = 'none';

  if (_renderCallbacks) {
    const r = _renderCallbacks;
    r.populateVillageDropdowns?.();
    r.renderDashboard();
    r.renderMembers();
    r.populateBillingFilters();
    r.renderBilling();
    r.renderDebtors();
    r.renderPayments();
    r.renderReports();
    r.renderMaintenance();
  }

  window.dispatchEvent(new Event('aquaflow:data-ready'));

  const startPage = new URLSearchParams(window.location.search).get('page');
  if (startPage && canAccessPage(startPage) && window.goPage) window.goPage(startPage);
  else {
    const activePage = document.querySelector('.page.active')?.id?.replace('page-', '');
    if (!canAccessPage(activePage) && window.goPage) window.goPage('dashboard');
  }
}

// ─── Check Session — ตอนเปิดแอป ตรวจ token กับ server ─────────
export async function checkSession() {
  const saved = getSession();
  if (!saved) { _showLogin(); return; }
  if (secondsLeft() <= 0) { _expireSession(); return; }

  const { data, error } = await _sb.rpc('refresh_session');
  if (data?.token) {
    adoptSession(data);
  } else if (_isNetworkError(error)) {
    // ออฟไลน์ — ใช้ session เดิมไปก่อน แล้ว _initApp จะ fallback เป็นข้อมูล local
    adoptSession(saved);
  } else {
    _expireSession();
    return;
  }
  await _initApp();
}

// ─── Change Password ──────────────────────────────────────────
export function openChangePwdModal() {
  ['cpwd-current', 'cpwd-new', 'cpwd-confirm'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const errEl = document.getElementById('cpwd-error');
  if (errEl) errEl.style.display = 'none';
  document.getElementById('change-pwd-modal').style.display = 'flex';
  setTimeout(() => document.getElementById('cpwd-current')?.focus(), 80);
}

export function closeChangePwdModal() {
  document.getElementById('change-pwd-modal').style.display = 'none';
}

export async function doChangePassword() {
  const currentPwd = document.getElementById('cpwd-current').value;
  const newPwd     = document.getElementById('cpwd-new').value;
  const confirmPwd = document.getElementById('cpwd-confirm').value;
  const errEl      = document.getElementById('cpwd-error');
  const btn        = document.getElementById('cpwd-btn');

  errEl.style.display = 'none';
  const showErr = (msg) => { errEl.textContent = msg; errEl.style.display = 'block'; };

  if (!currentPwd) { showErr('กรุณากรอกรหัสผ่านปัจจุบัน'); return; }
  if (!newPwd || newPwd.length < 8) { showErr('รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร'); return; }
  if (!/[a-zA-Z]/.test(newPwd) || !/[0-9]/.test(newPwd)) {
    showErr('รหัสผ่านต้องมีทั้งตัวอักษรและตัวเลขอย่างน้อย 1 ตัว');
    return;
  }
  if (newPwd !== confirmPwd) { showErr('รหัสผ่านทั้งสองช่องไม่ตรงกัน'); return; }

  btn.disabled  = true;
  btn.innerHTML = '<i class="ti ti-loader-2" style="animation:spin .8s linear infinite"></i> กำลังบันทึก...';

  const { data, error } = await _sb.rpc('change_my_password', {
    p_current: currentPwd,
    p_new:     newPwd,
  });

  btn.disabled  = false;
  btn.innerHTML = '<i class="ti ti-check"></i> บันทึก';

  if (error || !data?.token) {
    showErr(error?.message || 'เปลี่ยนรหัสผ่านไม่สำเร็จ');
    return;
  }

  // session เดิมทุกเครื่องถูกยกเลิกแล้ว — เครื่องนี้ใช้ session ใหม่ต่อ
  adoptSession(data);
  closeChangePwdModal();
  toast('เปลี่ยนรหัสผ่านสำเร็จ — อุปกรณ์อื่นที่ login อยู่จะต้องเข้าสู่ระบบใหม่', 'success');
}

// ─── Loading Overlay ──────────────────────────────────────────
export function _showLoadingOverlay(msg) {
  const el  = document.getElementById('loading-overlay');
  const txt = document.getElementById('loading-text');
  if (txt) txt.textContent = msg || 'กำลังโหลด...';
  if (el)  el.style.display = 'flex';
}
export function _hideLoadingOverlay() {
  const el = document.getElementById('loading-overlay');
  if (el)  el.style.display = 'none';
}
