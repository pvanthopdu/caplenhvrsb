/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo } from 'react';
import { PortLocation, UserAccount, UserRole, Vessel } from '../types';
import { repository } from '../services/repository';
import {
  SUPER_ADMIN_EMAIL,
  SUPER_ADMIN_EMAILS,
  SUPER_ADMIN_DEFAULT_DEPARTMENT,
  isSuperAdminEmail,
  isValidGmailInviteEmail,
  subscribeAllGmailUsers,
  subscribeAllGmailInvites,
  assignUserPermissions,
  upsertGmailInvite,
  toggleGmailUserStatus,
  toggleGmailInviteStatus,
  deleteGmailUser,
  deleteGmailInvite,
  syncSuperAdminAccountsInFirestore,
} from '../services/firebaseAuthService';
import { syncRoleNotificationDirectory } from '../services/emailNotificationService';
import { getUserAssignedPortIds } from '../utils/userPermissions';
import { formatDateTime, getRoleName } from '../utils/formatters';
import { PaginationBar, usePagination } from '../components/PaginationBar';
import {
  Users,
  Search,
  Filter,
  Shield,
  ShieldAlert,
  Edit,
  Trash2,
  Lock,
  Unlock,
  CheckCircle2,
  AlertTriangle,
  Download,
  Phone,
  Ship,
  X,
  UserCheck,
  UserX,
  UserPlus,
  Clock,
  Info,
  Mail,
  Loader2,
} from 'lucide-react';
import { CoastalPageHero } from '../components/CoastalPageHero';

interface UserManagementPageProps {
  currentUser: UserAccount;
  onNavigate: (page: string) => void;
}

