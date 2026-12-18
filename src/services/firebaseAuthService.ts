/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  signInWithPopup,
  signOut,
  User as FirebaseUser,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  limit,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import {
  auth,
  db,
  googleProvider,
  OperationType,
  handleFirestoreError,
} from '../firebase';
import { UserAccount, UserRole } from '../types';
import { sessionManager } from './sessionManager';

export const SUPER_ADMIN_EMAIL = 'hanh.atgtqn@gmail.com';
export const SUPER_ADMIN_EMAILS = ['hanh.atgtqn@gmail.com', 'pvantho@gmail.com'] as const;
export const RETIRED_SUPER_ADMIN_EMAILS = ['hanh.atgt@gmail.com'] as const;
export const SUPER_ADMIN_DEFAULT_DEPARTMENT = 'Sở Xây dựng tỉnh Quảng Ngãi • Quản trị hệ thống VR-SB';

export const SUPER_ADMIN_DEFAULTS: Record<string, { fullName: string; phone: string }> = {
  'hanh.atgtqn@gmail.com': {
    fullName: 'Nguyễn Thị Mỹ Hạnh',
    phone: '0914000003',
  },
  'pvantho@gmail.com': {
    fullName: 'Phạm Văn Thọ',
    phone: '0914000001',
  },
};

export function isSuperAdminEmail(email: string | undefined | null): boolean {
  const normalized = (email || '').trim().toLowerCase();
  return (SUPER_ADMIN_EMAILS as readonly string[]).includes(normalized);
}

export function isRetiredSuperAdminEmail(email: string | undefined | null): boolean {
  const normalized = (email || '').trim().toLowerCase();
  return (RETIRED_SUPER_ADMIN_EMAILS as readonly string[]).includes(normalized);
}

const VALID_ROLES: UserRole[] = [
  'UNASSIGNED',
  'ADMIN',
  'LEADER',
  'DEPT_HEAD',
  'OFFICER',
  'CLERK',
  'PORT_STAFF',
  'CAPTAIN',
  'DUTY_OFFICER',
  'VERIFIER',
  'BP_TRUC',
  'BP_CHIHUY',
];

const PORT_BOUND_ROLES: UserRole[] = ['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'];
const DYNAMIC_PORT_ID_REGEX = /^PORT-[A-Za-z0-9_-]{1,59}$/;

