/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  UserAccount,
  Vessel,
  CrewMember,
  TripRecord,
  UserRole,
  PortId,
  TripStatus,
} from '../types';

const LEGACY_STATUS_MAP: Record<string, TripStatus> = {
  DRAFT: 'NHAP',
  SUBMITTED: 'CHO_KIEM_TRA',
  PORT_INSPECTING: 'CHO_KIEM_TRA',
  PORT_REJECTED: 'TRA_CHU_TAU',
  PORT_APPROVED: 'CHO_SO_XU_LY',
  DEPT_PROCESSING: 'CHO_SO_XU_LY',
  PENDING_LEADER_APPROVAL: 'DANG_TRINH_OFFICE',
  APPROVED_ISSUED: 'DA_CAP_PHEP',
  UNDERWAY: 'DA_XUAT_BEN',
  COMPLETED: 'DA_CAP_BEN',
  EXPIRED: 'HET_HIEU_LUC',
  CANCELLED: 'DA_RUT',
  WEATHER_SUSPENDED: 'TAM_DUNG_THOI_TIET',
  BP_STOP_PROPOSED: 'CHO_SO_XU_LY',
  ORDER_SUSPENDED: 'TAM_GIU_BIEN_PHONG',
};

export function normalizeStatus(raw?: string): TripStatus {
  if (!raw) return 'NHAP';
  return LEGACY_STATUS_MAP[raw] || (raw as TripStatus);
}

/**
 * Lấy danh sách tất cả ID phương tiện mà tài khoản Chủ tàu / Thuyền trưởng sở hữu hoặc được Admin phân công.
 */
export function getUserAccessibleVesselIds(
  user: UserAccount,
  allVessels: Vessel[],
  allCrew: CrewMember[] = []
): string[] {
  if (user.role !== 'CAPTAIN') {
    return allVessels.map((v) => v.id);
  }

  const vesselIdSet = new Set(allVessels.map((v) => v.id));

  // 1. Ưu tiên danh sách phương tiện do Admin thiết lập cho tài khoản Chủ tàu
  if (user.assignedVesselIds && user.assignedVesselIds.length > 0) {
    const validAssigned = Array.from(
      new Set(user.assignedVesselIds.filter((id) => vesselIdSet.has(id)))
    );
    if (validAssigned.length > 0) {
      return validAssigned;
    }
  }

  // 2. Đối chiếu theo SĐT chủ tàu hoặc tên chủ tàu (hỗ trợ sở hữu nhiều tàu)
  const matchedIds = new Set<string>();
  const cleanPhone = (user.phone || '').replace(/\D/g, '');
  if (cleanPhone) {
    allVessels.forEach((v) => {
      if (v.ownerPhone && v.ownerPhone.replace(/\D/g, '') === cleanPhone) {
        matchedIds.add(v.id);
      }
    });
  }

  const normName = (user.fullName || '').trim().toLowerCase();
  if (normName) {
    allVessels.forEach((v) => {
      if (v.ownerName && v.ownerName.toLowerCase().includes(normName)) {
        matchedIds.add(v.id);
      }
    });
  }

  if (allCrew.length > 0) {
    allCrew.forEach((c) => {
      if (
        c.assignedVesselId &&
        vesselIdSet.has(c.assignedVesselId) &&
        ((cleanPhone && c.phone && c.phone.replace(/\D/g, '') === cleanPhone) ||
          (c.fullName && c.fullName.trim().toLowerCase() === normName))
      ) {
        matchedIds.add(c.assignedVesselId);
      }
    });
  }

  if (matchedIds.size > 0) {
    return Array.from(matchedIds);
  }

  return allVessels[0]?.id ? [allVessels[0].id] : [];
}

/**
 * Lấy ID phương tiện chính (đầu tiên) của tài khoản Chủ tàu / Thuyền trưởng (tương thích ngược).
 */
export function getCaptainAssignedVesselId(
  user: UserAccount,
  allVessels: Vessel[],
  allCrew: CrewMember[] = []
): string | undefined {
  if (user.role !== 'CAPTAIN') {
    return undefined;
  }
  return getUserAccessibleVesselIds(user, allVessels, allCrew)[0];
}

export const ALL_ISLANDS_PORT_ID = 'ALL' as const;

export function isAllIslandsPortId(portId?: string | null): boolean {
  return portId === ALL_ISLANDS_PORT_ID;
}