export const UserManagementPage: React.FC<UserManagementPageProps> = ({ currentUser, onNavigate }) => {
  const [signedInUsers, setSignedInUsers] = useState<UserAccount[]>([]);
  const [preAssignedInvites, setPreAssignedInvites] = useState<UserAccount[]>([]);
  const [loadingUsers, setLoadingUsers] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string>('');
  const vessels: Vessel[] = repository.getVessels();

  const isSuperAdmin = isSuperAdminEmail(currentUser.email);
  const canManageUsers = isSuperAdmin || currentUser.role === 'ADMIN';
  const superAdminLabel = SUPER_ADMIN_EMAILS.join(', ');

  const [invitesLoaded, setInvitesLoaded] = useState<boolean>(false);
  const hasSyncedSuperAdminsRef = React.useRef<boolean>(false);

  // Subscribe to real-time Firestore Gmail users & pre-assigned Gmail invites
  useEffect(() => {
    setLoadingUsers(true);
    setInvitesLoaded(false);
    hasSyncedSuperAdminsRef.current = false;
    setLoadError('');
    const unsubUsers = subscribeAllGmailUsers(
      currentUser.email,
      currentUser.uid || currentUser.id,
      (liveUsers) => {
        setSignedInUsers(liveUsers);
        setLoadingUsers(false);
      },
      (err) => {
        console.error('Error loading Gmail users:', err);
        setLoadError(
          `Không thể tải danh sách tài khoản Gmail. Chỉ quản trị hệ thống (${superAdminLabel}) mới có quyền xem toàn bộ danh sách.`
        );
        setLoadingUsers(false);
      }
    );

    const unsubInvites = subscribeAllGmailInvites(
      currentUser.email,
      (liveInvites) => {
        setPreAssignedInvites(liveInvites);
        setInvitesLoaded(true);
      },
      (err) => {
        console.warn('Could not load pre-assigned Gmail invites:', err);
        setInvitesLoaded(true);
      }
    );

    return () => {
      unsubUsers();
      unsubInvites();
    };
  }, [currentUser.email, currentUser.uid, currentUser.id, superAdminLabel]);

  // Tự động đồng nhất 2 tài khoản Quản trị gốc (hanh.atgtqn@gmail.com & pvantho@gmail.com) và dọn tài khoản cũ trên Firestore
  useEffect(() => {
    if (!isSuperAdmin || loadingUsers || !invitesLoaded || hasSyncedSuperAdminsRef.current) {
      return;
    }
    hasSyncedSuperAdminsRef.current = true;
    void syncSuperAdminAccountsInFirestore(
      signedInUsers,
      preAssignedInvites,
      currentUser.email || SUPER_ADMIN_EMAIL
    );
  }, [isSuperAdmin, loadingUsers, invitesLoaded, signedInUsers, preAssignedInvites, currentUser.email]);

  // Unified list: active/logged-in users + pre-assigned invites whose email hasn't logged in yet
  const users = useMemo(() => {
    const signedInEmails = new Set(
      signedInUsers.map((u) => (u.email || '').trim().toLowerCase()).filter(Boolean)
    );
    const pendingInvites = preAssignedInvites.filter(
      (inv) => !signedInEmails.has((inv.email || '').trim().toLowerCase())
    );
    const combined = [...signedInUsers, ...pendingInvites];
    combined.sort((a, b) => {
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
    return combined;
  }, [signedInUsers, preAssignedInvites]);

  // Tự động đồng bộ danh bạ email phân quyền (Ban Quản lý cảng, Chuyên viên, Trưởng phòng ATGT) lên máy chủ & shared_state/config
  useEffect(() => {
    if (!isSuperAdmin || loadingUsers || !invitesLoaded) return;
    void syncRoleNotificationDirectory(users);
  }, [isSuperAdmin, loadingUsers, invitesLoaded, users]);

  // Search & Filter state
  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  // Modal states
  const [showAddModal, setShowAddModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [selectedUser, setSelectedUser] = useState<UserAccount | null>(null);
  const [saving, setSaving] = useState(false);

  const [ports, setPorts] = useState<PortLocation[]>(() => repository.getPorts());
  useEffect(() => {
    return repository.subscribe(() => {
      setPorts(repository.getPorts());
    });
  }, []);

  const defaultPortId = ports[0]?.id || 'PORT-01';
  const getPortDisplayLabel = (portId?: string) => {
    if (!portId) return '';
    if (portId === 'ALL') return 'Cả 2 đảo (Đảo Lớn & Đảo Bé)';
    const matched = ports.find((p) => p.id === portId);
    return matched ? matched.name : portId;
  };

  // Form states (shared shape for edit modal)
  const [formData, setFormData] = useState({
    fullName: '',
    email: '',
    phone: '',
    role: 'OFFICER' as UserRole,
    department: '',
    status: 'ACTIVE' as 'ACTIVE' | 'LOCKED',
    assignedVesselIds: [] as string[],
    assignedPortIds: [] as string[],
    notes: '',
  });

  // Form state for Add Pre-Assigned Gmail Modal
  const [addFormData, setAddFormData] = useState({
    email: '',
    role: 'OFFICER' as UserRole,
    fullName: '',
    phone: '',
    department: 'Phòng An toàn giao thông - Sở Xây dựng',
    assignedVesselIds: [] as string[],
    assignedPortIds: [] as string[],
    notes: '',
  });

  // Alerts & Notifications
  const [notification, setNotification] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [formError, setFormError] = useState('');
  const [addFormError, setAddFormError] = useState('');

  const showToast = (type: 'success' | 'error', message: string) => {
    setNotification({ type, message });
    setTimeout(() => {
      setNotification((curr) => (curr?.message === message ? null : curr));
    }, 4500);
  };

  // Filtered users list
  const filteredUsers = useMemo(() => {
    return users.filter((u) => {
      const matchSearch =
        u.fullName.toLowerCase().includes(searchTerm.toLowerCase()) ||
        u.username.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (u.email && u.email.toLowerCase().includes(searchTerm.toLowerCase())) ||
        (u.phone && u.phone.includes(searchTerm)) ||
        (u.department && u.department.toLowerCase().includes(searchTerm.toLowerCase()));

      const matchRole = roleFilter === 'ALL' || u.role === roleFilter;
      const matchStatus =
        statusFilter === 'ALL' ||
        (statusFilter === 'PRE_ASSIGNED' && Boolean(u.isPreAssigned)) ||
        (statusFilter === 'ACTIVE' && !u.isPreAssigned && u.status !== 'LOCKED') ||
        (statusFilter === 'LOCKED' && u.status === 'LOCKED');

      return matchSearch && matchRole && matchStatus;
    });
  }, [users, searchTerm, roleFilter, statusFilter]);

  const pagination = usePagination(
    filteredUsers,
    `${searchTerm.trim().toLowerCase()}|${roleFilter}|${statusFilter}`
  );

  // Statistics
  const stats = useMemo(() => {
    const total = users.length;
    const unassigned = users.filter((u) => !u.isPreAssigned && u.role === 'UNASSIGNED').length;
    const preAssigned = users.filter((u) => Boolean(u.isPreAssigned)).length;
    const active = users.filter((u) => !u.isPreAssigned && u.status !== 'LOCKED' && u.role !== 'UNASSIGNED').length;
    const locked = users.filter((u) => u.status === 'LOCKED').length;
    const captains = users.filter((u) => u.role === 'CAPTAIN').length;
    return { total, unassigned, preAssigned, active, locked, captains };
  }, [users]);

  const getDefaultDepartmentForRole = (role: UserRole): string => {
    switch (role) {
      case 'UNASSIGNED':
        return 'Chưa phân công đơn vị';
      case 'ADMIN':
        return 'Sở Xây dựng';
      case 'LEADER':
        return 'Lãnh đạo Sở Xây dựng tỉnh Quảng Ngãi';
      case 'DEPT_HEAD':
        return 'Phòng An toàn giao thông - Sở Xây dựng';
      case 'OFFICER':
        return 'Phòng An toàn giao thông - Sở Xây dựng';
      case 'CLERK':
        return 'Văn phòng Sở Xây dựng (Bộ phận Văn thư)';
      case 'PORT_STAFF':
        return 'Ban Quản lý Cảng và Cảng vụ Thủy nội địa Lý Sơn';
      case 'CAPTAIN':
        return 'Hợp tác xã Vận tải Thủy bộ Lý Sơn';
      case 'DUTY_OFFICER':
        return 'Tổ Thường trực Trực ban ngoài giờ - Phòng ATGT';
      case 'VERIFIER':
        return 'Đồn Biên phòng Cửa khẩu Cảng Lý Sơn';
      case 'BP_TRUC':
        return repository.getBpConfig().unitDisplayName || 'Đồn Biên phòng Lý Sơn';
      case 'BP_CHIHUY':
        return repository.getBpConfig().unitDisplayName || 'Đồn Biên phòng Lý Sơn';
      default:
        return 'Sở Xây dựng tỉnh Quảng Ngãi';
    }
  };

  // Open Add Pre-Assigned Gmail Modal
  const handleOpenAddModal = () => {
    setAddFormError('');
    setAddFormData({
      email: '',
      role: 'OFFICER',
      fullName: '',
      phone: '',
      department: getDefaultDepartmentForRole('OFFICER'),
      assignedVesselIds: [],
      assignedPortIds: [],
      notes: '',
    });
    setShowAddModal(true);
  };

  // Create or Update Pre-Assigned Gmail Account
  const handleCreateGmailAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddFormError('');

    const normalizedEmail = addFormData.email.trim().toLowerCase();
    if (!isValidGmailInviteEmail(normalizedEmail)) {
      setAddFormError('Vui lòng nhập đúng định dạng địa chỉ Gmail / Google Workspace (VD: nguyenvana@gmail.com).');
      return;
    }

    if (isSuperAdminEmail(normalizedEmail) && addFormData.role !== 'ADMIN') {
      setAddFormError(`Tài khoản quản trị gốc (${normalizedEmail}) luôn giữ vai trò Quản trị hệ thống.`);
      return;
    }

    const isPortBoundRole = ['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(addFormData.role);
    const cleanedPortIds = isPortBoundRole
      ? Array.from(new Set(addFormData.assignedPortIds.filter(Boolean)))
      : [];
    if (isPortBoundRole && cleanedPortIds.length === 0) {
      setAddFormError('Vui lòng chọn ít nhất 1 bến phụ trách cho tài khoản này.');
      return;
    }

    const adminEmail = currentUser.email || SUPER_ADMIN_EMAIL;
    const existingSignedIn = signedInUsers.find(
      (u) => (u.email || '').trim().toLowerCase() === normalizedEmail
    );

    setSaving(true);
    try {
      const resolvedDepartment =
        addFormData.department.trim() || getDefaultDepartmentForRole(addFormData.role);
      const resolvedPortIds = cleanedPortIds;
      const resolvedPortId = resolvedPortIds[0] || '';
      const resolvedVesselIds = addFormData.role === 'CAPTAIN' ? addFormData.assignedVesselIds : [];

      if (existingSignedIn) {
        await assignUserPermissions(
          existingSignedIn.uid || existingSignedIn.id,
          {
            role: addFormData.role,
            fullName: addFormData.fullName.trim() || existingSignedIn.fullName || normalizedEmail.split('@')[0],
            department: resolvedDepartment,
            phone: addFormData.phone.trim() || existingSignedIn.phone || '',
            assignedVesselIds: resolvedVesselIds,
            assignedPortId: resolvedPortId,
            assignedPortIds: resolvedPortIds,
            notes: addFormData.notes.trim() || existingSignedIn.notes || '',
            status: 'ACTIVE',
          },
          adminEmail
        );

        repository.addAuditLog({
          userId: currentUser.id,
          userName: currentUser.fullName,
          userRole: currentUser.role,
          action: 'PHÂN_QUYỀN_TÀI_KHOẢN_GMAIL',
          targetType: 'SYSTEM',
          details: `Cập nhật trực tiếp phân quyền cho Gmail đã đăng nhập ${normalizedEmail} thành ${getRoleName(
            addFormData.role
          )} (${addFormData.role}).`,
        });

        setShowAddModal(false);
        showToast(
          'success',
          `Tài khoản ${normalizedEmail} đã có trong hệ thống — đã cập nhật ngay vai trò "${getRoleName(addFormData.role)}".`
        );
      } else {
        const result = await upsertGmailInvite(
          {
            email: normalizedEmail,
            role: addFormData.role,
            fullName: addFormData.fullName.trim(),
            department: resolvedDepartment,
            phone: addFormData.phone.trim(),
            assignedVesselIds: resolvedVesselIds,
            assignedPortId: resolvedPortId,
            assignedPortIds: resolvedPortIds,
            notes: addFormData.notes.trim(),
            status: 'ACTIVE',
          },
          adminEmail
        );

        repository.addAuditLog({
          userId: currentUser.id,
          userName: currentUser.fullName,
          userRole: currentUser.role,
          action: 'THÊM_GMAIL_PHÂN_QUYỀN_TRƯỚC',
          targetType: 'SYSTEM',
          details: `${result.isUpdate ? 'Cập nhật' : 'Thêm mới'} Gmail phân quyền trước ${normalizedEmail} với vai trò ${getRoleName(
            addFormData.role
          )} (${addFormData.role}) tại ${resolvedDepartment}.`,
        });

        setShowAddModal(false);
        showToast(
          'success',
          `Đã ${result.isUpdate ? 'cập nhật' : 'thêm'} Gmail ${normalizedEmail} (${getRoleName(
            addFormData.role
          )}). Người dùng có thể bấm "Đăng nhập bằng Gmail" để vào thẳng hệ thống.`
        );
      }
    } catch (err: any) {
      setAddFormError(err?.message || 'Không thể lưu tài khoản Gmail. Vui lòng kiểm tra quyền quản trị.');
    } finally {
      setSaving(false);
    }
  };

  // Open Role Assignment / Edit Modal
  const handleOpenEdit = (user: UserAccount) => {
    setSelectedUser(user);
    setFormError('');
    const isRowSuperAdmin = isSuperAdminEmail(user.email);
    const initialRole: UserRole = isRowSuperAdmin
      ? 'ADMIN'
      : user.role === 'UNASSIGNED'
      ? 'OFFICER'
      : user.role;
    const isDefaultUnassignedDept = !user.department || user.department === 'Chưa phân công đơn vị';
    setFormData({
      fullName: user.fullName,
      email: user.email || '',
      phone: user.phone || '',
      role: initialRole,
      department: isDefaultUnassignedDept
        ? isRowSuperAdmin
          ? SUPER_ADMIN_DEFAULT_DEPARTMENT
          : getDefaultDepartmentForRole(initialRole)
        : user.department,
      status: isRowSuperAdmin ? 'ACTIVE' : user.status === 'LOCKED' ? 'LOCKED' : 'ACTIVE',
      assignedVesselIds: isRowSuperAdmin ? [] : user.assignedVesselIds || [],
      assignedPortIds: (() => {
        if (isRowSuperAdmin || !['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(initialRole)) {
          return [];
        }
        if (Array.isArray(user.assignedPortIds) && user.assignedPortIds.length > 0) {
          return user.assignedPortIds.filter((id) => id && id !== 'ALL');
        }
        if (user.assignedPortId === 'ALL') {
          return ports.map((p) => p.id);
        }
        if (user.assignedPortId) {
          return [user.assignedPortId];
        }
        return [defaultPortId];
      })(),
      notes: user.notes || '',
    });
    setShowEditModal(true);
  };

  const handleOpenDelete = (user: UserAccount) => {
    if (isSuperAdminEmail(user.email)) {
      showToast('error', `Không thể xóa tài khoản quản trị hệ thống gốc (${user.email}).`);
      return;
    }
    setSelectedUser(user);
    setShowDeleteModal(true);
  };

  // Save Role Assignment to Firestore (works for both active users & pre-assigned Gmail invites)
  const handleUpdateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUser) return;
    setFormError('');

    const trimmedName = formData.fullName.trim();
    if (!trimmedName && !selectedUser.isPreAssigned) {
      setFormError('Vui lòng nhập họ và tên người dùng.');
      return;
    }

    setSaving(true);
    try {
      const targetEmail = (selectedUser.email || formData.email || '').trim().toLowerCase();
      const isTargetSuperAdmin = isSuperAdminEmail(targetEmail);
      const effectiveRole: UserRole = isTargetSuperAdmin ? 'ADMIN' : formData.role;
      const effectiveStatus: 'ACTIVE' | 'LOCKED' = isTargetSuperAdmin ? 'ACTIVE' : formData.status;
      const isPortBoundRole = !isTargetSuperAdmin && ['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(effectiveRole);
      const resolvedPortIds = isPortBoundRole
        ? Array.from(new Set(formData.assignedPortIds.filter(Boolean)))
        : [];
      if (isPortBoundRole && resolvedPortIds.length === 0) {
        setFormError('Vui lòng chọn ít nhất 1 bến phụ trách cho tài khoản này.');
        setSaving(false);
        return;
      }

      const resolvedDepartment =
        formData.department.trim() ||
        (isTargetSuperAdmin ? SUPER_ADMIN_DEFAULT_DEPARTMENT : getDefaultDepartmentForRole(effectiveRole));
      const resolvedVesselIds =
        !isTargetSuperAdmin && effectiveRole === 'CAPTAIN' ? formData.assignedVesselIds : [];
      const resolvedPortId = resolvedPortIds[0] || '';

      if (selectedUser.isPreAssigned) {
        await upsertGmailInvite(
          {
            email: selectedUser.email || formData.email,
            role: effectiveRole,
            fullName: trimmedName,
            department: resolvedDepartment,
            phone: formData.phone.trim(),
            assignedVesselIds: resolvedVesselIds,
            assignedPortId: resolvedPortId,
            assignedPortIds: resolvedPortIds,
            notes: formData.notes.trim(),
            status: effectiveStatus,
          },
          currentUser.email || SUPER_ADMIN_EMAIL
        );
      } else {
        const targetUid = selectedUser.uid || selectedUser.id;
        await assignUserPermissions(
          targetUid,
          {
            role: effectiveRole,
            fullName: trimmedName,
            department: resolvedDepartment,
            phone: formData.phone.trim(),
            assignedVesselIds: resolvedVesselIds,
            assignedPortId: resolvedPortId,
            assignedPortIds: resolvedPortIds,
            notes: formData.notes.trim(),
            status: effectiveStatus,
          },
          currentUser.email || SUPER_ADMIN_EMAIL
        );
      }

      repository.addAuditLog({
        userId: currentUser.id,
        userName: currentUser.fullName,
        userRole: currentUser.role,
        action: 'PHÂN_QUYỀN_TÀI_KHOẢN_GMAIL',
        targetType: 'SYSTEM',
        details: `Phân quyền Gmail ${selectedUser.email || selectedUser.fullName} thành vai trò ${getRoleName(
          effectiveRole
        )} (${effectiveRole}) tại ${resolvedDepartment}.`,
      });

      setShowEditModal(false);
      showToast(
        'success',
        `Đã phân quyền tài khoản ${selectedUser.email} thành "${getRoleName(effectiveRole)}".`
      );
    } catch (err: any) {
      setFormError(err?.message || 'Không thể lưu phân quyền lên hệ thống.');
    } finally {
      setSaving(false);
    }
  };

  // Lock / Unlock account in Firestore
  const handleToggleStatus = async (user: UserAccount) => {
    if (isSuperAdminEmail(user.email)) {
      showToast('error', `Không thể khóa tài khoản quản trị hệ thống gốc (${user.email}).`);
      return;
    }
    const nextStatus = user.status === 'LOCKED' ? 'ACTIVE' : 'LOCKED';
    try {
      if (user.isPreAssigned) {
        await toggleGmailInviteStatus(user.id, nextStatus);
      } else {
        await toggleGmailUserStatus(user.uid || user.id, nextStatus);
      }
      repository.addAuditLog({
        userId: currentUser.id,
        userName: currentUser.fullName,
        userRole: currentUser.role,
        action: nextStatus === 'LOCKED' ? 'KHÓA_TÀI_KHOẢN' : 'MỞ_KHÓA_TÀI_KHOẢN',
        targetType: 'SYSTEM',
        details: `${nextStatus === 'LOCKED' ? 'Khóa' : 'Mở khóa'} tài khoản Gmail ${user.email} (${user.fullName}).`,
      });
      showToast(
        'success',
        `Đã ${nextStatus === 'LOCKED' ? 'khóa' : 'mở khóa'} tài khoản "${user.email}" thành công.`
      );
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể thay đổi trạng thái tài khoản.');
    }
  };

  // Delete user profile or pre-assigned invite in Firestore
  const handleConfirmDelete = async () => {
    if (!selectedUser) return;
    if (isSuperAdminEmail(selectedUser.email)) {
      setShowDeleteModal(false);
      showToast('error', `Không thể xóa tài khoản quản trị hệ thống gốc (${selectedUser.email}).`);
      return;
    }
    setSaving(true);
    try {
      if (selectedUser.isPreAssigned) {
        await deleteGmailInvite(selectedUser.id);
      } else {
        await deleteGmailUser(selectedUser.uid || selectedUser.id);
      }
      repository.addAuditLog({
        userId: currentUser.id,
        userName: currentUser.fullName,
        userRole: currentUser.role,
        action: selectedUser.isPreAssigned ? 'THU_HỒI_GMAIL_PHÂN_QUYỀN_TRƯỚC' : 'XÓA_TÀI_KHOẢN_GMAIL',
        targetType: 'SYSTEM',
        details: `Đã xóa hồ sơ phân quyền của ${selectedUser.email} (${selectedUser.fullName}).`,
      });
      setShowDeleteModal(false);
      showToast('success', `Đã xóa tài khoản "${selectedUser.email}" khỏi danh sách phân quyền.`);
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể xóa tài khoản.');
    } finally {
      setSaving(false);
    }
  };

  // Export CSV
  const handleExportCSV = () => {
    const header = ['UID,Họ và tên,Email Gmail,Vai trò,Đơn vị,Số điện thoại,Trạng thái,Đăng nhập gần nhất'];
    const rows = users.map((u) =>
      [
        `"${u.isPreAssigned ? 'PRE_ASSIGNED' : u.id}"`,
        `"${u.fullName}"`,
        `"${u.email || ''}"`,
        `"${getRoleName(u.role)}"`,
        `"${u.department}"`,
        `"${u.phone || ''}"`,
        `"${
          u.status === 'LOCKED'
            ? 'Đã khóa'
            : u.isPreAssigned
            ? 'Chờ đăng nhập lần đầu'
            : u.role === 'UNASSIGNED'
            ? 'Chờ phân quyền'
            : 'Đang hoạt động'
        }"`,
        `"${u.lastLogin || 'Chưa đăng nhập'}"`,
      ].join(',')
    );

    const csvContent = 'data:text/csv;charset=utf-8,\uFEFF' + [header, ...rows].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `Phan_quyen_Gmail_VRSB_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('success', 'Đã xuất danh sách tài khoản Gmail sang tệp CSV.');
  };

  const getRoleBadgeStyle = (role: UserRole) => {
    switch (role) {
      case 'UNASSIGNED':
        return 'bg-amber-100 text-amber-900 border-amber-300';
      case 'ADMIN':
        return 'bg-purple-100 text-purple-800 border-purple-200';
      case 'LEADER':
        return 'bg-rose-100 text-rose-800 border-rose-200';
      case 'DEPT_HEAD':
        return 'bg-blue-100 text-blue-800 border-blue-200';
      case 'OFFICER':
        return 'bg-sky-100 text-sky-800 border-sky-200';
      case 'CLERK':
        return 'bg-teal-100 text-teal-800 border-teal-200';
      case 'PORT_STAFF':
        return 'bg-emerald-100 text-emerald-800 border-emerald-200';
      case 'CAPTAIN':
        return 'bg-cyan-100 text-cyan-800 border-cyan-200';
      case 'DUTY_OFFICER':
        return 'bg-indigo-100 text-indigo-800 border-indigo-200';
      case 'VERIFIER':
        return 'bg-slate-100 text-slate-800 border-slate-300';
      case 'BP_TRUC':
        return 'bg-emerald-100 text-emerald-900 border-emerald-300';
      case 'BP_CHIHUY':
        return 'bg-teal-100 text-teal-900 border-teal-300';
      default:
        return 'bg-gray-100 text-gray-800 border-gray-200';
    }
  };

  return (
    <div className="space-y-6">
      {/* THÔNG BÁO TOAST */}
      {notification && (
        <div
          className={`p-4 rounded-xl border flex items-center justify-between shadow-md transition-all ${
            notification.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
              : 'bg-red-50 border-red-300 text-red-900'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {notification.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-red-600 shrink-0" />
            )}
            <span className="text-xs sm:text-sm font-semibold">{notification.message}</span>
          </div>
          <button
            onClick={() => setNotification(null)}
            className="text-slate-400 hover:text-slate-700 cursor-pointer p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* HEADER QUẢN TRỊ PHÂN QUYỀN GMAIL */}
      <CoastalPageHero
        title="Phân quyền Tài khoản Đăng nhập Gmail"
        subtitle={`Quản trị hệ thống (${superAdminLabel}) thêm tài khoản phân quyền trước theo Gmail hoặc duyệt phân quyền sau khi người dùng đăng nhập.`}
        icon={<Users className="w-7 h-7" />}
        badge={
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/20 text-white border border-white/30 text-[11px] font-bold">
            Quản trị người dùng &amp; Phân quyền Gmail
          </span>
        }
        rightContent={
          <div className="flex items-center gap-2 flex-wrap">
            {canManageUsers && (
              <button
                type="button"
                onClick={handleOpenAddModal}
                className="px-4 py-2.5 text-xs font-extrabold bg-[#fde047] hover:bg-[#facc15] text-[#07244d] rounded-full transition flex items-center gap-2 shadow-sm cursor-pointer whitespace-nowrap shrink-0"
                title="Thêm địa chỉ Gmail và phân quyền trước để người dùng đăng nhập vào thẳng hệ thống"
              >
                <UserPlus className="w-4 h-4" />
                <span>Thêm tài khoản Gmail</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleExportCSV}
              disabled={users.length === 0}
              className="px-4 py-2.5 text-xs font-extrabold bg-white hover:bg-blue-50 disabled:opacity-50 text-[#072b61] rounded-full transition flex items-center gap-2 shadow-sm cursor-pointer whitespace-nowrap shrink-0"
              title="Xuất danh sách sang Excel/CSV"
            >
              <Download className="w-4 h-4 text-[#0d62e8]" />
              <span>Xuất CSV</span>
            </button>
          </div>
        }
      />

      {/* CẢNH BÁO TÀI KHOẢN GMAIL MỚI ĐĂNG NHẬP CHỜ PHÂN QUYỀN */}
      {stats.unassigned > 0 && (
        <div className="p-4 bg-amber-50 border border-amber-300 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-extrabold text-amber-950">
                Có {stats.unassigned} tài khoản Gmail mới đăng nhập đang chờ phân quyền
              </h3>
              <p className="text-xs text-amber-900 mt-0.5">
                Các tài khoản này đang bị chặn toàn bộ thao tác trên hệ thống cho đến khi bạn gán vai trò phù hợp.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setRoleFilter('UNASSIGNED')}
            className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl transition shrink-0 cursor-pointer"
          >
            Lọc tài khoản chờ phân quyền ({stats.unassigned})
          </button>
        </div>
      )}

      {/* CẢNH BÁO NẾU KHÔNG PHẢI QUẢN TRỊ VIÊN GỐC */}
      {!isSuperAdmin && !loadError && (
        <div className="p-4 bg-blue-50 border border-blue-200 rounded-2xl flex items-start gap-3 text-xs text-blue-900">
          <Info className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
          <p>
            Quyền liệt kê và phân quyền tập trung tất cả tài khoản Gmail được bảo vệ cho quản trị viên gốc{' '}
            <strong className="font-mono">{superAdminLabel}</strong>.
          </p>
        </div>
      )}

      {/* THẺ THỐNG KÊ (STATS CARDS) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3 sm:gap-4 tabular-nums">
        <div className="bg-white/95 p-4 rounded-[20px] border border-[#dce8f7] shadow-[0_10px_28px_-14px_rgba(10,60,130,0.16)] flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold text-[#526c93] uppercase tracking-wider">Tổng tài khoản Gmail</p>
            <p className="text-2xl font-black text-[#07244d] mt-0.5">{stats.total}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-[#edf4fe] text-[#0d62e8] flex items-center justify-center">
            <Users className="w-5 h-5" />
          </div>
        </div>

        <div
          onClick={() => setRoleFilter(roleFilter === 'UNASSIGNED' ? 'ALL' : 'UNASSIGNED')}
          className={`p-4 rounded-[20px] border shadow-[0_10px_28px_-14px_rgba(10,60,130,0.16)] flex items-center justify-between cursor-pointer transition ${
            stats.unassigned > 0
              ? 'bg-amber-50/90 border-amber-300 hover:bg-amber-100/80'
              : 'bg-white/95 border-[#dce8f7] hover:bg-[#f4f8ff]'
          }`}
        >
          <div>
            <p className="text-[11px] font-bold text-amber-800 uppercase tracking-wider">Chờ phân quyền</p>
            <p className="text-2xl font-black text-amber-700 mt-0.5">{stats.unassigned}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center">
            <ShieldAlert className="w-5 h-5" />
          </div>
        </div>

        <div
          onClick={() => setStatusFilter(statusFilter === 'PRE_ASSIGNED' ? 'ALL' : 'PRE_ASSIGNED')}
          className={`p-4 rounded-[20px] border shadow-[0_10px_28px_-14px_rgba(10,60,130,0.16)] flex items-center justify-between cursor-pointer transition ${
            statusFilter === 'PRE_ASSIGNED'
              ? 'bg-sky-50 border-sky-400'
              : 'bg-white/95 border-[#dce8f7] hover:bg-[#f4f8ff]'
          }`}
        >
          <div>
            <p className="text-[11px] font-bold text-[#526c93] uppercase tracking-wider">Cấp trước theo Gmail</p>
            <p className="text-2xl font-black text-sky-600 mt-0.5">{stats.preAssigned}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center">
            <Mail className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white/95 p-4 rounded-[20px] border border-[#dce8f7] shadow-[0_10px_28px_-14px_rgba(10,60,130,0.16)] flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold text-[#526c93] uppercase tracking-wider">Đã kích hoạt</p>
            <p className="text-2xl font-black text-emerald-600 mt-0.5">{stats.active}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
            <UserCheck className="w-5 h-5" />
          </div>
        </div>

        <div className="sm:col-span-2 lg:col-span-1 bg-white/95 p-4 rounded-[20px] border border-[#dce8f7] shadow-[0_10px_28px_-14px_rgba(10,60,130,0.16)] flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold text-[#526c93] uppercase tracking-wider">Thuyền trưởng / Khóa</p>
            <p className="text-2xl font-black text-[#0d62e8] mt-0.5">
              {stats.captains}
              <span className="text-sm font-bold text-rose-600 ml-1.5">/ {stats.locked}</span>
            </p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-[#edf4fe] text-[#0d62e8] flex items-center justify-center">
            <Ship className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* THANH TÌM KIẾM VÀ BỘ LỌC */}
      <div className="bg-white/95 p-4 rounded-[20px] border border-[#dce8f7] shadow-[0_10px_28px_-14px_rgba(10,60,130,0.16)] space-y-3 sm:space-y-0 sm:flex sm:items-center sm:gap-3 justify-between">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Tìm theo họ tên, địa chỉ Gmail, số điện thoại, đơn vị..."
            className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Lọc vai trò */}
          <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5 text-xs">
            <Filter className="w-3.5 h-3.5 text-slate-500" />
            <select
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value)}
              className="bg-transparent text-slate-700 font-semibold focus:outline-none cursor-pointer"
            >
              <option value="ALL">Tất cả vai trò ({users.length})</option>
              <option value="UNASSIGNED">⏳ Chờ phân quyền ({stats.unassigned})</option>
              <option value="ADMIN">Quản trị viên (ADMIN)</option>
              <option value="LEADER">Lãnh đạo Sở (LEADER)</option>
              <option value="DEPT_HEAD">Trưởng phòng ATGT (DEPT_HEAD)</option>
              <option value="OFFICER">Chuyên viên Sở (OFFICER)</option>
              <option value="CLERK">Văn thư Sở (CLERK)</option>
              <option value="PORT_STAFF">Nhân viên BQL Cảng (PORT_STAFF)</option>
              <option value="CAPTAIN">Thuyền trưởng (CAPTAIN)</option>
              <option value="DUTY_OFFICER">Trực ngoài giờ (DUTY_OFFICER)</option>
              <option value="BP_TRUC">Cán bộ trực Biên phòng (BP_TRUC)</option>
              <option value="BP_CHIHUY">Chỉ huy Đồn Biên phòng (BP_CHIHUY)</option>
              <option value="VERIFIER">Người xác thực (VERIFIER)</option>
            </select>
          </div>

          {/* Lọc trạng thái */}
          <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5 text-xs">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="bg-transparent text-slate-700 font-semibold focus:outline-none cursor-pointer"
            >
              <option value="ALL">Tất cả trạng thái</option>
              <option value="ACTIVE">Đang hoạt động</option>
              <option value="PRE_ASSIGNED">Chờ đăng nhập lần đầu ({stats.preAssigned})</option>
              <option value="LOCKED">Đã bị khóa</option>
            </select>
          </div>

          {(searchTerm || roleFilter !== 'ALL' || statusFilter !== 'ALL') && (
            <button
              onClick={() => {
                setSearchTerm('');
                setRoleFilter('ALL');
                setStatusFilter('ALL');
              }}
              className="px-2.5 py-1.5 text-xs text-blue-600 hover:text-blue-800 font-semibold hover:underline cursor-pointer"
            >
              Xóa bộ lọc
            </button>
          )}
        </div>
      </div>

      {/* DANH SÁCH BẢNG TÀI KHOẢN GMAIL */}
      <div className="bg-white/95 rounded-[20px] sm:rounded-[24px] border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] overflow-hidden">
        <div className="p-4 sm:px-5 border-b border-[#dce8f7] flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <h3 className="font-extrabold text-[#07244d] text-sm">
              Danh sách tài khoản Gmail ({filteredUsers.length})
            </h3>
            <span className="text-xs text-[#526c93]">
              • Cập nhật thời gian thực từ Firebase Authentication & Firestore
            </span>
          </div>
          <span className="text-[11px] text-[#526c93]">
            Quản trị hiện tại: <strong className="text-[#07244d]">{currentUser.email}</strong>
          </span>
        </div>

        {loadingUsers ? (
          <div className="p-12 text-center text-slate-500 flex flex-col items-center gap-2">
            <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
            <p className="text-xs font-semibold">Đang tải danh sách tài khoản Gmail...</p>
          </div>
        ) : loadError ? (
          <div className="p-8 text-center text-red-700 space-y-2">
            <AlertTriangle className="w-8 h-8 mx-auto text-red-500" />
            <p className="text-xs font-bold">{loadError}</p>
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="p-12 text-center text-slate-500 space-y-2">
            <UserX className="w-10 h-10 mx-auto text-slate-300" />
            <p className="text-sm font-semibold text-slate-700">Không tìm thấy tài khoản Gmail phù hợp</p>
            <p className="text-xs text-slate-400">
              Khi người dùng mới đăng nhập bằng tài khoản Gmail, tài khoản sẽ tự động xuất hiện tại đây để phân quyền.
            </p>
          </div>
        ) : (
          <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-xs text-slate-700">
              <thead className="bg-[#edf4fe] text-[#07244d] uppercase text-[10px] font-extrabold border-b border-[#dce8f7]">
                <tr>
                  <th className="py-3 px-4">Người dùng Gmail</th>
                  <th className="py-3 px-3">Địa chỉ Gmail</th>
                  <th className="py-3 px-3">Vai trò phân quyền</th>
                  <th className="py-3 px-3">Đơn vị / Phương tiện</th>
                  <th className="py-3 px-3">Số điện thoại</th>
                  <th className="py-3 px-3 text-center">Trạng thái</th>
                  <th className="py-3 px-3">Đăng nhập gần nhất</th>
                  <th className="py-3 px-4 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {pagination.pageItems.map((user) => {
                  const isPreAssigned = Boolean(user.isPreAssigned);
                  const isCurrent = !isPreAssigned && (user.uid || user.id) === (currentUser.uid || currentUser.id);
                  const isSuperAdminRow = isSuperAdminEmail(user.email);
                  const isLocked = user.status === 'LOCKED';
                  const isUnassigned = !isPreAssigned && user.role === 'UNASSIGNED';
                  const assignedVessels = vessels.filter((v) => user.assignedVesselIds?.includes(v.id));

                  return (
                    <tr
                      key={`${isPreAssigned ? 'inv-' : 'usr-'}${user.id}`}
                      className={`hover:bg-slate-50/80 transition ${
                        isLocked
                          ? 'bg-slate-50/50 opacity-80'
                          : isUnassigned
                          ? 'bg-amber-50/40'
                          : isPreAssigned
                          ? 'bg-sky-50/35'
                          : ''
                      }`}
                    >
                      {/* Người dùng */}
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-3">
                          <div className="relative shrink-0">
                            {user.avatar ? (
                              <img
                                src={user.avatar}
                                alt={user.fullName}
                                referrerPolicy="no-referrer"
                                className="w-9 h-9 rounded-full object-cover border border-slate-200 shadow-2xs"
                              />
                            ) : (
                              <div
                                className={`w-9 h-9 rounded-full text-white font-bold flex items-center justify-center text-xs shadow-2xs ${
                                  isPreAssigned ? 'bg-sky-600' : 'bg-blue-600'
                                }`}
                              >
                                {user.fullName.charAt(0).toUpperCase()}
                              </div>
                            )}
                            <span
                              className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 border-2 border-white rounded-full ${
                                isLocked
                                  ? 'bg-red-600'
                                  : isPreAssigned
                                  ? 'bg-sky-500'
                                  : isUnassigned
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                              }`}
                            />
                          </div>
                          <div>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-slate-900 text-xs sm:text-sm">
                                {user.fullName}
                              </span>
                              {isCurrent && (
                                <span className="text-[10px] bg-blue-100 text-blue-800 font-extrabold px-1.5 py-0.2 rounded">
                                  Bạn
                                </span>
                              )}
                              {isSuperAdminRow && (
                                <span className="text-[10px] bg-purple-100 text-purple-800 font-extrabold px-1.5 py-0.2 rounded">
                                  Quản trị gốc
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] font-mono text-slate-400 truncate max-w-[180px] block">
                              {isPreAssigned ? 'Cấp trước qua Gmail' : `UID: ${user.id}`}
                            </span>
                          </div>
                        </div>
                      </td>

                      {/* Email */}
                      <td className="py-3 px-3">
                        <div className="flex items-center gap-1.5 font-medium text-slate-800">
                          <Mail className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span className="truncate max-w-[200px]">{user.email || '—'}</span>
                        </div>
                      </td>

                      {/* Vai trò */}
                      <td className="py-3 px-3">
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${getRoleBadgeStyle(
                            user.role
                          )}`}
                        >
                          <Shield className="w-3 h-3" />
                          {getRoleName(user.role)}
                        </span>
                      </td>

                      {/* Đơn vị & Tàu / Bến gán */}
                      <td className="py-3 px-3">
                        <p className="font-semibold text-slate-800 text-[11px] max-w-[200px] truncate">
                          {user.department || 'Chưa phân công đơn vị'}
                        </p>
                        {['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(user.role) && (() => {
                          const userPorts = getUserAssignedPortIds(user);
                          if (userPorts.length === 0) return null;
                          if (userPorts.includes('ALL')) {
                            return (
                              <span className="inline-block mt-0.5 px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-[10px] font-bold text-amber-900">
                                Phạm vi: Cả 2 đảo (Đảo Lớn &amp; Đảo Bé)
                              </span>
                            );
                          }
                          return (
                            <div className="flex flex-wrap gap-1 mt-1">
                              {userPorts.map((pid) => (
                                <span
                                  key={pid}
                                  className="inline-block px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-[10px] font-bold text-amber-900"
                                >
                                  Bến: {getPortDisplayLabel(pid)}
                                </span>
                              ))}
                            </div>
                          );
                        })()}
                        {user.role === 'CAPTAIN' && assignedVessels.length > 0 && (
                          <div className="space-y-1 mt-1">
                            {assignedVessels.length > 1 && (
                              <span className="inline-block px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 text-[10px] font-extrabold">
                                Chủ sở hữu {assignedVessels.length} phương tiện
                              </span>
                            )}
                            {assignedVessels.map((v) => (
                              <div key={v.id} className="flex items-center gap-1 text-[11px] text-blue-700 font-semibold">
                                <Ship className="w-3 h-3 shrink-0" />
                                <span className="truncate max-w-[190px]">
                                  {v.name} ({v.regNumber})
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </td>

                      {/* Số điện thoại */}
                      <td className="py-3 px-3">
                        <div className="flex items-center gap-1 text-slate-700 font-mono">
                          <Phone className="w-3 h-3 text-slate-400 shrink-0" />
                          <span>{user.phone || '—'}</span>
                        </div>
                      </td>

                      {/* Trạng thái */}
                      <td className="py-3 px-3 text-center">
                        {isLocked ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-200 whitespace-nowrap">
                            <Lock className="w-2.5 h-2.5" />
                            Đã khóa
                          </span>
                        ) : isPreAssigned ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-sky-100 text-sky-900 border border-sky-300 whitespace-nowrap">
                            <Mail className="w-2.5 h-2.5" />
                            Chờ đăng nhập lần đầu
                          </span>
                        ) : isUnassigned ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300 whitespace-nowrap">
                            <Clock className="w-2.5 h-2.5" />
                            Chờ phân quyền
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200 whitespace-nowrap">
                            <CheckCircle2 className="w-2.5 h-2.5" />
                            Hoạt động
                          </span>
                        )}
                      </td>

                      {/* Đăng nhập gần nhất */}
                      <td className="py-3 px-3 text-[11px] text-slate-500 whitespace-nowrap">
                        {isPreAssigned ? (
                          <span className="text-sky-700 italic">Chưa đăng nhập</span>
                        ) : user.lastLogin ? (
                          <div className="flex items-center gap-1">
                            <Clock className="w-3 h-3 text-slate-400" />
                            <span>{formatDateTime(user.lastLogin)}</span>
                          </div>
                        ) : (
                          <span className="text-slate-400 italic">Vừa đăng nhập</span>
                        )}
                      </td>

                      {/* Hành động */}
                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => handleOpenEdit(user)}
                            className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition flex items-center gap-1 cursor-pointer ${
                              isUnassigned
                                ? 'bg-amber-600 hover:bg-amber-700 text-white shadow-2xs'
                                : 'text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200'
                            }`}
                            title={isUnassigned ? 'Phân quyền cho tài khoản Gmail này' : 'Chỉnh sửa phân quyền'}
                          >
                            <Edit className="w-3.5 h-3.5" />
                            <span>{isUnassigned ? 'Phân quyền' : 'Sửa quyền'}</span>
                          </button>

                          {!isCurrent && !isSuperAdminRow && (
                            <button
                              onClick={() => handleToggleStatus(user)}
                              className={`p-1.5 rounded-lg transition cursor-pointer ${
                                isLocked
                                  ? 'text-emerald-600 hover:bg-emerald-50'
                                  : 'text-slate-500 hover:text-red-600 hover:bg-red-50'
                              }`}
                              title={isLocked ? 'Mở khóa tài khoản' : 'Khóa tài khoản'}
                            >
                              {isLocked ? <Unlock className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                            </button>
                          )}

                          {!isCurrent && !isSuperAdminRow && (
                            <button
                              onClick={() => handleOpenDelete(user)}
                              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition cursor-pointer"
                              title="Xóa tài khoản"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <PaginationBar
            currentPage={pagination.currentPage}
            totalPages={pagination.totalPages}
            totalItems={pagination.totalItems}
            pageSize={pagination.pageSize}
            startIndex={pagination.startIndex}
            endIndex={pagination.endIndex}
            onPageChange={pagination.setCurrentPage}
            itemLabel="tài khoản"
          />
          </>
        )}
      </div>

      {/* GHI CHÚ CHÍNH SÁCH BẢO MẬT & QUYỀN TRUY CẬP */}
      <div className="p-4 bg-blue-50/70 border border-blue-200 rounded-2xl flex items-start gap-3 text-xs text-blue-900">
        <Info className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p className="font-bold">Chính sách xác thực Gmail &amp; Phân quyền Cấp lệnh VR-SB:</p>
          <p className="text-blue-800">
            • <strong>Phân quyền trước theo Gmail:</strong> Quản trị viên bấm <strong>Thêm tài khoản Gmail</strong>, chỉ cần nhập địa chỉ Gmail và chọn vai trò. Khi người dùng đăng nhập bằng đúng Gmail đó lần đầu, hệ thống tự động kích hoạt vào thẳng đúng phân quyền mà không cần tạo mật khẩu riêng.
          </p>
          <p className="text-blue-800">
            • <strong>Cán bộ Biên phòng đăng nhập = Đăng ca trực:</strong> Tài khoản có vai trò <strong>Cán bộ trực Biên phòng</strong> hoặc <strong>Chỉ huy Biên phòng</strong> đăng nhập thành công bằng Gmail sẽ tự động kích hoạt ca trực trong ngày để thực hiện ngay công tác kiểm soát xuất bến / cập bến.
          </p>
          <p className="text-blue-800">
            • <strong>Duyệt sau khi đăng nhập:</strong> Tài khoản Gmail chưa được khai báo trước khi đăng nhập lần đầu sẽ có vai trò mặc định <strong>Chờ phân quyền (UNASSIGNED)</strong> cho đến khi Quản trị hệ thống (<strong className="font-mono">{superAdminLabel}</strong>) cấp vai trò.
          </p>
          <p className="text-blue-800">
            • Mọi thao tác thêm, phân quyền, khóa và xóa tài khoản đều được lưu vào{' '}
            <button
              onClick={() => onNavigate('admin')}
              className="font-bold underline hover:text-blue-950 cursor-pointer"
            >
              Nhật ký hệ thống (Audit Logs)
            </button>
            .
          </p>
        </div>
      </div>

      {/* ============================================================== */}
      {/* MODAL: THÊM TÀI KHOẢN & PHÂN QUYỀN TRƯỚC THEO GMAIL */}
      {/* ============================================================== */}
      {showAddModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-gmail-account-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) {
              setShowAddModal(false);
            }
          }}
        >
          <div className="bg-white rounded-3xl max-w-xl w-full max-h-[90vh] overflow-y-auto shadow-2xl border border-slate-200">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between sticky top-0 bg-white z-10">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center font-bold">
                  <UserPlus className="w-5 h-5" />
                </div>
                <div>
                  <h3 id="add-gmail-account-title" className="text-base font-extrabold text-slate-900">
                    Thêm tài khoản &amp; Phân quyền trước theo Gmail
                  </h3>
                  <p className="text-xs text-slate-500">
                    Chỉ cần nhập địa chỉ Gmail và chọn vai trò — người dùng đăng nhập Google sẽ vào thẳng hệ thống
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
                aria-label="Đóng"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateGmailAccount} className="p-6 space-y-4 text-xs">
              {addFormError && (
                <div className="p-3 bg-red-50 border border-red-300 rounded-xl text-red-800 flex items-center gap-2 font-medium">
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>{addFormError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Địa chỉ Gmail (Bắt buộc) */}
                <div className="sm:col-span-2">
                  <label htmlFor="preassign-gmail-input" className="block text-slate-700 font-bold mb-1">
                    Địa chỉ Gmail / Google Workspace <span className="text-red-500">*</span>
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      id="preassign-gmail-input"
                      type="email"
                      required
                      autoFocus
                      value={addFormData.email}
                      onChange={(e) => {
                        setAddFormData({ ...addFormData, email: e.target.value });
                        if (addFormError) setAddFormError('');
                      }}
                      placeholder="VD: nguyenvana@gmail.com"
                      className="w-full pl-9 pr-3 py-2.5 border border-slate-300 rounded-xl text-sm font-semibold text-slate-900 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    />
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500">
                    Lưu ý: Địa chỉ này cần là tài khoản Google hợp lệ để người dùng đăng nhập qua nút &quot;Đăng nhập bằng tài khoản Gmail&quot;.
                  </p>
                </div>

                {/* Vai trò phân quyền (Bắt buộc) */}
                <div className="sm:col-span-2">
                  <label htmlFor="preassign-role-select" className="block text-slate-700 font-bold mb-1">
                    Vai trò phân quyền <span className="text-red-500">*</span>
                  </label>
                  <select
                    id="preassign-role-select"
                    value={addFormData.role}
                    onChange={(e) => {
                      const nextRole = e.target.value as UserRole;
                      setAddFormData({
                        ...addFormData,
                        role: nextRole,
                        department: getDefaultDepartmentForRole(nextRole),
                        assignedPortIds: ['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(nextRole)
                          ? addFormData.assignedPortIds.length > 0
                            ? addFormData.assignedPortIds
                            : [defaultPortId]
                          : [],
                        assignedVesselIds: nextRole === 'CAPTAIN' ? addFormData.assignedVesselIds : [],
                      });
                    }}
                    className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white"
                  >
                    <option value="CAPTAIN">Thuyền trưởng / Chủ tàu (CAPTAIN)</option>
                    <option value="PORT_STAFF">Nhân viên Ban QL Cảng (PORT_STAFF)</option>
                    <option value="OFFICER">Chuyên viên Phòng ATGT (OFFICER)</option>
                    <option value="DEPT_HEAD">Trưởng phòng ATGT (DEPT_HEAD)</option>
                    <option value="LEADER">Lãnh đạo Sở Xây dựng (LEADER)</option>
                    <option value="CLERK">Văn thư Sở Xây dựng (CLERK)</option>
                    <option value="DUTY_OFFICER">Cán bộ trực ngoài giờ (DUTY_OFFICER)</option>
                    <option value="BP_TRUC">Cán bộ trực Biên phòng (BP_TRUC)</option>
                    <option value="BP_CHIHUY">Chỉ huy Đồn Biên phòng (BP_CHIHUY)</option>
                    <option value="VERIFIER">Người xác thực - Đồn Biên phòng (VERIFIER)</option>
                    <option value="ADMIN">Quản trị hệ thống (ADMIN)</option>
                  </select>
                </div>

                {/* Gán một hoặc nhiều bến phụ trách nếu là BQL Cảng hoặc Biên phòng */}
                {['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(addFormData.role) && (
                  <div className="sm:col-span-2 p-3.5 bg-emerald-50/70 border border-emerald-200 rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <label className="block text-emerald-950 font-extrabold">
                          {addFormData.role === 'PORT_STAFF'
                            ? 'Bến phụ trách (*) — Gắn phạm vi kiểm tra tại bến (chọn 1 hoặc nhiều bến)'
                            : 'Bến phụ trách (*) — Gắn phạm vi kiểm soát Biên phòng (chọn 1 hoặc nhiều bến)'}
                        </label>
                        <p className="text-[11px] text-emerald-800 mt-0.5">
                          Đã chọn {addFormData.assignedPortIds.length}/{ports.length} bến cảng
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setAddFormData({
                              ...addFormData,
                              assignedPortIds: ports.map((p) => p.id),
                            })
                          }
                          className="px-2 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100 text-[11px] font-bold cursor-pointer"
                        >
                          Chọn tất cả
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setAddFormData({
                              ...addFormData,
                              assignedPortIds: [],
                            })
                          }
                          className="px-2 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 hover:bg-slate-100 text-[11px] font-bold cursor-pointer"
                        >
                          Bỏ chọn
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto pr-1">
                      {ports.map((p) => {
                        const checked = addFormData.assignedPortIds.includes(p.id);
                        return (
                          <label
                            key={p.id}
                            className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition ${
                              checked
                                ? 'bg-white border-emerald-500 ring-1 ring-emerald-400/60 shadow-2xs'
                                : 'bg-white/80 border-slate-200 hover:border-emerald-300'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                const nextIds = checked
                                  ? addFormData.assignedPortIds.filter((id) => id !== p.id)
                                  : [...addFormData.assignedPortIds, p.id];
                                setAddFormData({
                                  ...addFormData,
                                  assignedPortIds: nextIds,
                                });
                              }}
                              className="mt-0.5 rounded w-4 h-4 text-emerald-600 cursor-pointer"
                            />
                            <div className="min-w-0">
                              <p className="font-bold text-slate-900 leading-tight">{p.name}</p>
                              <p className="text-[10px] text-slate-500 font-mono mt-0.5">
                                {p.code} · {p.id}
                                {p.island ? ` · ${p.island}` : ''}
                              </p>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Gán nhiều phương tiện nếu là Chủ tàu / Thuyền trưởng */}
                {addFormData.role === 'CAPTAIN' && (
                  <div className="sm:col-span-2 p-3.5 bg-amber-50/70 border border-amber-200 rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <label className="block text-amber-950 font-extrabold">
                          Phương tiện thủy VR-SB sở hữu / phụ trách (chọn 1 hoặc nhiều tàu)
                        </label>
                        <p className="text-[11px] text-amber-800 mt-0.5">
                          Chủ tàu có thể sở hữu nhiều phương tiện do Quản trị hệ thống thiết lập ({addFormData.assignedVesselIds.length}/{vessels.length} tàu đã chọn)
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setAddFormData({
                              ...addFormData,
                              assignedVesselIds: vessels.map((v) => v.id).slice(0, 30),
                            })
                          }
                          className="px-2 py-1 text-[11px] font-bold bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-lg cursor-pointer"
                        >
                          Chọn tất cả
                        </button>
                        {addFormData.assignedVesselIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setAddFormData({
                                ...addFormData,
                                assignedVesselIds: [],
                              })
                            }
                            className="px-2 py-1 text-[11px] font-bold bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-lg cursor-pointer"
                          >
                            Bỏ chọn
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pr-1">
                      {vessels.map((v) => {
                        const checked = addFormData.assignedVesselIds.includes(v.id);
                        return (
                          <label
                            key={v.id}
                            className={`flex items-start gap-2 p-2 rounded-lg border cursor-pointer transition ${
                              checked
                                ? 'bg-blue-50 border-blue-400 text-blue-950'
                                : 'bg-white border-amber-200/80 text-slate-700 hover:bg-amber-50/40'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const nextIds = e.target.checked
                                  ? Array.from(new Set([...addFormData.assignedVesselIds, v.id])).slice(0, 30)
                                  : addFormData.assignedVesselIds.filter((id) => id !== v.id);
                                setAddFormData({
                                  ...addFormData,
                                  assignedVesselIds: nextIds,
                                });
                              }}
                              className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
                            />
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-extrabold truncate">
                                {v.name} <span className="font-mono text-[11px] font-semibold">({v.regNumber})</span>
                              </p>
                              <p className="text-[10px] text-slate-500 truncate">
                                {v.maxPassengers} khách • Chủ tàu: {v.ownerName}
                              </p>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Các thông tin bổ sung (Tùy chọn) */}
                <div className="sm:col-span-2 pt-2 border-t border-slate-100">
                  <p className="text-[11px] font-bold text-slate-500">
                    Thông tin bổ sung (tùy chọn — có thể để trống, hệ thống tự điền mặc định)
                  </p>
                </div>

                <div>
                  <label className="block text-slate-700 font-bold mb-1">Họ và tên (tùy chọn)</label>
                  <input
                    type="text"
                    value={addFormData.fullName}
                    onChange={(e) => setAddFormData({ ...addFormData, fullName: e.target.value })}
                    placeholder="Để trống sẽ tự lấy từ Google"
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-slate-700 font-bold mb-1">Số điện thoại (tùy chọn)</label>
                  <input
                    type="tel"
                    value={addFormData.phone}
                    onChange={(e) => setAddFormData({ ...addFormData, phone: e.target.value })}
                    placeholder="VD: 0912345678"
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-slate-700 font-bold mb-1">Đơn vị công tác</label>
                  <input
                    type="text"
                    value={addFormData.department}
                    onChange={(e) => setAddFormData({ ...addFormData, department: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-slate-700 font-bold mb-1">Ghi chú quản trị</label>
                  <input
                    type="text"
                    value={addFormData.notes}
                    onChange={(e) => setAddFormData({ ...addFormData, notes: e.target.value })}
                    placeholder="VD: Cán bộ mới nhận nhiệm vụ..."
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 border border-slate-300 hover:bg-slate-50 text-slate-700 font-semibold rounded-xl cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold rounded-xl shadow-xs transition cursor-pointer flex items-center gap-2"
                >
                  {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserPlus className="w-3.5 h-3.5" />}
                  <span>Thêm &amp; Cấp quyền</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* MODAL: PHÂN QUYỀN & CHỈNH SỬA TÀI KHOẢN GMAIL */}
      {/* ============================================================== */}
      {showEditModal && selectedUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-xl w-full max-h-[90vh] overflow-y-auto shadow-2xl border border-slate-200">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between sticky top-0 bg-white z-10">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center font-bold">
                  <Shield className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900">
                    Phân quyền tài khoản Gmail
                  </h3>
                  <p className="text-xs text-slate-500">{selectedUser.email}</p>
                </div>
              </div>
              <button
                onClick={() => setShowEditModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleUpdateUser} className="p-6 space-y-4 text-xs">
              {formError && (
                <div className="p-3 bg-red-50 border border-red-300 rounded-xl text-red-800 flex items-center gap-2 font-medium">
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Họ và tên */}
                <div className="sm:col-span-2">
                  <label className="block text-slate-700 font-bold mb-1">
                    Họ và tên người dùng <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.fullName}
                    onChange={(e) => setFormData({ ...formData, fullName: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>

                {/* Email Gmail (chỉ đọc để khớp với Google Auth) */}
                <div>
                  <label className="block text-slate-700 font-bold mb-1">Gmail đã xác thực</label>
                  <input
                    type="email"
                    disabled
                    value={formData.email}
                    className="w-full px-3 py-2 border border-slate-200 bg-slate-100 text-slate-600 rounded-xl text-xs"
                  />
                </div>

                {/* Số điện thoại */}
                <div>
                  <label className="block text-slate-700 font-bold mb-1">Số điện thoại liên hệ</label>
                  <input
                    type="tel"
                    value={formData.phone}
                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                    placeholder="VD: 0912345678"
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>

                {/* Vai trò */}
                <div>
                  <label className="block text-slate-700 font-bold mb-1">
                    Vai trò phân quyền <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={formData.role}
                    disabled={isSuperAdminEmail(selectedUser.email)}
                    onChange={(e) => {
                      const nextRole = e.target.value as UserRole;
                      setFormData({
                        ...formData,
                        role: nextRole,
                        department: getDefaultDepartmentForRole(nextRole),
                        assignedPortIds: ['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(nextRole)
                          ? formData.assignedPortIds.length > 0
                            ? formData.assignedPortIds
                            : [defaultPortId]
                          : [],
                      });
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-semibold focus:ring-2 focus:ring-blue-500 focus:outline-none disabled:bg-slate-100"
                  >
                    <option value="UNASSIGNED">Chưa phân quyền (UNASSIGNED)</option>
                    <option value="CAPTAIN">Thuyền trưởng / Chủ tàu (CAPTAIN)</option>
                    <option value="PORT_STAFF">Nhân viên Ban QL Cảng (PORT_STAFF)</option>
                    <option value="OFFICER">Chuyên viên Phòng ATGT (OFFICER)</option>
                    <option value="DEPT_HEAD">Trưởng phòng ATGT (DEPT_HEAD)</option>
                    <option value="LEADER">Lãnh đạo Sở Xây dựng (LEADER)</option>
                    <option value="CLERK">Văn thư Sở Xây dựng (CLERK)</option>
                    <option value="DUTY_OFFICER">Cán bộ trực ngoài giờ (DUTY_OFFICER)</option>
                    <option value="BP_TRUC">Cán bộ trực Biên phòng (BP_TRUC)</option>
                    <option value="BP_CHIHUY">Chỉ huy Đồn Biên phòng (BP_CHIHUY)</option>
                    <option value="VERIFIER">Người xác thực - Đồn Biên phòng (VERIFIER)</option>
                    <option value="ADMIN">Quản trị hệ thống (ADMIN)</option>
                  </select>
                </div>

                {/* Đơn vị công tác */}
                <div>
                  <label className="block text-slate-700 font-bold mb-1">Đơn vị / Cơ quan công tác</label>
                  <input
                    type="text"
                    value={formData.department}
                    onChange={(e) => setFormData({ ...formData, department: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>

                {/* Gán một hoặc nhiều bến phụ trách nếu là BQL Cảng hoặc Biên phòng */}
                {['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(formData.role) && (
                  <div className="sm:col-span-2 p-3.5 bg-emerald-50/70 border border-emerald-200 rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <label className="block text-emerald-950 font-extrabold">
                          {formData.role === 'PORT_STAFF'
                            ? 'Bến phụ trách (*) — Gắn phạm vi kiểm tra tại bến (chọn 1 hoặc nhiều bến)'
                            : 'Bến phụ trách (*) — Gắn phạm vi kiểm soát Biên phòng (chọn 1 hoặc nhiều bến)'}
                        </label>
                        <p className="text-[11px] text-emerald-800 mt-0.5">
                          Đã chọn {formData.assignedPortIds.length}/{ports.length} bến cảng
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setFormData({
                              ...formData,
                              assignedPortIds: ports.map((p) => p.id),
                            })
                          }
                          className="px-2 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100 text-[11px] font-bold cursor-pointer"
                        >
                          Chọn tất cả
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setFormData({
                              ...formData,
                              assignedPortIds: [],
                            })
                          }
                          className="px-2 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 hover:bg-slate-100 text-[11px] font-bold cursor-pointer"
                        >
                          Bỏ chọn
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto pr-1">
                      {ports.map((p) => {
                        const checked = formData.assignedPortIds.includes(p.id);
                        return (
                          <label
                            key={p.id}
                            className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition ${
                              checked
                                ? 'bg-white border-emerald-500 ring-1 ring-emerald-400/60 shadow-2xs'
                                : 'bg-white/80 border-slate-200 hover:border-emerald-300'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                const nextIds = checked
                                  ? formData.assignedPortIds.filter((id) => id !== p.id)
                                  : [...formData.assignedPortIds, p.id];
                                setFormData({
                                  ...formData,
                                  assignedPortIds: nextIds,
                                });
                              }}
                              className="mt-0.5 rounded w-4 h-4 text-emerald-600 cursor-pointer"
                            />
                            <div className="min-w-0">
                              <p className="font-bold text-slate-900 leading-tight">{p.name}</p>
                              <p className="text-[10px] text-slate-500 font-mono mt-0.5">
                                {p.code} · {p.id}
                                {p.island ? ` · ${p.island}` : ''}
                              </p>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Gán nhiều phương tiện nếu là Chủ tàu / Thuyền trưởng */}
                {formData.role === 'CAPTAIN' && (
                  <div className="sm:col-span-2 p-3.5 bg-amber-50/70 border border-amber-200 rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <label className="block text-amber-950 font-extrabold">
                          Phương tiện thủy VR-SB sở hữu / phụ trách (chọn 1 hoặc nhiều tàu)
                        </label>
                        <p className="text-[11px] text-amber-800 mt-0.5">
                          Chủ tàu có thể sở hữu nhiều phương tiện do Quản trị hệ thống thiết lập ({formData.assignedVesselIds.length}/{vessels.length} tàu đã chọn)
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setFormData({
                              ...formData,
                              assignedVesselIds: vessels.map((v) => v.id).slice(0, 30),
                            })
                          }
                          className="px-2 py-1 text-[11px] font-bold bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-lg cursor-pointer"
                        >
                          Chọn tất cả
                        </button>
                        {formData.assignedVesselIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setFormData({
                                ...formData,
                                assignedVesselIds: [],
                              })
                            }
                            className="px-2 py-1 text-[11px] font-bold bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-lg cursor-pointer"
                          >
                            Bỏ chọn
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pr-1">
                      {vessels.map((v) => {
                        const checked = formData.assignedVesselIds.includes(v.id);
                        return (
                          <label
                            key={v.id}
                            className={`flex items-start gap-2 p-2 rounded-lg border cursor-pointer transition ${
                              checked
                                ? 'bg-blue-50 border-blue-400 text-blue-950'
                                : 'bg-white border-amber-200/80 text-slate-700 hover:bg-amber-50/40'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const nextIds = e.target.checked
                                  ? Array.from(new Set([...formData.assignedVesselIds, v.id])).slice(0, 30)
                                  : formData.assignedVesselIds.filter((id) => id !== v.id);
                                setFormData({
                                  ...formData,
                                  assignedVesselIds: nextIds,
                                });
                              }}
                              className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
                            />
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-extrabold truncate">
                                {v.name} <span className="font-mono text-[11px] font-semibold">({v.regNumber})</span>
                              </p>
                              <p className="text-[10px] text-slate-500 truncate">
                                {v.maxPassengers} khách • Chủ tàu: {v.ownerName}
                              </p>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Trạng thái tài khoản */}
                {!isSuperAdminEmail(selectedUser.email) && (
                  <div>
                    <label className="block text-slate-700 font-bold mb-1">Trạng thái hoạt động</label>
                    <select
                      value={formData.status}
                      onChange={(e) =>
                        setFormData({ ...formData, status: e.target.value as 'ACTIVE' | 'LOCKED' })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-semibold focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    >
                      <option value="ACTIVE">Đang hoạt động (ACTIVE)</option>
                      <option value="LOCKED">Tạm khóa tài khoản (LOCKED)</option>
                    </select>
                  </div>
                )}

                {/* Ghi chú */}
                <div className={!isSuperAdminEmail(selectedUser.email) ? '' : 'sm:col-span-2'}>
                  <label className="block text-slate-700 font-bold mb-1">Ghi chú quản trị</label>
                  <input
                    type="text"
                    value={formData.notes}
                    onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                    placeholder="Ghi chú quyết định phân quyền..."
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowEditModal(false)}
                  className="px-4 py-2 border border-slate-300 hover:bg-slate-50 text-slate-700 font-semibold rounded-xl cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold rounded-xl shadow-xs transition cursor-pointer flex items-center gap-2"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Lưu phân quyền</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* MODAL: XÁC NHẬN XÓA TÀI KHOẢN */}
      {/* ============================================================== */}
      {showDeleteModal && selectedUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl max-w-md w-full shadow-2xl border border-slate-200 overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-red-50/50">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-red-100 text-red-700 flex items-center justify-center font-bold">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900">Xác nhận xóa tài khoản</h3>
                  <p className="text-xs text-red-700">Thu hồi hoàn toàn phân quyền của Gmail này</p>
                </div>
              </div>
              <button
                onClick={() => setShowDeleteModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs">
              <p className="text-slate-700 leading-relaxed">
                Bạn có chắc chắn muốn xóa hồ sơ phân quyền của <strong>{selectedUser.fullName}</strong> (
                <span className="font-mono">{selectedUser.email}</span>)?
              </p>

              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 space-y-1 text-slate-600">
                <p>• Vai trò hiện tại: {getRoleName(selectedUser.role)}</p>
                <p>• Đơn vị: {selectedUser.department}</p>
                <p>• Email: {selectedUser.email || 'Không có'}</p>
              </div>

              <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowDeleteModal(false)}
                  className="px-4 py-2 border border-slate-300 hover:bg-slate-50 text-slate-700 font-semibold rounded-xl cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleConfirmDelete}
                  className="px-5 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white font-bold rounded-xl shadow-xs transition cursor-pointer"
                >
                  {saving ? 'Đang xóa...' : 'Xác nhận xóa'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