function normalizeAssignedPortId(
  portId: unknown,
  role: UserRole
): string {
  if (typeof portId !== 'string') return '';
  const trimmed = portId.trim();
  if (!trimmed) return '';
  if (trimmed === 'ALL') {
    return role === 'BP_TRUC' || role === 'BP_CHIHUY' ? 'ALL' : '';
  }
  if (PORT_BOUND_ROLES.includes(role) && DYNAMIC_PORT_ID_REGEX.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function normalizeAssignedPortIds(
  portIds: unknown,
  fallbackPortId: unknown,
  role: UserRole
): { assignedPortId: string; assignedPortIds: string[] } {
  if (!PORT_BOUND_ROLES.includes(role)) {
    return { assignedPortId: '', assignedPortIds: [] };
  }
  const normalizedFallback = normalizeAssignedPortId(fallbackPortId, role);
  const validList = Array.isArray(portIds)
    ? Array.from(
        new Set(
          portIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => DYNAMIC_PORT_ID_REGEX.test(id))
        )
      ).slice(0, 20)
    : [];

  if (normalizedFallback === 'ALL' && (role === 'BP_TRUC' || role === 'BP_CHIHUY') && validList.length === 0) {
    return { assignedPortId: 'ALL', assignedPortIds: [] };
  }

  if (validList.length > 0) {
    return {
      assignedPortId: normalizedFallback === 'ALL' && (role === 'BP_TRUC' || role === 'BP_CHIHUY')
        ? 'ALL'
        : validList[0],
      assignedPortIds: validList,
    };
  }

  if (normalizedFallback && normalizedFallback !== 'ALL') {
    return {
      assignedPortId: normalizedFallback,
      assignedPortIds: [normalizedFallback],
    };
  }

  return { assignedPortId: '', assignedPortIds: [] };
}

function sanitizeString(value: string | undefined | null, maxLen: number): string {
  return (value || '').trim().slice(0, maxLen);
}

function sanitizeDepartment(value: string | undefined | null, fallback: string): string {
  const cleaned = sanitizeString(value, 200)
    .replace(/Trung tâm Công nghệ thông tin\s*[-–—]?\s*/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || fallback;
}

function toIsoString(val: unknown): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return val;
  if (val instanceof Timestamp) return val.toDate().toISOString();
  if (typeof (val as any)?.toDate === 'function') {
    return (val as any).toDate().toISOString();
  }
  return undefined;
}

/**
 * Deterministic, collision-free document ID for `/gmail_invites/{inviteId}`.
 * Mirrors `emailToInviteId(email)` in `firestore.rules`.
 */
export function emailToInviteId(email: string): string {
  return email
    .trim()
    .toLowerCase()
    .replace(/_/g, '__')
    .replace(/@/g, '_at_')
    .replace(/\./g, '_dot_')
    .replace(/\+/g, '_plus_');
}

export function isValidGmailInviteEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (normalized.length < 5 || normalized.length > 120) return false;
  if (!/^[a-z0-9._+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(normalized)) return false;
  const inviteId = emailToInviteId(normalized);
  return inviteId.length > 0 && inviteId.length <= 128 && /^[a-zA-Z0-9_\-]+$/.test(inviteId);
}

export function mapFirestoreDocToUserAccount(
  id: string,
  data: Record<string, any>,
  isPreAssigned: boolean = false
): UserAccount {
  const rawEmail = sanitizeString(data.email, 200).toLowerCase();
  const isSuperAdmin = isSuperAdminEmail(rawEmail);
  const rawRole: UserRole = isSuperAdmin
    ? 'ADMIN'
    : VALID_ROLES.includes(data.role)
    ? (data.role as UserRole)
    : 'UNASSIGNED';
  const status: 'ACTIVE' | 'LOCKED' = isSuperAdmin
    ? 'ACTIVE'
    : data.status === 'LOCKED'
    ? 'LOCKED'
    : 'ACTIVE';
  const defaultDept = isSuperAdmin ? SUPER_ADMIN_DEFAULT_DEPARTMENT : 'Chưa phân công đơn vị';
  const rawDept = sanitizeDepartment(data.department, defaultDept);
  const resolvedDepartment =
    isSuperAdmin && rawDept === 'Chưa phân công đơn vị' ? SUPER_ADMIN_DEFAULT_DEPARTMENT : rawDept;

  return {
    id,
    uid: isPreAssigned ? '' : sanitizeString(data.uid || id, 128),
    username: rawEmail ? rawEmail.split('@')[0] : id,
    fullName:
      sanitizeString(data.fullName, 150) ||
      (isSuperAdmin ? SUPER_ADMIN_DEFAULTS[rawEmail]?.fullName : '') ||
      rawEmail ||
      'Người dùng Gmail',
    email: rawEmail,
    avatar: sanitizeString(data.avatar, 500) || undefined,
    phone: sanitizeString(data.phone, 30),
    department: resolvedDepartment,
    role: rawRole,
    status,
    isActive: status === 'ACTIVE',
    assignedVesselIds:
      !isSuperAdmin && Array.isArray(data.assignedVesselIds)
        ? data.assignedVesselIds.filter((v): v is string => typeof v === 'string').slice(0, 30)
        : undefined,
    ...(() => {
      if (isSuperAdmin) return { assignedPortId: undefined, assignedPortIds: undefined };
      const normalized = normalizeAssignedPortIds(data.assignedPortIds, data.assignedPortId, rawRole);
      return {
        assignedPortId: normalized.assignedPortId || undefined,
        assignedPortIds: normalized.assignedPortIds.length > 0 ? normalized.assignedPortIds : undefined,
      };
    })(),
    notes: sanitizeString(data.notes, 500) || undefined,
    assignedByEmail: sanitizeString(data.assignedByEmail, 200) || undefined,
    assignedAt: toIsoString(data.assignedAt),
    lastLogin: isPreAssigned ? undefined : toIsoString(data.lastLogin),
    createdAt: toIsoString(data.createdAt),
    isPreAssigned,
  };
}

export async function signInWithGmailPopup(): Promise<FirebaseUser> {
  sessionManager.beginInteractiveSignIn();
  try {
    const result = await signInWithPopup(auth, googleProvider);
    if (!result.user.email || !result.user.emailVerified) {
      await signOut(auth);
      throw new Error('Tài khoản Google chưa có email xác thực hợp lệ.');
    }
    const idToken = await result.user.getIdToken(true);
    try {
      await sessionManager.createServerSession(idToken);
    } catch (sessionErr) {
      await signOut(auth).catch(() => {});
      throw sessionErr;
    }
    return result.user;
  } finally {
    sessionManager.endInteractiveSignIn();
  }
}

export async function signOutGmail(): Promise<void> {
  await signOut(auth);
}

async function fetchMatchingGmailInvite(
  email: string
): Promise<{ inviteId: string; data: Record<string, any> } | null> {
  if (!isValidGmailInviteEmail(email)) return null;
  const inviteId = emailToInviteId(email);
  try {
    const inviteSnap = await getDoc(doc(db, 'gmail_invites', inviteId));
    if (!inviteSnap.exists()) return null;
    const data = inviteSnap.data() as Record<string, any>;
    if (sanitizeString(data.email, 200).toLowerCase() !== email.trim().toLowerCase()) {
      return null;
    }
    return { inviteId, data };
  } catch (err) {
    console.warn('Could not read pre-assigned Gmail invite:', err);
    return null;
  }
}

export async function ensureUserProfileInFirestore(firebaseUser: FirebaseUser): Promise<UserAccount> {
  const uid = sanitizeString(firebaseUser.uid, 128);
  const email = sanitizeString(firebaseUser.email, 200).toLowerCase();
  const isSuperAdmin = isSuperAdminEmail(email) && firebaseUser.emailVerified;
  const userRef = doc(db, 'users', uid);
  const docPath = `users/${uid}`;

  let snap;
  try {
    snap = await getDoc(userRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, docPath);
  }

  const nowIso = new Date().toISOString().slice(0, 64);
  const emailPrefix = email ? email.split('@')[0] : 'Người dùng Gmail';
  const displayName = sanitizeString(firebaseUser.displayName || emailPrefix, 150);
  const avatarUrl = sanitizeString(firebaseUser.photoURL, 500);

  if (!snap.exists()) {
    const matchedInvite = !isSuperAdmin ? await fetchMatchingGmailInvite(email) : null;

    if (matchedInvite) {
      const inv = matchedInvite.data;
      const inviteRole: UserRole = VALID_ROLES.includes(inv.role) ? (inv.role as UserRole) : 'UNASSIGNED';
      const inviteStatus: 'ACTIVE' | 'LOCKED' = inv.status === 'LOCKED' ? 'LOCKED' : 'ACTIVE';
      const inviteVesselIds = Array.isArray(inv.assignedVesselIds)
        ? inv.assignedVesselIds.filter((v): v is string => typeof v === 'string').slice(0, 30)
        : [];
      const normalizedInvitePorts = normalizeAssignedPortIds(
        inv.assignedPortIds,
        inv.assignedPortId,
        inviteRole
      );
      const inviteFullName = sanitizeString(inv.fullName, 150);
      const resolvedFullName =
        inviteFullName && inviteFullName.toLowerCase() !== emailPrefix.toLowerCase()
          ? inviteFullName
          : displayName;

      const payload: Record<string, any> = {
        uid,
        email,
        fullName: resolvedFullName,
        avatar: avatarUrl,
        phone: sanitizeString(inv.phone, 30),
        department: sanitizeString(inv.department, 200) || 'Sở Xây dựng tỉnh Quảng Ngãi',
        role: inviteRole,
        status: inviteStatus,
        assignedVesselIds: inviteVesselIds,
        assignedPortId: normalizedInvitePorts.assignedPortId,
        assignedPortIds: normalizedInvitePorts.assignedPortIds,
        notes: sanitizeString(inv.notes, 500),
        assignedByEmail: sanitizeString(inv.assignedByEmail, 200).toLowerCase(),
        assignedAt: sanitizeString(inv.assignedAt, 64) || nowIso,
        lastLogin: nowIso,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      try {
        await setDoc(userRef, payload);
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, docPath);
      }

      // Consume the pre-assignment invite after profile creation succeeds
      await deleteDoc(doc(db, 'gmail_invites', matchedInvite.inviteId)).catch((err) => {
        console.warn('Could not clean up consumed Gmail invite:', err);
      });

      return mapFirestoreDocToUserAccount(uid, {
        ...payload,
        createdAt: nowIso,
      });
    }

    const initialRole: UserRole = isSuperAdmin ? 'ADMIN' : 'UNASSIGNED';
    const initialDept = isSuperAdmin
      ? SUPER_ADMIN_DEFAULT_DEPARTMENT
      : 'Chưa phân công đơn vị';
    const superAdminDefaults = isSuperAdmin ? SUPER_ADMIN_DEFAULTS[email] : undefined;

    const payload: Record<string, any> = {
      uid,
      email,
      fullName: displayName || superAdminDefaults?.fullName || emailPrefix,
      avatar: avatarUrl,
      phone: superAdminDefaults?.phone || '',
      department: sanitizeString(initialDept, 200),
      role: initialRole,
      status: 'ACTIVE',
      assignedVesselIds: [],
      assignedPortId: '',
      assignedPortIds: [],
      lastLogin: nowIso,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(userRef, payload);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, docPath);
    }

    // If a pre-assigned invite existed for a bootstrap super admin, clean it up so no duplicate row remains
    if (isSuperAdmin) {
      if (isValidGmailInviteEmail(email)) {
        await deleteDoc(doc(db, 'gmail_invites', emailToInviteId(email))).catch(() => {});
      }
      void reconcileSuperAdminsOnBootstrapSignIn(email, uid);
    }

    return mapFirestoreDocToUserAccount(uid, {
      ...payload,
      createdAt: nowIso,
    });
  }

  const existingData = snap.data() as Record<string, any>;
  const updatePayload: Record<string, any> = {
    fullName: sanitizeString(existingData.fullName || displayName, 150),
    avatar: avatarUrl || sanitizeString(existingData.avatar, 500),
    lastLogin: nowIso,
    updatedAt: serverTimestamp(),
  };

  let consumedInviteId: string | null = null;

  if (isSuperAdmin) {
    const hasLegacyPort =
      Boolean(existingData.assignedPortId) ||
      (Array.isArray(existingData.assignedPortIds) && existingData.assignedPortIds.length > 0);
    const hasLegacyVessels =
      Array.isArray(existingData.assignedVesselIds) && existingData.assignedVesselIds.length > 0;
    const rawExistingDept = sanitizeDepartment(existingData.department, SUPER_ADMIN_DEFAULT_DEPARTMENT);
    const needsDepartmentFix =
      !existingData.department ||
      existingData.department === 'Chưa phân công đơn vị' ||
      rawExistingDept !== existingData.department;

    if (
      existingData.role !== 'ADMIN' ||
      existingData.status !== 'ACTIVE' ||
      hasLegacyPort ||
      hasLegacyVessels ||
      needsDepartmentFix
    ) {
      updatePayload.role = 'ADMIN';
      updatePayload.status = 'ACTIVE';
      updatePayload.assignedPortId = '';
      updatePayload.assignedPortIds = [];
      updatePayload.assignedVesselIds = [];
      updatePayload.department = sanitizeString(
        rawExistingDept === 'Chưa phân công đơn vị' ? SUPER_ADMIN_DEFAULT_DEPARTMENT : rawExistingDept,
        200
      );
    }
    if (isValidGmailInviteEmail(email)) {
      consumedInviteId = emailToInviteId(email);
    }
  } else if (existingData.role === 'UNASSIGNED') {
    // If admin pre-assigned this Gmail while user was waiting as UNASSIGNED, auto-apply on next sign-in/refresh
    const matchedInvite = await fetchMatchingGmailInvite(email);
    if (matchedInvite) {
      const inv = matchedInvite.data;
      const inviteRole: UserRole = VALID_ROLES.includes(inv.role) ? (inv.role as UserRole) : 'UNASSIGNED';
      const inviteStatus: 'ACTIVE' | 'LOCKED' = inv.status === 'LOCKED' ? 'LOCKED' : 'ACTIVE';
      const inviteVesselIds = Array.isArray(inv.assignedVesselIds)
        ? inv.assignedVesselIds.filter((v): v is string => typeof v === 'string').slice(0, 30)
        : [];
      const normalizedInvitePorts = normalizeAssignedPortIds(
        inv.assignedPortIds,
        inv.assignedPortId,
        inviteRole
      );
      const inviteFullName = sanitizeString(inv.fullName, 150);

      updatePayload.role = inviteRole;
      updatePayload.status = inviteStatus;
      updatePayload.department = sanitizeString(inv.department, 200) || 'Sở Xây dựng tỉnh Quảng Ngãi';
      updatePayload.phone = sanitizeString(inv.phone || existingData.phone, 30);
      updatePayload.assignedVesselIds = inviteVesselIds;
      updatePayload.assignedPortId = normalizedInvitePorts.assignedPortId;
      updatePayload.assignedPortIds = normalizedInvitePorts.assignedPortIds;
      updatePayload.notes = sanitizeString(inv.notes, 500);
      updatePayload.assignedByEmail = sanitizeString(inv.assignedByEmail, 200).toLowerCase();
      updatePayload.assignedAt = sanitizeString(inv.assignedAt, 64) || nowIso;
      if (inviteFullName && inviteFullName.toLowerCase() !== emailPrefix.toLowerCase()) {
        updatePayload.fullName = inviteFullName;
      }
      consumedInviteId = matchedInvite.inviteId;
    }
  }

  try {
    await updateDoc(userRef, updatePayload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, docPath);
  }

  if (consumedInviteId) {
    await deleteDoc(doc(db, 'gmail_invites', consumedInviteId)).catch((err) => {
      console.warn('Could not clean up consumed Gmail invite:', err);
    });
  }

  if (isSuperAdmin) {
    // Tự động dọn dẹp tài khoản quản trị cũ đã thu hồi và đảm bảo tài khoản quản trị gốc mới được cấp sẵn trên Firestore
    void reconcileSuperAdminsOnBootstrapSignIn(email, uid);
  }

  return mapFirestoreDocToUserAccount(uid, {
    ...existingData,
    ...updatePayload,
  });
}