/**
 * Lấy danh sách các ID bến được phân công cho BQL_CANG hoặc BIEN_PHONG.
 * Hỗ trợ chọn 1 hoặc nhiều bến (`assignedPortIds`), tương thích ngược với `assignedPortId` đơn lẻ và `'ALL'` (Biên phòng).
 */
export function getUserAssignedPortIds(user?: UserAccount | null): PortId[] {
  if (!user) return [];
  if (!['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(user.role)) return [];

  if (
    user.assignedPortId === ALL_ISLANDS_PORT_ID &&
    (user.role === 'BP_TRUC' || user.role === 'BP_CHIHUY') &&
    (!Array.isArray(user.assignedPortIds) || user.assignedPortIds.length === 0)
  ) {
    return [ALL_ISLANDS_PORT_ID];
  }

  if (Array.isArray(user.assignedPortIds) && user.assignedPortIds.length > 0) {
    const cleaned = Array.from(
      new Set(
        user.assignedPortIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id) => Boolean(id) && (id !== ALL_ISLANDS_PORT_ID || user.role === 'BP_TRUC' || user.role === 'BP_CHIHUY'))
      )
    );
    if (cleaned.length > 0) return cleaned;
  }

  if (user.assignedPortId && user.assignedPortId !== ALL_ISLANDS_PORT_ID) {
    return [user.assignedPortId];
  }

  const dept = (user.department || '').toLowerCase();
  const uname = (user.username || '').toLowerCase();
  if (dept.includes('đảo bé') || dept.includes('an bình') || uname.includes('daobe') || uname.includes('truc2') || uname.includes('chihuy2')) {
    return ['PORT-02'];
  }
  if (dept.includes('đảo lớn') || dept.includes('lý sơn') || uname.includes('daolon') || uname.includes('truc1') || uname.includes('chihuy1')) {
    return ['PORT-01'];
  }
  return ['PORT-01'];
}

/**
 * Lấy ID bến chính (đầu tiên) hoặc 'ALL' được phân công cho BQL_CANG hoặc BIEN_PHONG.
 */
export function getUserAssignedPortId(user?: UserAccount | null): PortId | undefined {
  const ports = getUserAssignedPortIds(user);
  return ports[0];
}

/**
 * Kiểm tra tài khoản có được phân công phụ trách bến `portId` hay không.
 */
export function isUserAssignedToPort(
  user: UserAccount | null | undefined,
  portId?: string | null
): boolean {
  if (!user) return false;
  if (!['PORT_STAFF', 'BP_TRUC', 'BP_CHIHUY'].includes(user.role)) return true;
  if (!portId) return true;
  const assignedPorts = getUserAssignedPortIds(user);
  if (assignedPorts.length === 0 || assignedPorts.includes(ALL_ISLANDS_PORT_ID)) return true;
  return assignedPorts.includes(portId);
}

export function isTripAtAssignedDeparturePort(user: UserAccount, trip: TripRecord): boolean {
  return isUserAssignedToPort(user, trip.departurePortId);
}

export function isTripAtAssignedArrivalPort(user: UserAccount, trip: TripRecord): boolean {
  return isUserAssignedToPort(user, trip.arrivalPortId);
}

/**
 * Kiểm tra quyền xem hồ sơ:
 * - CAPTAIN: xem toàn bộ hồ sơ của các phương tiện mình sở hữu / được Admin phân công
 * - Các vai trò cơ quan khác: xem tất cả hồ sơ (riêng thao tác nghiệp vụ kiểm tra/kiểm soát tại bến sẽ lọc theo assignedPortId)
 */
export function isTripAccessibleToUser(
  user: UserAccount,
  trip: TripRecord,
  accessibleVesselIds: string[]
): boolean {
  if (user.role !== 'CAPTAIN') {
    return true;
  }
  if (!accessibleVesselIds || accessibleVesselIds.length === 0) {
    return false;
  }
  return accessibleVesselIds.includes(trip.vesselId);
}

/**
 * Kiểm tra hồ sơ cần xử lý theo đúng nhiệm vụ của từng vai trò (chưa kiểm tra ca trực/bến)
 * - ADMIN, DEPT_HEAD, LEADER không trực tiếp xử lý hồ sơ chuyến trên ứng dụng (chỉ theo dõi/điều hành/quản trị).
 */