export function subscribeCurrentUserProfile(
  uid: string,
  onProfile: (user: UserAccount | null) => void
): () => void {
  const cleanUid = sanitizeString(uid, 128);
  const docPath = `users/${cleanUid}`;
  const userRef = doc(db, 'users', cleanUid);

  return onSnapshot(
    userRef,
    (snap) => {
      if (!snap.exists()) {
        onProfile(null);
        return;
      }
      onProfile(mapFirestoreDocToUserAccount(snap.id, snap.data() as Record<string, any>));
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, docPath);
    }
  );
}

export function subscribeAllGmailUsers(
  currentAuthEmail: string | undefined,
  currentAuthUid: string,
  onUsers: (users: UserAccount[]) => void,
  onPermissionError?: (err: unknown) => void
): () => void {
  const isSuperAdmin = isSuperAdminEmail(currentAuthEmail);
  const usersCollection = collection(db, 'users');
  const q = isSuperAdmin
    ? usersCollection
    : query(usersCollection, where('uid', '==', currentAuthUid));

  return onSnapshot(
    q,
    (snapshot) => {
      const list = snapshot.docs.map((d) =>
        mapFirestoreDocToUserAccount(d.id, d.data() as Record<string, any>, false)
      );
      // Sort: UNASSIGNED first so admin notices pending accounts immediately, then Super Admins (deterministic email order), then newest
      list.sort((a, b) => {
        if (a.role === 'UNASSIGNED' && b.role !== 'UNASSIGNED') return -1;
        if (a.role !== 'UNASSIGNED' && b.role === 'UNASSIGNED') return 1;
        const aSuper = isSuperAdminEmail(a.email);
        const bSuper = isSuperAdminEmail(b.email);
        if (aSuper && !bSuper) return -1;
        if (!aSuper && bSuper) return 1;
        if (aSuper && bSuper) {
          return (a.email || '').localeCompare(b.email || '');
        }
        return (b.lastLogin || b.createdAt || '').localeCompare(a.lastLogin || a.createdAt || '');
      });
      onUsers(list);
    },
    (error) => {
      if (onPermissionError) {
        onPermissionError(error);
      } else {
        handleFirestoreError(error, OperationType.LIST, 'users');
      }
    }
  );
}

export function subscribeAllGmailInvites(
  currentAuthEmail: string | undefined,
  onInvites: (invites: UserAccount[]) => void,
  onPermissionError?: (err: unknown) => void
): () => void {
  const isSuperAdmin = isSuperAdminEmail(currentAuthEmail);
  const normalizedEmail = sanitizeString(currentAuthEmail, 200).toLowerCase();
  const invitesCollection = collection(db, 'gmail_invites');
  const q = isSuperAdmin
    ? invitesCollection
    : query(invitesCollection, where('email', '==', normalizedEmail));

  return onSnapshot(
    q,
    (snapshot) => {
      const list = snapshot.docs.map((d) =>
        mapFirestoreDocToUserAccount(d.id, d.data() as Record<string, any>, true)
      );
      list.sort((a, b) => (b.assignedAt || b.createdAt || '').localeCompare(a.assignedAt || a.createdAt || ''));
      onInvites(list);
    },
    (error) => {
      if (onPermissionError) {
        onPermissionError(error);
      } else {
        handleFirestoreError(error, OperationType.LIST, 'gmail_invites');
      }
    }
  );
}

/**
 * Đọc một lần (bounded limit) toàn bộ danh sách tài khoản Gmail và phân quyền trước (dành riêng cho Super Admin)
 * để đồng bộ danh bạ định tuyến email thông báo theo vai trò lên máy chủ & shared_state/config.
 */