export function isUrgentTripForUserRole(
  userRole: UserRole,
  trip: TripRecord,
  _evalResult?: {
    activePhaseIndex: number;
    isPhaseOverdue: boolean;
    isTripOverdue: boolean;
  }
): boolean {
  void _evalResult;
  const status = normalizeStatus(trip.status);

  switch (userRole) {
    case 'PORT_STAFF':
      return ['CHO_KIEM_TRA', 'TRA_BQL_CANG'].includes(status);

    case 'OFFICER':
      return [
        'DA_CHAP_THUAN',
        'CHO_SO_XU_LY',
        'DA_DUYET',
        'DANG_TRINH_OFFICE',
        'OFFICE_TRA_LAI',
        'TAM_DUNG_THOI_TIET',
      ].includes(status);

    case 'CAPTAIN':
      return status === 'TRA_CHU_TAU' || status === 'NHAP';

    case 'BP_CHIHUY':
    case 'BP_TRUC':
      return ['DA_CAP_PHEP', 'TAM_GIU_BIEN_PHONG', 'DA_XUAT_BEN'].includes(status);

    case 'ADMIN':
    case 'DEPT_HEAD':
    case 'LEADER':
    default:
      return false;
  }
}

/**
 * Xác định bến bắt buộc phải khớp cho thao tác xử lý hiện tại của hồ sơ (nếu vai trò gắn với bến).
 */
export function getRequiredPortIdForTripAction(
  userRole: UserRole,
  trip: TripRecord
): PortId | undefined {
  const status = normalizeStatus(trip.status);
  if (userRole === 'PORT_STAFF') {
    if (status === 'CHO_KIEM_TRA' || status === 'TRA_BQL_CANG') {
      return trip.departurePortId;
    }
    return undefined;
  }
  if (userRole === 'BP_TRUC' || userRole === 'BP_CHIHUY') {
    if (status === 'DA_CAP_PHEP' || status === 'TAM_GIU_BIEN_PHONG') {
      return trip.departurePortId;
    }
    if (status === 'DA_XUAT_BEN') {
      return trip.arrivalPortId;
    }
  }
  return undefined;
}

/**
 * Kiểm tra một hồ sơ có phải là NHIỆM VỤ CẦN XỬ LÝ của đúng tài khoản hiện tại hay không:
 * - Đúng vai trò chịu trách nhiệm ở trạng thái hiện tại (ADMIN / DEPT_HEAD / LEADER => false)
 * - Đúng bến phụ trách (với BQL Cảng và Biên phòng: bến đi khi kiểm tra/kiểm soát xuất bến, bến đến khi xác nhận cập bến)
 * - Không chặn theo ca trực: người dùng đăng nhập thành công được xử lý theo đúng vai trò/quyền.
 */
export function isTripMyActionTask(
  user: UserAccount,
  trip: TripRecord,
  _options?: { isInActiveShift?: boolean }
): boolean {
  void _options;
  if (!isUrgentTripForUserRole(user.role, trip)) {
    return false;
  }

  const status = normalizeStatus(trip.status);

  if (user.role === 'PORT_STAFF') {
    if (status === 'CHO_KIEM_TRA' || status === 'TRA_BQL_CANG') {
      return isTripAtAssignedDeparturePort(user, trip);
    }
    return false;
  }

  if (user.role === 'BP_TRUC' || user.role === 'BP_CHIHUY') {
    if (status === 'DA_CAP_PHEP' || status === 'TAM_GIU_BIEN_PHONG') {
      return isTripAtAssignedDeparturePort(user, trip);
    }
    if (status === 'DA_XUAT_BEN') {
      return isTripAtAssignedArrivalPort(user, trip);
    }
    return false;
  }

  return true;
}

export const ACTIVE_MONITORING_STATUSES: ReadonlySet<TripStatus> = new Set([
  'CHO_KIEM_TRA',
  'TRA_CHU_TAU',
  'DA_CHAP_THUAN',
  'CHO_SO_XU_LY',
  'TRA_BQL_CANG',
  'TAM_DUNG_THOI_TIET',
  'DA_DUYET',
  'DANG_TRINH_OFFICE',
  'OFFICE_TRA_LAI',
  'DA_CAP_PHEP',
  'TAM_GIU_BIEN_PHONG',
  'DA_XUAT_BEN',
]);