export async function fetchAllGmailUsersAndInvitesOnce(
  currentAuthEmail: string | undefined
): Promise<UserAccount[]> {
  if (!isSuperAdminEmail(currentAuthEmail)) {
    return [];
  }
  try {
    const [usersSnap, invitesSnap] = await Promise.all([
      getDocs(query(collection(db, 'users'), limit(200))),
      getDocs(query(collection(db, 'gmail_invites'), limit(200))),
    ]);

    const signedInUsers = usersSnap.docs.map((d) =>
      mapFirestoreDocToUserAccount(d.id, d.data() as Record<string, any>, false)
    );
    const signedInEmails = new Set(
      signedInUsers.map((u) => (u.email || '').trim().toLowerCase()).filter(Boolean)
    );
    const pendingInvites = invitesSnap.docs
      .map((d) => mapFirestoreDocToUserAccount(d.id, d.data() as Record<string, any>, true))
      .filter((inv) => {
        const email = (inv.email || '').trim().toLowerCase();
        return Boolean(email) && !signedInEmails.has(email);
      });

    return [...signedInUsers, ...pendingInvites];
  } catch (err) {
    console.warn('[Auth] Không thể đọc danh sách tài khoản để đồng bộ danh bạ email:', err);
    return [];
  }
}

export async function assignUserPermissions(
  targetUid: string,
  updates: {
    role: UserRole;
    fullName: string;
    department: string;
    phone: string;
    assignedVesselIds?: string[];
    assignedPortId?: string;
    assignedPortIds?: string[];
    notes?: string;
    status?: 'ACTIVE' | 'LOCKED';
  },
  adminEmail: string
): Promise<void> {
  const cleanUid = sanitizeString(targetUid, 128);
  const docPath = `users/${cleanUid}`;
  const userRef = doc(db, 'users', cleanUid);

  const validRole = VALID_ROLES.includes(updates.role) ? updates.role : 'UNASSIGNED';
  const vesselIds =
    validRole === 'CAPTAIN' && Array.isArray(updates.assignedVesselIds)
      ? Array.from(new Set(updates.assignedVesselIds.map((v) => sanitizeString(v, 64)).filter(Boolean))).slice(0, 30)
      : [];
  const { assignedPortId, assignedPortIds } = normalizeAssignedPortIds(
    updates.assignedPortIds,
    updates.assignedPortId,
    validRole
  );

  const payload: Record<string, any> = {
    role: validRole,
    fullName: sanitizeString(updates.fullName, 150) || 'Người dùng Gmail',
    department: sanitizeString(updates.department, 200) || 'Sở Xây dựng tỉnh Quảng Ngãi',
    phone: sanitizeString(updates.phone, 30),
    assignedVesselIds: vesselIds,
    assignedPortId,
    assignedPortIds,
    notes: sanitizeString(updates.notes, 500),
    status: updates.status === 'LOCKED' ? 'LOCKED' : 'ACTIVE',
    assignedByEmail: sanitizeString(adminEmail, 200).toLowerCase(),
    assignedAt: new Date().toISOString().slice(0, 64),
    updatedAt: serverTimestamp(),
  };

  try {
    await updateDoc(userRef, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, docPath);
  }
}

export async function upsertGmailInvite(
  input: {
    email: string;
    role: UserRole;
    fullName?: string;
    department?: string;
    phone?: string;
    assignedVesselIds?: string[];
    assignedPortId?: string;
    assignedPortIds?: string[];
    notes?: string;
    status?: 'ACTIVE' | 'LOCKED';
  },
  adminEmail: string
): Promise<{ inviteId: string; isUpdate: boolean }> {
  const normalizedEmail = sanitizeString(input.email, 120).toLowerCase();
  if (!isValidGmailInviteEmail(normalizedEmail)) {
    throw new Error('Địa chỉ Gmail không hợp lệ. Vui lòng nhập đúng định dạng email (VD: tennguoidung@gmail.com).');
  }

  const inviteId = emailToInviteId(normalizedEmail);
  const docPath = `gmail_invites/${inviteId}`;
  const inviteRef = doc(db, 'gmail_invites', inviteId);

  const validRole = VALID_ROLES.includes(input.role) ? input.role : 'OFFICER';
  const vesselIds =
    validRole === 'CAPTAIN' && Array.isArray(input.assignedVesselIds)
      ? Array.from(new Set(input.assignedVesselIds.map((v) => sanitizeString(v, 64)).filter(Boolean))).slice(0, 30)
      : [];
  const { assignedPortId, assignedPortIds } = normalizeAssignedPortIds(
    input.assignedPortIds,
    input.assignedPortId,
    validRole
  );
  const defaultName = normalizedEmail.split('@')[0];
  const nowIso = new Date().toISOString().slice(0, 64);

  let existingSnap;
  try {
    existingSnap = await getDoc(inviteRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, docPath);
  }

  const sharedFields: Record<string, any> = {
    fullName: sanitizeString(input.fullName, 150) || defaultName,
    phone: sanitizeString(input.phone, 30),
    department: sanitizeString(input.department, 200) || 'Sở Xây dựng tỉnh Quảng Ngãi',
    role: validRole,
    status: input.status === 'LOCKED' ? 'LOCKED' : 'ACTIVE',
    assignedVesselIds: vesselIds,
    assignedPortId,
    assignedPortIds,
    notes: sanitizeString(input.notes, 500),
    assignedByEmail: sanitizeString(adminEmail, 200).toLowerCase() || SUPER_ADMIN_EMAIL,
    assignedAt: nowIso,
    updatedAt: serverTimestamp(),
  };

  if (existingSnap.exists()) {
    try {
      await updateDoc(inviteRef, sharedFields);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, docPath);
    }
    return { inviteId, isUpdate: true };
  }

  const createPayload: Record<string, any> = {
    id: inviteId,
    email: normalizedEmail,
    ...sharedFields,
    createdAt: serverTimestamp(),
  };

  try {
    await setDoc(inviteRef, createPayload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, docPath);
  }

  return { inviteId, isUpdate: false };
}

export async function toggleGmailUserStatus(
  targetUid: string,
  nextStatus: 'ACTIVE' | 'LOCKED'
): Promise<void> {
  const cleanUid = sanitizeString(targetUid, 128);
  const docPath = `users/${cleanUid}`;
  try {
    await updateDoc(doc(db, 'users', cleanUid), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, docPath);
  }
}

export async function toggleGmailInviteStatus(
  inviteId: string,
  nextStatus: 'ACTIVE' | 'LOCKED'
): Promise<void> {
  const cleanId = sanitizeString(inviteId, 128);
  const docPath = `gmail_invites/${cleanId}`;
  try {
    await updateDoc(doc(db, 'gmail_invites', cleanId), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, docPath);
  }
}

export async function deleteGmailUser(targetUid: string): Promise<void> {
  const cleanUid = sanitizeString(targetUid, 128);
  const docPath = `users/${cleanUid}`;
  try {
    await deleteDoc(doc(db, 'users', cleanUid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, docPath);
  }
}

export async function deleteGmailInvite(inviteId: string): Promise<void> {
  const cleanId = sanitizeString(inviteId, 128);
  const docPath = `gmail_invites/${cleanId}`;
  try {
    await deleteDoc(doc(db, 'gmail_invites', cleanId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, docPath);
  }
}

/**
 * Cho phép tài khoản đã đăng nhập và được phân quyền tự cập nhật thông tin cá nhân:
 * Họ và tên (fullName) và Số điện thoại (phone).
 */
export async function updateOwnUserProfile(
  uid: string,
  updates: { fullName: string; phone: string }
): Promise<{ fullName: string; phone: string }> {
  const cleanUid = sanitizeString(uid, 128);
  const cleanFullName = sanitizeString(updates.fullName, 150);
  const cleanPhone = sanitizeString(updates.phone, 30);

  if (!cleanUid) {
    throw new Error('Không xác định được mã định danh tài khoản đang đăng nhập.');
  }
  if (!cleanFullName || cleanFullName.length < 2) {
    throw new Error('Vui lòng nhập đầy đủ họ và tên (tối thiểu 2 ký tự).');
  }
  if (cleanPhone && !/^[0-9+\-\s().]{7,20}$/.test(cleanPhone)) {
    throw new Error('Số điện thoại không hợp lệ (chỉ gồm chữ số, khoảng trắng, dấu + hoặc -, độ dài 7–20 ký tự).');
  }

  const docPath = `users/${cleanUid}`;
  try {
    await updateDoc(doc(db, 'users', cleanUid), {
      fullName: cleanFullName,
      phone: cleanPhone,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, docPath);
  }

  return { fullName: cleanFullName, phone: cleanPhone };
}

/**
 * Khi một Quản trị gốc (pvantho@gmail.com hoặc hanh.atgtqn@gmail.com) đăng nhập,
 * tự động xóa tài khoản cũ đã thu hồi (hanh.atgt@gmail.com) khỏi Firestore (`users` và `gmail_invites`)
 * và đồng bộ cấp sẵn tài khoản quản trị gốc còn lại nếu chưa đăng nhập lần đầu.
 */
async function reconcileSuperAdminsOnBootstrapSignIn(
  actorEmail: string,
  actorUid: string
): Promise<void> {
  if (!isSuperAdminEmail(actorEmail)) return;
  try {
    // 1. Xóa các tài khoản quản trị cũ đã bị thu hồi khỏi Firestore
    for (const retiredEmail of RETIRED_SUPER_ADMIN_EMAILS) {
      const normalizedRetired = retiredEmail.toLowerCase();
      try {
        const retiredUsersSnap = await getDocs(
          query(collection(db, 'users'), where('email', '==', normalizedRetired))
        );
        for (const docSnap of retiredUsersSnap.docs) {
          if (docSnap.id !== actorUid) {
            await deleteDoc(doc(db, 'users', docSnap.id)).catch(() => {});
          }
        }
      } catch {
        // ignore if already removed
      }
      if (isValidGmailInviteEmail(normalizedRetired)) {
        await deleteDoc(doc(db, 'gmail_invites', emailToInviteId(normalizedRetired))).catch(() => {});
      }
    }

    // 2. Đảm bảo tất cả tài khoản Quản trị gốc hiện hành đều có hồ sơ hoặc lời mời ADMIN trên Firestore
    for (const superEmail of SUPER_ADMIN_EMAILS) {
      const normalizedSuper = superEmail.toLowerCase();
      if (normalizedSuper === actorEmail.trim().toLowerCase()) continue;
      const existingSnap = await getDocs(
        query(collection(db, 'users'), where('email', '==', normalizedSuper))
      );
      if (existingSnap.empty) {
        const inviteId = emailToInviteId(normalizedSuper);
        const invSnap = await getDoc(doc(db, 'gmail_invites', inviteId));
        if (!invSnap.exists() || invSnap.data()?.role !== 'ADMIN' || invSnap.data()?.status !== 'ACTIVE') {
          const defaults = SUPER_ADMIN_DEFAULTS[normalizedSuper];
          await upsertGmailInvite(
            {
              email: normalizedSuper,
              role: 'ADMIN',
              fullName: defaults?.fullName || normalizedSuper,
              department: SUPER_ADMIN_DEFAULT_DEPARTMENT,
              phone: defaults?.phone || '',
              assignedVesselIds: [],
              assignedPortId: '',
              notes: 'Tài khoản Quản trị hệ thống gốc đồng nhất toàn hệ thống',
              status: 'ACTIVE',
            },
            actorEmail
          );
        }
      }
    }
  } catch (err) {
    console.warn('Background super admin reconciliation warning:', err);
  }
}

/**
 * Tự động đồng nhất hồ sơ 2 tài khoản Quản trị gốc (hanh.atgtqn@gmail.com và pvantho@gmail.com)
 * trên Firestore và tự động xóa tài khoản quản trị cũ đã thu hồi (hanh.atgt@gmail.com):
 * đảm bảo cả 2 cùng role ADMIN, status ACTIVE, không vướng gán bến/tàu cũ,
 * xóa bản ghi invite trùng nếu đã đăng nhập, hoặc cấp sẵn invite ADMIN chuẩn nếu chưa đăng nhập lần đầu.
 */
export async function syncSuperAdminAccountsInFirestore(
  signedInUsers: UserAccount[],
  preAssignedInvites: UserAccount[],
  actorEmail: string
): Promise<number> {
  if (!isSuperAdminEmail(actorEmail)) return 0;
  let syncedCount = 0;

  // Xóa triệt để tài khoản quản trị cũ đã thu hồi khỏi Firestore
  for (const retiredEmail of RETIRED_SUPER_ADMIN_EMAILS) {
    const normalizedRetired = retiredEmail.toLowerCase();
    const retiredUsers = signedInUsers.filter(
      (u) => (u.email || '').trim().toLowerCase() === normalizedRetired
    );
    for (const retiredUser of retiredUsers) {
      const targetUid = retiredUser.uid || retiredUser.id;
      if (targetUid) {
        await deleteDoc(doc(db, 'users', targetUid)).catch((err) => {
          console.warn(`Could not delete retired account ${normalizedRetired}:`, err);
        });
        syncedCount += 1;
      }
    }
    const retiredInvites = preAssignedInvites.filter(
      (inv) => (inv.email || '').trim().toLowerCase() === normalizedRetired
    );
    for (const retiredInvite of retiredInvites) {
      const targetInviteId = retiredInvite.id || emailToInviteId(normalizedRetired);
      await deleteDoc(doc(db, 'gmail_invites', targetInviteId)).catch(() => {});
      syncedCount += 1;
    }
  }

  for (const superEmail of SUPER_ADMIN_EMAILS) {
    const normalizedEmail = superEmail.toLowerCase();
    const defaults = SUPER_ADMIN_DEFAULTS[normalizedEmail];
    const inviteId = emailToInviteId(normalizedEmail);

    const existingUser = signedInUsers.find(
      (u) => (u.email || '').trim().toLowerCase() === normalizedEmail
    );
    const existingInvite = preAssignedInvites.find(
      (inv) => (inv.email || '').trim().toLowerCase() === normalizedEmail
    );

    if (existingUser) {
      const targetUid = existingUser.uid || existingUser.id;
      try {
        const snap = await getDoc(doc(db, 'users', targetUid));
        if (snap.exists()) {
          const raw = snap.data() as Record<string, any>;
          const rawDept = sanitizeDepartment(raw.department, SUPER_ADMIN_DEFAULT_DEPARTMENT);
          const needsFix =
            raw.role !== 'ADMIN' ||
            raw.status !== 'ACTIVE' ||
            Boolean(raw.assignedPortId) ||
            (Array.isArray(raw.assignedPortIds) && raw.assignedPortIds.length > 0) ||
            (Array.isArray(raw.assignedVesselIds) && raw.assignedVesselIds.length > 0) ||
            !raw.department ||
            raw.department === 'Chưa phân công đơn vị' ||
            rawDept !== raw.department;

          if (needsFix) {
            await assignUserPermissions(
              targetUid,
              {
                role: 'ADMIN',
                fullName: sanitizeString(raw.fullName, 150) || defaults?.fullName || normalizedEmail,
                department:
                  rawDept === 'Chưa phân công đơn vị' ? SUPER_ADMIN_DEFAULT_DEPARTMENT : rawDept,
                phone: sanitizeString(raw.phone, 30) || defaults?.phone || '',
                assignedVesselIds: [],
                assignedPortId: '',
                assignedPortIds: [],
                notes: sanitizeString(raw.notes, 500),
                status: 'ACTIVE',
              },
              actorEmail
            );
            syncedCount += 1;
          }
        }
      } catch (err) {
        console.warn(`Could not normalize super admin user ${normalizedEmail}:`, err);
      }

      if (existingInvite) {
        await deleteDoc(doc(db, 'gmail_invites', existingInvite.id || inviteId)).catch(() => {});
        syncedCount += 1;
      }
    } else {
      try {
        const invSnap = await getDoc(doc(db, 'gmail_invites', inviteId));
        const rawInv = invSnap.exists() ? (invSnap.data() as Record<string, any>) : null;
        const needsInviteUpsert =
          !rawInv ||
          rawInv.role !== 'ADMIN' ||
          rawInv.status !== 'ACTIVE' ||
          Boolean(rawInv.assignedPortId) ||
          (Array.isArray(rawInv.assignedPortIds) && rawInv.assignedPortIds.length > 0) ||
          (Array.isArray(rawInv.assignedVesselIds) && rawInv.assignedVesselIds.length > 0) ||
          !rawInv.department ||
          rawInv.department === 'Chưa phân công đơn vị';

        if (needsInviteUpsert) {
          await upsertGmailInvite(
            {
              email: normalizedEmail,
              role: 'ADMIN',
              fullName:
                sanitizeString(rawInv?.fullName, 150) || defaults?.fullName || normalizedEmail,
              department: SUPER_ADMIN_DEFAULT_DEPARTMENT,
              phone: sanitizeString(rawInv?.phone, 30) || defaults?.phone || '',
              assignedVesselIds: [],
              assignedPortId: '',
              assignedPortIds: [],
              notes:
                sanitizeString(rawInv?.notes, 500) ||
                'Tài khoản Quản trị hệ thống gốc đồng nhất toàn hệ thống',
              status: 'ACTIVE',
            },
            actorEmail
          );
          syncedCount += 1;
        }
      } catch (err) {
        console.warn(`Could not upsert super admin pre-assignment for ${normalizedEmail}:`, err);
      }
    }
  }

  return syncedCount;
}
