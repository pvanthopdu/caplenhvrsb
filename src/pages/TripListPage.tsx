/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect } from 'react';
import { UserAccount, TripRecord } from '../types';
import { repository } from '../services/repository';
import {
  formatDateTime,
  formatTime,
  formatClockDuration,
  getRoleTripStatusInfo,
  getRoleStatusFilterOptions,
  getRoleName,
  getReturnPartyLabel,
} from '../utils/formatters';
import { exportTripsToExcel } from '../utils/exportUtils';
import {
  getUserAccessibleVesselIds,
  normalizeStatus,
} from '../utils/userPermissions';
import {
  getScopedTripsForUser,
  isBqlQueueStatus,
  isDeptProcessingStatus,
} from '../utils/systemMetrics';
import {
  Files,
  Search,
  Download,
  FilePlus,
  Ship,
  Eye,
  GitBranch,
  X,
  ArrowRight,
  Zap,
  AlertTriangle,
  Trash2,
  FileCheck,
  RotateCcw,
} from 'lucide-react';
import { TripTimelineTree } from '../components/TripTimelineTree';
import { CoastalPageHero } from '../components/CoastalPageHero';
import { PaginationBar, usePagination } from '../components/PaginationBar';
import { BpPermitViewerModal } from '../components/bp/BpPermitViewerModal';

const ISSUED_PERMIT_STATUSES = [
  'DA_CAP_PHEP',
  'TAM_GIU_BIEN_PHONG',
  'DA_XUAT_BEN',
  'DA_CAP_BEN',
  'HET_HIEU_LUC',
  'THU_HOI',
];

interface TripListPageProps {
  currentUser: UserAccount;
  onNavigate: (page: string, tripId?: string) => void;
}

export const TripListPage: React.FC<TripListPageProps> = ({ currentUser, onNavigate }) => {
  const [trips, setTrips] = useState<TripRecord[]>(() => repository.getTrips());
  const [vessels, setVessels] = useState(() => repository.getVessels());
  const [ports, setPorts] = useState(() => repository.getPorts());
  const [crewCatalog, setCrewCatalog] = useState(() => repository.getCrew());
  const [adminConfig, setAdminConfig] = useState(() => repository.getAdminConfig());
  const [currentTime, setCurrentTime] = useState<Date>(() => new Date());

  // Đăng ký lắng nghe repository và đồng hồ đếm lùi SLA (hiển thị theo phút -> cập nhật mỗi 15 giây)
  useEffect(() => {
    const unsubscribe = repository.subscribe(() => {
      setTrips(repository.getTrips());
      setVessels(repository.getVessels());
      setPorts(repository.getPorts());
      setCrewCatalog(repository.getCrew());
      setAdminConfig(repository.getAdminConfig());
    });
    const interval = setInterval(() => {
      setCurrentTime(new Date());
    }, 15_000);
    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, []);

  // Xác định danh sách tàu thuộc quyền của thuyền trưởng / chủ tàu
  const accessibleVesselIds = useMemo(() => {
    return getUserAccessibleVesselIds(currentUser, vessels, crewCatalog);
  }, [currentUser, vessels, crewCatalog]);

  const availableVessels = useMemo(() => {
    if (currentUser.role === 'CAPTAIN') {
      return vessels.filter((v) => accessibleVesselIds.includes(v.id));
    }
    return vessels;
  }, [currentUser.role, vessels, accessibleVesselIds]);

  // Bộ lọc
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedVessel, setSelectedVessel] = useState('ALL');
  const [selectedStatus, setSelectedStatus] = useState<string>('ALL');
  const [selectedPort, setSelectedPort] = useState('ALL');
  const [timelineTripId, setTimelineTripId] = useState<string | null>(null);
  const [permitViewerTrip, setPermitViewerTrip] = useState<TripRecord | null>(null);
  const [draftToDelete, setDraftToDelete] = useState<TripRecord | null>(null);
  const [tripToWithdraw, setTripToWithdraw] = useState<TripRecord | null>(null);
  const [withdrawReason, setWithdrawReason] = useState<string>('');
  const [toastMsg, setToastMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(() => {
    try {
      const msg = sessionStorage.getItem('vrsb_workflow_completed_msg');
      if (msg) {
        sessionStorage.removeItem('vrsb_workflow_completed_msg');
        return { type: 'success', text: msg };
      }
    } catch {
      // ignore
    }
    return null;
  });

  const handleConfirmDeleteDraft = () => {
    if (!draftToDelete) return;
    const res = repository.deleteDraftTrip(draftToDelete.id, currentUser);
    if (res.success) {
      setToastMsg({
        type: 'success',
        text: `Đã xóa hồ sơ nháp ${draftToDelete.tripNumber} (${draftToDelete.vesselName}).`,
      });
    } else {
      setToastMsg({
        type: 'error',
        text: res.error || 'Không thể xóa hồ sơ nháp.',
      });
    }
    setDraftToDelete(null);
  };

  const handleConfirmWithdrawTrip = () => {
    if (!tripToWithdraw) return;
    const reason =
      withdrawReason.trim() || 'Chủ tàu chủ động rút hồ sơ trước khi Ban Quản lý Cảng xử lý.';
    const res = repository.withdrawTripDossier(tripToWithdraw.id, currentUser, reason);
    if (res.success) {
      setToastMsg({
        type: 'success',
        text: `Đã rút hồ sơ ${tripToWithdraw.tripNumber} (${tripToWithdraw.vesselName}) thành công.`,
      });
    } else {
      setToastMsg({
        type: 'error',
        text: res.error || 'Không thể rút hồ sơ.',
      });
    }
    setTripToWithdraw(null);
    setWithdrawReason('');
  };

  // Reset bộ lọc trạng thái và tàu khi chuyển đổi tài khoản khác vai trò
  useEffect(() => {
    setSelectedStatus('ALL');
    setSelectedVessel('ALL');
  }, [currentUser.id, currentUser.role]);

  const timelineTrip = trips.find((t) => t.id === timelineTripId);

  // Danh sách hồ sơ gốc thuộc phạm vi nhìn thấy của tài khoản (đồng bộ với Bảng điều khiển & Sidebar)
  const baseRoleTrips = useMemo(() => {
    return getScopedTripsForUser(currentUser, trips, vessels, crewCatalog);
  }, [trips, currentUser, vessels, crewCatalog]);

  // Ánh xạ trạng thái lệnh riêng cho từng hồ sơ theo vai trò tài khoản đang đăng nhập
  const roleStatusMap = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getRoleTripStatusInfo>>();
    baseRoleTrips.forEach((t) => {
      map.set(t.id, getRoleTripStatusInfo(t, currentUser.role));
    });
    return map;
  }, [baseRoleTrips, currentUser.role]);

  // Thống kê số lượng theo từng trạng thái riêng của tài khoản
  const statusCountsByKey = useMemo(() => {
    const counts: Record<string, number> = {};
    baseRoleTrips.forEach((t) => {
      const info = roleStatusMap.get(t.id);
      if (info) {
        counts[info.statusKey] = (counts[info.statusKey] || 0) + 1;
      }
    });
    return counts;
  }, [baseRoleTrips, roleStatusMap]);

  // Số lượng hồ sơ đang chờ chính tài khoản này xử lý (kiểm tra chặt vai trò + bến + ca trực)
  const myActionMap = useMemo(() => {
    const map = new Map<string, boolean>();
    baseRoleTrips.forEach((t) => {
      map.set(t.id, repository.isTripMyAction(currentUser, t, currentTime));
    });
    return map;
  }, [baseRoleTrips, currentUser, currentTime]);

  const actionRequiredCount = useMemo(() => {
    return baseRoleTrips.filter((t) => myActionMap.get(t.id)).length;
  }, [baseRoleTrips, myActionMap]);

  // Thống kê nhanh quá hạn thời gian thực: Chỉ tính hồ sơ quá hạn thuộc đúng nhiệm vụ của tài khoản
  const overdueCount = useMemo(() => {
    return baseRoleTrips.filter((t) => {
      if (!myActionMap.get(t.id)) return false;
      const e = repository.evaluateTripPhaseRealtime(t, currentTime);
      return Boolean(e.isTripOverdue || e.isPhaseOverdue || t.isOverallOverdue);
    }).length;
  }, [baseRoleTrips, myActionMap, currentTime]);

  const roleFilterOptions = useMemo(() => {
    return getRoleStatusFilterOptions(currentUser.role);
  }, [currentUser.role]);

  // Lọc danh sách: Áp dụng bộ lọc theo vai trò & từ khóa
  const filteredTrips = useMemo(() => {
    return baseRoleTrips.filter((t) => {
      const matchSearch =
        t.tripNumber.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (t.orderNumber && t.orderNumber.toLowerCase().includes(searchTerm.toLowerCase())) ||
        t.vesselName.toLowerCase().includes(searchTerm.toLowerCase()) ||
        t.captainName.toLowerCase().includes(searchTerm.toLowerCase());

      const matchVessel = selectedVessel === 'ALL' || t.vesselId === selectedVessel;

      let matchStatus = false;
      const roleStatus = roleStatusMap.get(t.id);
      const isMyTask = Boolean(myActionMap.get(t.id));
      if (selectedStatus === 'ALL') {
        matchStatus = true;
      } else if (selectedStatus === 'MY_ACTION') {
        matchStatus = isMyTask;
      } else if (selectedStatus === 'OVERDUE') {
        const e = repository.evaluateTripPhaseRealtime(t, currentTime);
        const isUrgent = e.isTripOverdue || e.isPhaseOverdue || t.isOverallOverdue;
        matchStatus = Boolean(isUrgent && isMyTask);
      } else {
        matchStatus = roleStatus?.statusKey === selectedStatus;
      }

      const matchPort =
        selectedPort === 'ALL' || t.departurePortId === selectedPort || t.arrivalPortId === selectedPort;

      return matchSearch && matchVessel && matchStatus && matchPort;
    });
  }, [baseRoleTrips, roleStatusMap, myActionMap, searchTerm, selectedVessel, selectedStatus, selectedPort, currentTime]);

  const isCaptain = currentUser.role === 'CAPTAIN';
  const captainPageSize = Math.max(1, adminConfig.captainTripListPageSize || 5);

  const pagination = usePagination(
    filteredTrips,
    `${currentUser.id}|${searchTerm.trim().toLowerCase()}|${selectedVessel}|${selectedStatus}|${selectedPort}`,
    isCaptain ? captainPageSize : undefined
  );

  return (
    <div className={isCaptain ? 'space-y-3 sm:space-y-3.5' : 'space-y-5 sm:space-y-6'}>
      {/* Header trang & Nút xuất file */}
      <CoastalPageHero
        title="Danh sách hồ sơ cấp lệnh vào/rời bến VR-SB"
        subtitle={
          currentUser.role === 'CAPTAIN'
            ? availableVessels.length > 1
              ? `Phương tiện sở hữu (${availableVessels.length} tàu): ${availableVessels.map((v) => v.name).join(', ')} · Hiển thị ${baseRoleTrips.length} hồ sơ`
              : `Tàu phụ trách: ${availableVessels[0]?.name || ''} (${availableVessels[0]?.regNumber || ''}) · Hiển thị ${baseRoleTrips.length} hồ sơ theo góc nhìn Chủ tàu / Thuyền trưởng`
            : `Tài khoản: ${currentUser.fullName} (${getRoleName(currentUser.role)}) · Hiển thị ${baseRoleTrips.length} hồ sơ theo đúng nhiệm vụ/khâu`
        }
        icon={<Files className="w-7 h-7" />}
        rightContent={
          <>
            {currentUser.role !== 'CAPTAIN' && (
              <button
                onClick={() => exportTripsToExcel(filteredTrips)}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-extrabold text-[#07244d] bg-white/95 hover:bg-white rounded-full transition shadow-md cursor-pointer whitespace-nowrap"
              >
                <Download className="w-4 h-4 text-[#0d62e8]" />
                <span>Xuất Excel (.xlsx)</span>
              </button>
            )}

            {['CAPTAIN', 'PORT_STAFF', 'ADMIN'].includes(currentUser.role) && (
              <button
                onClick={() => onNavigate('create-trip')}
                className="inline-flex items-center gap-2 px-4 sm:px-5 py-2.5 text-xs sm:text-sm font-extrabold text-[#072b61] bg-[#f4cf47] hover:bg-[#eab308] rounded-full transition shadow-md cursor-pointer whitespace-nowrap"
              >
                <FilePlus className="w-4 h-4" />
                <span>Khai hồ sơ mới</span>
              </button>
            )}
          </>
        }
      />

      {toastMsg && (
        <div
          className={`p-3.5 rounded-2xl border text-xs font-bold flex items-center justify-between ${
            toastMsg.type === 'error'
              ? 'bg-red-50 border-red-300 text-red-900'
              : 'bg-emerald-50 border-emerald-300 text-emerald-900'
          }`}
        >
          <span>{toastMsg.text}</span>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            className="px-2 font-black cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* BỘ LỌC NHANH THEO NHIỆM VỤ TÀI KHOẢN & BỘ LỌC ĐA TIÊU CHÍ */}
      <div
        className={
          isCaptain
            ? 'bg-white/95 p-3 sm:p-3.5 rounded-2xl border border-[#dce8f7] shadow-[0_8px_24px_-12px_rgba(10,60,130,0.12)] space-y-2.5'
            : 'bg-white/95 p-4 sm:p-5 rounded-[24px] border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] space-y-3.5'
        }
      >
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => setSelectedStatus('ALL')}
            className={`${isCaptain ? 'px-3 py-1.5 text-[11px] sm:text-xs' : 'px-4 py-2 text-xs'} rounded-full font-extrabold border transition cursor-pointer whitespace-nowrap tabular-nums ${
              selectedStatus === 'ALL'
                ? 'bg-[#0d62e8] text-white border-[#0d62e8] shadow-xs'
                : 'bg-[#f4f8ff] text-[#27518c] border-[#dce8f7] hover:bg-[#e5f0ff]'
            }`}
          >
            Tất cả ({baseRoleTrips.length})
          </button>

          <button
            type="button"
            onClick={() => setSelectedStatus('MY_ACTION')}
            className={`inline-flex items-center gap-1.5 ${isCaptain ? 'px-3 py-1.5 text-[11px] sm:text-xs' : 'px-3.5 py-2 text-xs'} rounded-xl font-black border transition cursor-pointer ${
              selectedStatus === 'MY_ACTION'
                ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                : actionRequiredCount > 0
                ? 'bg-blue-50 text-blue-900 border-blue-300 hover:bg-blue-100'
                : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100'
            }`}
          >
            <Zap className="w-3.5 h-3.5 shrink-0" />
            <span>Cần tài khoản này xử lý ({actionRequiredCount})</span>
          </button>

          <button
            type="button"
            onClick={() => setSelectedStatus('OVERDUE')}
            className={`inline-flex items-center gap-1.5 ${isCaptain ? 'px-3 py-1.5 text-[11px] sm:text-xs' : 'px-3.5 py-2 text-xs'} rounded-xl font-black border transition cursor-pointer ${
              selectedStatus === 'OVERDUE'
                ? 'bg-rose-600 text-white border-rose-600 shadow-xs'
                : overdueCount > 0
                ? 'bg-rose-50 text-rose-800 border-rose-300 hover:bg-rose-100'
                : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>Cần xử lý gấp / Quá hạn ({overdueCount})</span>
          </button>
        </div>

        <div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 ${isCaptain ? 'gap-2 text-xs' : 'gap-3 text-sm'}`}>
          {/* Tìm kiếm */}
          <div className="relative">
            <Search className={`${isCaptain ? 'w-4 h-4 left-3 top-2.5' : 'w-5 h-5 left-3.5 top-3'} absolute text-slate-400`} />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Tìm theo mã hồ sơ, số lệnh..."
              className={`w-full ${isCaptain ? 'pl-9 pr-3 py-2 text-xs' : 'pl-10 pr-3.5 py-2.5 sm:py-3 text-xs sm:text-sm'} font-bold border border-slate-300 rounded-xl focus:outline-hidden focus:ring-2 focus:ring-blue-600 focus:border-blue-600 bg-white`}
            />
          </div>

          {/* Lọc theo tàu: Chủ tàu có thể sở hữu 1 hoặc nhiều phương tiện */}
          <div>
            {currentUser.role === 'CAPTAIN' && availableVessels.length <= 1 ? (
              <div className="flex items-center gap-2 py-2 px-3 border border-blue-400 bg-blue-50/80 rounded-xl text-blue-950 font-bold select-none h-full text-xs">
                <Ship className="w-4 h-4 text-blue-700 shrink-0" />
                <span className="truncate">
                  {availableVessels[0]?.name} ({availableVessels[0]?.regNumber})
                </span>
                <span className="ml-auto text-[10px] font-black uppercase px-1.5 py-0.5 rounded bg-blue-200 text-blue-900 shrink-0">
                  Tàu của bạn
                </span>
              </div>
            ) : currentUser.role === 'CAPTAIN' ? (
              <select
                value={selectedVessel}
                onChange={(e) => setSelectedVessel(e.target.value)}
                className="w-full py-2 px-3 border border-blue-400 rounded-xl bg-blue-50/50 text-blue-950 font-bold text-xs focus:ring-2 focus:ring-blue-600"
              >
                <option value="ALL">-- Tất cả {availableVessels.length} phương tiện của bạn --</option>
                {availableVessels.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} ({v.regNumber})
                  </option>
                ))}
              </select>
            ) : (
              <select
                value={selectedVessel}
                onChange={(e) => setSelectedVessel(e.target.value)}
                className="w-full py-2.5 sm:py-3 px-3.5 border border-slate-300 rounded-xl bg-white font-bold text-xs sm:text-sm focus:ring-2 focus:ring-blue-600"
              >
                <option value="ALL">-- Tất cả {vessels.length} tàu VR-SB --</option>
                {vessels.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} ({v.regNumber})
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Lọc theo trạng thái lệnh tương ứng tài khoản */}
          <div>
            <select
              value={selectedStatus}
              onChange={(e) => setSelectedStatus(e.target.value)}
              className={`w-full ${isCaptain ? 'py-2 px-3 text-xs' : 'py-2.5 sm:py-3 px-3.5 text-xs sm:text-sm'} border border-slate-300 rounded-xl bg-white font-bold focus:ring-2 focus:ring-blue-600`}
            >
              <option value="ALL">-- Tất cả trạng thái ({baseRoleTrips.length}) --</option>
              <option value="MY_ACTION">⚡ Cần tài khoản này xử lý ({actionRequiredCount})</option>
              <option value="OVERDUE">🚨 Cần xử lý gấp / Quá hạn ({overdueCount})</option>
              {roleFilterOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({statusCountsByKey[opt.value] || 0})
                </option>
              ))}
            </select>
          </div>

          {/* Lọc theo bến */}
          <div>
            <select
              value={selectedPort}
              onChange={(e) => setSelectedPort(e.target.value)}
              className={`w-full ${isCaptain ? 'py-2 px-3 text-xs' : 'py-2.5 sm:py-3 px-3.5 text-xs sm:text-sm'} border border-slate-300 rounded-xl bg-white font-bold focus:ring-2 focus:ring-blue-600`}
            >
              <option value="ALL">-- Cả 2 bến (Đảo Lớn & Đảo Bé) --</option>
              {ports.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* DANH SÁCH HỒ SƠ CHUYẾN (RESPONSIVE: FLEXBOX MOBILE + LƯỚI FLEXBOX 1 DÒNG/HỒ SƠ CHO CHỦ TÀU TỪ TABLET TRỞ LÊN) */}
      <div
        className={
          isCaptain
            ? 'bg-transparent'
            : 'bg-white/95 rounded-[24px] border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] overflow-hidden'
        }
      >
        {isCaptain ? (
          <>
            {/* Giao diện Thẻ Flexbox siêu gọn dành cho Chủ tàu trên Điện thoại (< md) */}
            <div className="md:hidden flex flex-col gap-2.5">
              {filteredTrips.length === 0 ? (
                <div className="w-full bg-white/95 rounded-xl border border-[#dce8f7] py-10 px-4 text-center text-[#526c93] text-xs font-medium">
                  Không tìm thấy hồ sơ nào khớp với bộ lọc
                </div>
              ) : (
                pagination.pageItems.map((trip) => {
                  const s = roleStatusMap.get(trip.id) || getRoleTripStatusInfo(trip, currentUser.role);
                  const isMyTask = Boolean(myActionMap.get(trip.id));
                  const st = normalizeStatus(trip.status);
                  const bqlClk = repository.computeBqlClockMinutes(trip, currentTime);
                  const deptClk = repository.computeDeptClockMinutes(trip, currentTime);
                  const showBqlClk = isBqlQueueStatus(st) && Boolean(trip.submittedAt);
                  const showDeptClk =
                    isDeptProcessingStatus(st) && Boolean(trip.approvalNotice?.issuedAt || trip.deptClock?.startedAt);
                  const showReturnParty = Boolean(
                    trip.lastReturnInfo && ['TRA_CHU_TAU', 'TRA_BQL_CANG', 'OFFICE_TRA_LAI'].includes(st)
                  );

                  return (
                    <article
                      key={trip.id}
                      className={`w-full min-w-0 flex flex-col overflow-hidden rounded-xl border border-b-2 transition shadow-[0_6px_14px_-6px_rgba(7,36,77,0.24),0_2px_4px_-1px_rgba(7,36,77,0.08)] ${
                        isMyTask
                          ? 'bg-[#f4f8ff] border-[#7fb0fb] border-b-[#3b82f6]'
                          : 'bg-white border-[#c3d8f4] border-b-[#9bbce8]'
                      }`}
                    >
                      {/* HEADER: Thông tin hồ sơ (Mã HS, Trạng thái, Phương tiện & Tuyến) */}
                      <header
                        className={`px-2.5 py-2 border-b flex flex-col gap-1 min-w-0 ${
                          isMyTask
                            ? 'bg-[#e6f0ff] border-[#bdd5fb]'
                            : 'bg-[#eff6ff] border-[#dce8f7]'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                          <span className="font-black text-xs sm:text-sm text-[#07244d] leading-tight tabular-nums whitespace-nowrap">
                            {trip.tripNumber}
                          </span>

                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black border leading-tight whitespace-nowrap ${s.badgeBg} ${s.badgeText} ${s.badgeBorder}`}
                          >
                            {s.label}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-black text-xs text-[#07244d] truncate">
                              {trip.vesselName}
                            </span>
                            <span className="font-mono text-[10px] font-bold text-[#27518c] bg-white px-1.5 py-0 rounded border border-[#d6e4f7] shrink-0 tabular-nums">
                              {trip.vesselRegNumber}
                            </span>
                          </div>
                          {trip.routeName && (
                            <span className="text-[11px] font-bold text-[#1e3a5f] whitespace-nowrap">
                              {trip.routeName}
                            </span>
                          )}
                        </div>
                      </header>

                      {/* NỘI DUNG NGẮN GỌN: Hành trình, Giờ rời bến, Quy mô & Tiến độ SLA */}
                      <div className="px-2.5 py-1.5 flex flex-col gap-1 bg-white min-w-0 text-[11px]">
                        <div className="text-[11px] text-[#27518c] font-semibold truncate">
                          {trip.departurePortName} → {trip.arrivalPortName}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-[#526c93] tabular-nums">
                          <span className="whitespace-nowrap">
                            Rời bến:{' '}
                            <strong className="text-[#07244d]">
                              {formatDateTime(trip.scheduledDepartureTime)}
                            </strong>
                            {trip.actualDepartureTime && (
                              <span className="font-bold text-emerald-700">
                                {' '}· XB {formatTime(trip.actualDepartureTime)}
                              </span>
                            )}
                          </span>
                          <span className="font-black text-[#0a4ca8] whitespace-nowrap">
                            {trip.passengerCount} khách{trip.cargoTons > 0 ? ` · ${trip.cargoTons}T` : ''}
                          </span>
                        </div>

                        {(showBqlClk || showDeptClk || showReturnParty || s.subLabel) && (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#edf3fb]">
                            {s.subLabel && (
                              <span
                                className={`text-[10px] font-bold leading-tight ${
                                  s.isMyActionRequired ? 'text-[#0d62e8]' : 'text-[#526c93]'
                                }`}
                              >
                                {s.subLabel}
                              </span>
                            )}
                            {showBqlClk && (
                              <span
                                className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold border tabular-nums ${
                                  bqlClk.isRed
                                    ? 'bg-red-50 text-red-900 border-red-200'
                                    : bqlClk.isAmber
                                    ? 'bg-amber-50 text-amber-900 border-amber-200'
                                    : 'bg-blue-50 text-blue-800 border-blue-200'
                                }`}
                              >
                                BQL: {formatClockDuration(bqlClk.netMinutes)}/{adminConfig.bqlProcessingSlaMinutes}p
                                {bqlClk.isRed && bqlClk.overdueMinutes > 0
                                  ? ` (+${bqlClk.overdueMinutes}p)`
                                  : ''}
                              </span>
                            )}
                            {showDeptClk && (
                              <span
                                className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold border tabular-nums ${
                                  deptClk.isRed
                                    ? 'bg-red-50 text-red-900 border-red-200'
                                    : deptClk.isAmber
                                    ? 'bg-amber-50 text-amber-900 border-amber-200'
                                    : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                }`}
                              >
                                Sở: {formatClockDuration(deptClk.netMinutes)}/{adminConfig.deptProcessingSlaMinutes}p
                                {deptClk.isRed && deptClk.overdueMinutes > 0
                                  ? ` (+${deptClk.overdueMinutes}p)`
                                  : ''}
                              </span>
                            )}
                            {showReturnParty && trip.lastReturnInfo && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-50 text-rose-800 border border-rose-200">
                                Trả từ: {getReturnPartyLabel(trip.lastReturnInfo.benTra)}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {/* FOOTER: Các nút lệnh thao tác (nền chuyển sắc đậm hơn & bóng đổ nhẹ phân tách rõ cuối hồ sơ) */}
                      <footer className="px-2.5 py-2 bg-gradient-to-b from-[#e8f0fb] to-[#dce7f7] border-t border-[#c1d5f0] shadow-[inset_0_2px_4px_rgba(7,36,77,0.06)] flex flex-wrap items-center justify-between gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setTimelineTripId(trip.id);
                          }}
                          className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-[#f4f8ff] text-[#1e3a5f] border border-[#bfd4f0] shadow-xs text-[11px] font-extrabold cursor-pointer transition whitespace-nowrap"
                        >
                          <GitBranch className="w-3.5 h-3.5 shrink-0 text-[#0d62e8]" />
                          <span>Tiến độ</span>
                        </button>

                        <div className="flex flex-wrap items-center justify-end gap-1.5 flex-1 min-w-0">
                          {ISSUED_PERMIT_STATUSES.includes(st) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPermitViewerTrip(trip);
                              }}
                              className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-extrabold cursor-pointer shadow-xs transition whitespace-nowrap"
                            >
                              <FileCheck className="w-3.5 h-3.5 shrink-0" />
                              <span>Giấy phép</span>
                            </button>
                          )}
                          {st === 'NHAP' && repository.canDeleteDraftTrip(trip, currentUser) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDraftToDelete(trip);
                              }}
                              className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-extrabold cursor-pointer transition whitespace-nowrap"
                            >
                              <Trash2 className="w-3.5 h-3.5 shrink-0" />
                              <span>Xóa</span>
                            </button>
                          )}
                          {repository.canWithdrawTripDossier(trip, currentUser) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setWithdrawReason('');
                                setTripToWithdraw(trip);
                              }}
                              className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-300 text-[11px] font-extrabold cursor-pointer transition whitespace-nowrap"
                            >
                              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                              <span>Rút HS</span>
                            </button>
                          )}
                          {isMyTask && s.actionLabel && s.actionPage ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onNavigate(s.actionPage!, trip.id);
                              }}
                              className="min-h-[32px] inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-[#0d62e8] hover:bg-[#0b53c6] text-white text-[11px] font-extrabold cursor-pointer shadow-xs transition whitespace-nowrap"
                            >
                              <span>{s.actionLabel}</span>
                              <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onNavigate('trip-detail', trip.id);
                              }}
                              className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-[#dce8f7] text-[#0d62e8] hover:bg-[#edf4ff] text-[11px] font-extrabold cursor-pointer transition whitespace-nowrap"
                            >
                              <span>Chi tiết</span>
                              <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                            </button>
                          )}
                        </div>
                      </footer>
                    </article>
                  );
                })
              )}
            </div>

            {/* Giao diện Lưới Flexbox siêu gọn 1 dòng / 1 hồ sơ dành cho Chủ tàu trên Tablet và Desktop (>= md), mỗi hồ sơ cách nhau 4px */}
            <div className="hidden md:flex md:flex-col gap-[4px]">
              {/* Thanh tiêu đề các cột lưới Flexbox */}
              <div className="flex items-center gap-2 lg:gap-2.5 px-3 py-2 rounded-xl bg-[#edf4fe] border border-[#dce8f7] text-[#07244d] uppercase text-[10px] font-black tracking-wider">
                <div className="basis-[13%] min-w-0">Mã hồ sơ</div>
                <div className="basis-[15%] min-w-0">Phương tiện</div>
                <div className="basis-[23%] min-w-0">Tuyến hành trình</div>
                <div className="basis-[15%] min-w-0">Rời bến / Quy mô</div>
                <div className="basis-[16%] min-w-0">Trạng thái</div>
                <div className="basis-[18%] min-w-0 text-right">Thao tác</div>
              </div>

              {filteredTrips.length === 0 ? (
                <div className="w-full bg-white/95 rounded-xl border border-[#dce8f7] py-10 px-4 text-center text-[#526c93] text-xs font-medium">
                  Không tìm thấy hồ sơ nào khớp với bộ lọc
                </div>
              ) : (
                pagination.pageItems.map((trip, rowIdx) => {
                  const s = roleStatusMap.get(trip.id) || getRoleTripStatusInfo(trip, currentUser.role);
                  const isMyTask = Boolean(myActionMap.get(trip.id));
                  const st = normalizeStatus(trip.status);
                  const bqlClk = repository.computeBqlClockMinutes(trip, currentTime);
                  const deptClk = repository.computeDeptClockMinutes(trip, currentTime);
                  const showBqlClk = isBqlQueueStatus(st) && Boolean(trip.submittedAt);
                  const showDeptClk =
                    isDeptProcessingStatus(st) && Boolean(trip.approvalNotice?.issuedAt || trip.deptClock?.startedAt);
                  const showReturnParty = Boolean(
                    trip.lastReturnInfo && ['TRA_CHU_TAU', 'TRA_BQL_CANG', 'OFFICE_TRA_LAI'].includes(st)
                  );
                  const isEvenRow = rowIdx % 2 === 1;

                  return (
                    <article
                      key={trip.id}
                      className={`w-full flex items-center gap-2 lg:gap-2.5 px-3 py-2 rounded-xl border transition shadow-[0_2px_8px_-6px_rgba(10,60,130,0.08)] tabular-nums ${
                        isMyTask
                          ? 'bg-[#f4f8ff] border-[#9ec5fe]'
                          : isEvenRow
                          ? 'bg-[#f8fbff] border-[#dce8f7]'
                          : 'bg-white border-[#dce8f7]'
                      }`}
                    >
                      {/* Cột 1: Mã hồ sơ */}
                      <div className="basis-[13%] min-w-0 flex flex-col gap-0.5">
                        <span className="font-black text-xs lg:text-[13px] text-[#07244d] leading-tight truncate">
                          {trip.tripNumber}
                        </span>
                      </div>

                      {/* Cột 2: Phương tiện */}
                      <div className="basis-[15%] min-w-0 flex flex-col gap-0.5">
                        <span
                          title={trip.vesselName}
                          className="font-black text-xs lg:text-[13px] text-[#07244d] leading-tight truncate"
                        >
                          {trip.vesselName}
                        </span>
                        <span className="font-mono text-[11px] font-bold text-[#27518c] leading-tight truncate">
                          {trip.vesselRegNumber}
                        </span>
                      </div>

                      {/* Cột 3: Tuyến hành trình */}
                      <div
                        className="basis-[23%] min-w-0 flex flex-col gap-0.5"
                        title={`${trip.routeName ? `${trip.routeName} • ` : ''}${trip.departurePortName} → ${trip.arrivalPortName}`}
                      >
                        {trip.routeName && (
                          <span className="font-bold text-xs text-[#07244d] leading-tight truncate">
                            {trip.routeName}
                          </span>
                        )}
                        <span className="text-[11px] text-[#27518c] font-medium leading-tight truncate">
                          {trip.departurePortName} → {trip.arrivalPortName}
                        </span>
                      </div>

                      {/* Cột 4: Giờ dự kiến rời & Khách/Hàng */}
                      <div className="basis-[15%] min-w-0 flex flex-col gap-0.5">
                        <span className="font-bold text-xs text-[#07244d] leading-tight whitespace-nowrap truncate">
                          {formatDateTime(trip.scheduledDepartureTime)}
                        </span>
                        <span className="text-[11px] font-black text-[#0a4ca8] leading-tight truncate">
                          {trip.passengerCount} khách{trip.cargoTons > 0 ? ` · ${trip.cargoTons}T` : ''}
                          {trip.actualDepartureTime && (
                            <span className="font-bold text-emerald-700">
                              {' '}· XB {formatTime(trip.actualDepartureTime)}
                            </span>
                          )}
                        </span>
                      </div>

                      {/* Cột 5: Trạng thái & Đồng hồ SLA gọn */}
                      <div className="basis-[16%] min-w-0 flex flex-col items-start gap-0.5">
                        <span
                          title={s.subLabel}
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black border leading-tight max-w-full truncate ${s.badgeBg} ${s.badgeText} ${s.badgeBorder}`}
                        >
                          {s.label}
                        </span>
                        {showBqlClk ? (
                          <span
                            className={`inline-flex items-center px-1.5 py-0 rounded text-[10px] font-bold border tabular-nums leading-snug ${
                              bqlClk.isRed
                                ? 'bg-red-50 text-red-900 border-red-200'
                                : bqlClk.isAmber
                                ? 'bg-amber-50 text-amber-900 border-amber-200'
                                : 'bg-blue-50 text-blue-800 border-blue-200'
                            }`}
                          >
                            BQL: {formatClockDuration(bqlClk.netMinutes)}/{adminConfig.bqlProcessingSlaMinutes}p
                            {bqlClk.isRed && bqlClk.overdueMinutes > 0 ? ` (+${bqlClk.overdueMinutes}p)` : ''}
                          </span>
                        ) : showDeptClk ? (
                          <span
                            className={`inline-flex items-center px-1.5 py-0 rounded text-[10px] font-bold border tabular-nums leading-snug ${
                              deptClk.isRed
                                ? 'bg-red-50 text-red-900 border-red-200'
                                : deptClk.isAmber
                                ? 'bg-amber-50 text-amber-900 border-amber-200'
                                : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                            }`}
                          >
                            Sở: {formatClockDuration(deptClk.netMinutes)}/{adminConfig.deptProcessingSlaMinutes}p
                            {deptClk.isRed && deptClk.overdueMinutes > 0 ? ` (+${deptClk.overdueMinutes}p)` : ''}
                          </span>
                        ) : showReturnParty && trip.lastReturnInfo ? (
                          <span className="inline-flex items-center px-1.5 py-0 rounded text-[10px] font-bold bg-rose-50 text-rose-800 border border-rose-200 leading-snug truncate max-w-full">
                            Trả: {getReturnPartyLabel(trip.lastReturnInfo.benTra)}
                          </span>
                        ) : (
                          <span
                            title={s.subLabel}
                            className={`text-[10px] font-bold leading-tight truncate max-w-full ${
                              s.isMyActionRequired ? 'text-[#0d62e8]' : 'text-[#526c93]'
                            }`}
                          >
                            {s.subLabel}
                          </span>
                        )}
                      </div>

                      {/* Cột 6: Thao tác / Tiến độ gọn trên 1 hàng */}
                      <div className="basis-[18%] min-w-0 flex flex-wrap items-center justify-end gap-1">
                        {ISSUED_PERMIT_STATUSES.includes(st) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPermitViewerTrip(trip);
                            }}
                            title="Xem Giấy phép đã phát hành"
                            className="min-h-[28px] inline-flex items-center gap-1 px-2 py-1 text-[11px] font-black text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition cursor-pointer shadow-xs whitespace-nowrap"
                          >
                            <FileCheck className="w-3.5 h-3.5 shrink-0" />
                            <span>Giấy phép</span>
                          </button>
                        )}
                        {isMyTask && s.actionLabel && s.actionPage && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigate(s.actionPage!, trip.id);
                            }}
                            className="min-h-[28px] inline-flex items-center gap-1 px-2 py-1 text-[11px] font-black text-white bg-[#0d62e8] hover:bg-[#0b53c6] rounded-lg transition cursor-pointer shadow-xs whitespace-nowrap"
                          >
                            <span>{s.actionLabel}</span>
                            <ArrowRight className="w-3 h-3 shrink-0" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setTimelineTripId(trip.id);
                          }}
                          title="Xem cây thời gian tiến độ xử lý"
                          aria-label="Xem cây thời gian tiến độ"
                          className="w-7 h-7 inline-flex items-center justify-center text-[#0d62e8] hover:bg-[#e5f0ff] rounded-lg border border-[#dce8f7] bg-[#f4f8ff] transition cursor-pointer shrink-0"
                        >
                          <GitBranch className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onNavigate('trip-detail', trip.id);
                          }}
                          title="Xem chi tiết hồ sơ"
                          aria-label="Xem chi tiết hồ sơ"
                          className="w-7 h-7 inline-flex items-center justify-center text-slate-600 hover:text-[#0d62e8] hover:bg-[#e5f0ff] rounded-lg border border-transparent hover:border-[#dce8f7] transition cursor-pointer shrink-0"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                        {st === 'NHAP' && repository.canDeleteDraftTrip(trip, currentUser) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDraftToDelete(trip);
                            }}
                            title="Xóa hồ sơ nháp"
                            aria-label="Xóa hồ sơ nháp"
                            className="min-h-[28px] inline-flex items-center gap-1 px-2 py-1 text-[11px] font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg transition cursor-pointer whitespace-nowrap"
                          >
                            <Trash2 className="w-3 h-3 shrink-0" />
                            <span>Xóa</span>
                          </button>
                        )}
                        {repository.canWithdrawTripDossier(trip, currentUser) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setWithdrawReason('');
                              setTripToWithdraw(trip);
                            }}
                            title="Rút hồ sơ đã nộp (chưa xử lý ở Ban QL Cảng)"
                            aria-label="Rút hồ sơ"
                            className="min-h-[28px] inline-flex items-center gap-1 px-2 py-1 text-[11px] font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-300 rounded-lg transition cursor-pointer whitespace-nowrap"
                          >
                            <RotateCcw className="w-3 h-3 shrink-0" />
                            <span>Rút</span>
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </>
        ) : (
          /* Giao diện Thẻ dành riêng cho Màn hình Điện thoại (Mobile Cards) cho các nhóm tài khoản khác */
          <div className="md:hidden divide-y divide-[#eef4fc]">
            {filteredTrips.length === 0 ? (
              <div className="py-12 px-4 text-center text-[#526c93] text-sm font-medium">
                Không tìm thấy hồ sơ nào khớp với bộ lọc
              </div>
            ) : (
              pagination.pageItems.map((trip) => {
                const s = roleStatusMap.get(trip.id) || getRoleTripStatusInfo(trip, currentUser.role);
                const isMyTask = Boolean(myActionMap.get(trip.id));
                const handler = repository.getCurrentTripHandler(trip, currentTime);
                const st = normalizeStatus(trip.status);
                const bqlClk = repository.computeBqlClockMinutes(trip, currentTime);
                const deptClk = repository.computeDeptClockMinutes(trip, currentTime);
                const showBqlClk = isBqlQueueStatus(st) && Boolean(trip.submittedAt);
                const showDeptClk = isDeptProcessingStatus(st) && Boolean(trip.approvalNotice?.issuedAt || trip.deptClock?.startedAt);
                const latestCtrl = repository.getLatestKiemSoatForTrip(trip.id);
                const hasDiscrepancy = latestCtrl?.ketQua === 'chenh_lech';
                return (
                  <div
                    key={trip.id}
                    onClick={() => onNavigate('trip-detail', trip.id)}
                    className={`p-4 sm:p-5 hover:bg-[#f5f9ff] active:bg-[#edf4ff] transition cursor-pointer space-y-3 ${
                      isMyTask ? 'bg-[#f4f8ff]' : ''
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="font-black text-base sm:text-lg text-[#07244d] block tabular-nums">
                          {trip.tripNumber}
                        </span>
                        {trip.orderNumber ? (
                          <span className="text-xs sm:text-sm font-black text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-300 font-mono inline-block mt-0.5">
                            {trip.orderNumber}
                          </span>
                        ) : (
                          <span className="text-xs font-semibold text-slate-400">Chưa cấp GP</span>
                        )}
                      </div>
                      <div className="text-right max-w-[62%]">
                        <span
                          className={`inline-block px-2.5 py-1 rounded-full text-xs font-black border ${s.badgeBg} ${s.badgeText} ${s.badgeBorder}`}
                        >
                          {s.label}
                        </span>
                        <div className={`text-[11px] font-bold mt-1 ${s.isMyActionRequired ? 'text-[#0d62e8]' : 'text-[#526c93]'}`}>
                          {s.subLabel}
                        </div>
                        {showBqlClk && (
                          <span
                            className={`inline-block mt-1 px-2 py-0.5 rounded-full text-[10px] font-black border tabular-nums ${
                              bqlClk.isRed
                                ? 'bg-red-100 text-red-900 border-red-300'
                                : bqlClk.isAmber
                                ? 'bg-amber-100 text-amber-900 border-amber-300'
                                : 'bg-blue-50 text-blue-800 border-blue-200'
                            }`}
                          >
                            BQL: {formatClockDuration(bqlClk.netMinutes)} / {adminConfig.bqlProcessingSlaMinutes}p
                            {bqlClk.isRed && bqlClk.overdueMinutes > 0 ? ` (Quá hạn +${bqlClk.overdueMinutes}p)` : ''}
                          </span>
                        )}
                        {showDeptClk && (
                          <span
                            className={`inline-block mt-1 px-2 py-0.5 rounded-full text-[10px] font-black border tabular-nums ${
                              deptClk.isRed
                                ? 'bg-red-100 text-red-900 border-red-300'
                                : deptClk.isAmber
                                ? 'bg-amber-100 text-amber-900 border-amber-300'
                                : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                            }`}
                          >
                            Sở: {formatClockDuration(deptClk.netMinutes)} / {adminConfig.deptProcessingSlaMinutes}p
                            {deptClk.isRed && deptClk.overdueMinutes > 0 ? ` (Quá hạn +${deptClk.overdueMinutes}p)` : ''}
                          </span>
                        )}
                        {hasDiscrepancy && (
                          <span className="inline-block mt-1 px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300">
                            Chênh lệch quân số ({latestCtrl?.soNguoiThucTe}/{latestCtrl?.soNguoiTheoDanhSach})
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="bg-[#f4f8ff] p-3.5 rounded-2xl space-y-1.5 border border-[#dce8f7]">
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[#07244d]">
                        <span className="font-black text-sm sm:text-base">{trip.vesselName}</span>
                        <span className="font-mono text-xs sm:text-sm font-bold text-[#27518c]">{trip.vesselRegNumber}</span>
                      </div>
                      <div className="text-[#27518c] text-xs sm:text-sm font-semibold break-words">
                        {trip.departurePortName} → {trip.arrivalPortName}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs sm:text-sm text-[#526c93] pt-1.5 border-t border-[#dce8f7] tabular-nums">
                        <span>Rời bến: <strong className="text-[#07244d]">{formatDateTime(trip.scheduledDepartureTime)}</strong></span>
                        <span className="font-black text-[#0a4ca8]">
                          {trip.passengerCount} khách {trip.cargoTons > 0 && `· ${trip.cargoTons}T`}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm text-[#526c93] pt-0.5">
                      <div className="space-y-0.5">
                        <div>
                          Người khai: <strong className="text-[#07244d]">{trip.createdByName}</strong>
                        </div>
                        <div className="text-[11px] text-indigo-700 font-semibold">
                          Người xử lý: <strong className="text-indigo-900">{handler.handlerName}</strong> ({handler.unitLabel})
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {ISSUED_PERMIT_STATUSES.includes(st) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPermitViewerTrip(trip);
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer shadow-xs transition"
                          >
                            <FileCheck className="w-3.5 h-3.5" />
                            <span>Xem Giấy phép</span>
                          </button>
                        )}
                        {st === 'NHAP' && repository.canDeleteDraftTrip(trip, currentUser) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDraftToDelete(trip);
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-extrabold cursor-pointer transition"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Xóa nháp</span>
                          </button>
                        )}
                        {isMyTask && s.actionLabel && s.actionPage ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigate(s.actionPage!, trip.id);
                            }}
                            className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full bg-[#0d62e8] hover:bg-[#0b53c6] text-white text-xs font-extrabold cursor-pointer shadow-xs"
                          >
                            <span>{s.actionLabel}</span>
                            <ArrowRight className="w-3.5 h-3.5" />
                          </button>
                        ) : (
                          <span className="text-[#0d62e8] font-extrabold flex items-center gap-1">
                            Xem chi tiết →
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Giao diện Bảng dành cho Màn hình Tablet & Desktop đối với các nhóm tài khoản không phải Chủ tàu */}
        {!isCaptain && (
          <div className="hidden md:block overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-sm text-[#1e3a5f] tabular-nums">
            <thead className="bg-[#edf4fe] text-[#07244d] uppercase text-xs font-black tracking-wider border-b border-[#dce8f7]">
              <tr>
                <th className="py-4 px-4">Mã HS / Số hiệu lệnh</th>
                <th className="py-4 px-4">Phương tiện</th>
                <th className="py-4 px-4">Tuyến hành trình</th>
                <th className="py-4 px-4">Giờ dự kiến rời</th>
                <th className="py-4 px-4">Khách / Hàng</th>
                {currentUser.role !== 'CAPTAIN' && (
                  <th className="py-4 px-4">Người khai / Người xử lý</th>
                )}
                <th className="py-4 px-4">Trạng thái lệnh (Theo tài khoản)</th>
                <th className="py-4 px-4 text-right">Thao tác / Tiến độ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/80">
              {filteredTrips.length === 0 ? (
                <tr>
                  <td
                    colSpan={currentUser.role === 'CAPTAIN' ? 7 : 8}
                    className="py-12 text-center text-slate-500 text-sm font-medium"
                  >
                    Không tìm thấy hồ sơ nào khớp với bộ lọc
                  </td>
                </tr>
              ) : (
                pagination.pageItems.map((trip, rowIdx) => {
                  const s = roleStatusMap.get(trip.id) || getRoleTripStatusInfo(trip, currentUser.role);
                  const isMyTask = Boolean(myActionMap.get(trip.id));
                  const handler = repository.getCurrentTripHandler(trip, currentTime);
                  const st = normalizeStatus(trip.status);
                  const bqlClk = repository.computeBqlClockMinutes(trip, currentTime);
                  const deptClk = repository.computeDeptClockMinutes(trip, currentTime);
                  const showBqlClk = isBqlQueueStatus(st) && Boolean(trip.submittedAt);
                  const showDeptClk = isDeptProcessingStatus(st) && Boolean(trip.approvalNotice?.issuedAt || trip.deptClock?.startedAt);
                  const latestCtrl = repository.getLatestKiemSoatForTrip(trip.id);
                  const hasDiscrepancy = latestCtrl?.ketQua === 'chenh_lech';
                  const isEvenRow = rowIdx % 2 === 1;
                  return (
                    <tr
                      key={trip.id}
                      onClick={() => onNavigate('trip-detail', trip.id)}
                      className={`transition cursor-pointer ${
                        isMyTask
                          ? isEvenRow
                            ? 'bg-blue-100/55 hover:bg-blue-100/80 border-l-4 border-l-blue-500'
                            : 'bg-blue-50/40 hover:bg-blue-100/60 border-l-4 border-l-blue-500'
                          : isEvenRow
                          ? 'bg-[#eaf2fc] hover:bg-[#dceafb]'
                          : 'bg-white hover:bg-blue-50/70'
                      }`}
                    >
                      <td className="py-4 px-4">
                        <div className="font-black text-base text-slate-900">{trip.tripNumber}</div>
                        {trip.orderNumber ? (
                          <div className="text-xs sm:text-sm font-black text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-300 font-mono inline-block mt-0.5">
                            {trip.orderNumber}
                          </div>
                        ) : (
                          <div className="text-xs font-medium text-slate-400">Chưa cấp Giấy phép</div>
                        )}
                      </td>
                      <td className="py-4 px-4">
                        <div className="font-black text-base text-slate-900">{trip.vesselName}</div>
                        <div className="text-xs sm:text-sm font-bold text-slate-500 font-mono">{trip.vesselRegNumber}</div>
                      </td>
                      <td className="py-4 px-4">
                        <div className="font-bold text-slate-900">{trip.routeName}</div>
                        <div className="text-xs text-slate-500 font-medium">
                          {trip.departurePortName} → {trip.arrivalPortName}
                        </div>
                      </td>
                      <td className="py-4 px-4">
                        <div className="font-bold text-slate-900">
                          {formatDateTime(trip.scheduledDepartureTime)}
                        </div>
                        {trip.actualDepartureTime && (
                          <div className="text-xs font-bold text-emerald-700">
                            Xuất bến: {formatTime(trip.actualDepartureTime)}
                          </div>
                        )}
                      </td>
                      <td className="py-4 px-4">
                        <span className="font-black text-base text-blue-950">{trip.passengerCount}</span>{' '}
                        <span className="text-xs font-semibold text-slate-600">khách</span>
                        {trip.cargoTons > 0 && <span className="text-slate-500 text-xs font-medium ml-1">({trip.cargoTons}T)</span>}
                      </td>
                      {currentUser.role !== 'CAPTAIN' && (
                        <td className="py-4 px-4">
                          <div className="font-bold text-slate-800 text-sm">{trip.createdByName}</div>
                          {trip.isDeclaredByPortStaff && (
                            <span className="text-[10px] font-black text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded border border-amber-300">
                              Khai thay
                            </span>
                          )}
                          <div className="mt-1 pt-1 border-t border-slate-100">
                            <div className="text-[11px] font-bold text-indigo-800 flex items-center gap-1">
                              <span>Xử lý: {handler.handlerName}</span>
                              {isMyTask && (
                                <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 text-[9px] font-extrabold uppercase">
                                  Của tôi
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-slate-500 font-medium">{handler.unitLabel}</div>
                          </div>
                        </td>
                      )}
                      <td className="py-4 px-4">
                        <div className="space-y-1">
                          <span
                            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black border ${s.badgeBg} ${s.badgeText} ${s.badgeBorder}`}
                          >
                            {isMyTask && (
                              <span className="w-2 h-2 rounded-full bg-current animate-pulse shrink-0" />
                            )}
                            {s.label}
                          </span>
                          <div
                            className={`text-[11px] font-bold ${
                              isMyTask ? 'text-blue-700' : 'text-slate-500'
                            }`}
                          >
                            {s.subLabel}
                          </div>
                          {showBqlClk && (
                            <span
                              className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-black border tabular-nums ${
                                bqlClk.isRed
                                  ? 'bg-red-100 text-red-900 border-red-300'
                                  : bqlClk.isAmber
                                  ? 'bg-amber-100 text-amber-900 border-amber-300'
                                  : 'bg-blue-50 text-blue-800 border-blue-200'
                              }`}
                            >
                              Đồng hồ BQL: {formatClockDuration(bqlClk.netMinutes)} / {adminConfig.bqlProcessingSlaMinutes}p
                              {bqlClk.isRed && bqlClk.overdueMinutes > 0 ? ` (Quá hạn +${bqlClk.overdueMinutes}p)` : ''}
                            </span>
                          )}
                          {showDeptClk && (
                            <span
                              className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-black border tabular-nums ${
                                deptClk.isRed
                                  ? 'bg-red-100 text-red-900 border-red-300'
                                  : deptClk.isAmber
                                  ? 'bg-amber-100 text-amber-900 border-amber-300'
                                  : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                              }`}
                            >
                              Đồng hồ Sở: {formatClockDuration(deptClk.netMinutes)} / {adminConfig.deptProcessingSlaMinutes}p
                              {deptClk.isRed && deptClk.overdueMinutes > 0 ? ` (Quá hạn +${deptClk.overdueMinutes}p)` : ''}
                            </span>
                          )}
                          {trip.lastReturnInfo && ['TRA_CHU_TAU', 'TRA_BQL_CANG', 'OFFICE_TRA_LAI'].includes(st) && (
                            <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-black bg-rose-50 text-rose-800 border border-rose-200">
                              Trả từ: {getReturnPartyLabel(trip.lastReturnInfo.benTra)}
                            </span>
                          )}
                          {hasDiscrepancy && currentUser.role !== 'CAPTAIN' && (
                            <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300">
                              Chênh lệch KS bến ({latestCtrl?.soNguoiThucTe}/{latestCtrl?.soNguoiTheoDanhSach})
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-4 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          {ISSUED_PERMIT_STATUSES.includes(st) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPermitViewerTrip(trip);
                              }}
                              title="Xem Giấy phép đã phát hành"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-black text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl transition cursor-pointer shadow-xs whitespace-nowrap"
                            >
                              <FileCheck className="w-3.5 h-3.5" />
                              <span>Giấy phép</span>
                            </button>
                          )}
                          {isMyTask && s.actionLabel && s.actionPage && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onNavigate(s.actionPage!, trip.id);
                              }}
                              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-black text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition cursor-pointer shadow-xs whitespace-nowrap"
                            >
                              <span>{s.actionLabel}</span>
                              <ArrowRight className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setTimelineTripId(trip.id);
                            }}
                            title="Xem cây thời gian tiến độ xử lý"
                            aria-label="Xem cây thời gian tiến độ"
                            className="p-2 text-blue-600 hover:text-blue-800 hover:bg-blue-100 rounded-xl transition cursor-pointer"
                          >
                            <GitBranch className="w-5 h-5" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigate('trip-detail', trip.id);
                            }}
                            title="Xem chi tiết hồ sơ"
                            aria-label="Xem chi tiết hồ sơ"
                            className="p-2 text-slate-500 hover:text-blue-700 hover:bg-blue-100 rounded-xl transition cursor-pointer"
                          >
                            <Eye className="w-5 h-5" />
                          </button>
                          {st === 'NHAP' && repository.canDeleteDraftTrip(trip, currentUser) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDraftToDelete(trip);
                              }}
                              title="Xóa hồ sơ nháp"
                              aria-label="Xóa hồ sơ nháp"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-xl transition cursor-pointer whitespace-nowrap"
                            >
                              <Trash2 className="w-4 h-4" />
                              <span>Xóa</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        )}

        <PaginationBar
          currentPage={pagination.currentPage}
          totalPages={pagination.totalPages}
          totalItems={pagination.totalItems}
          pageSize={pagination.pageSize}
          startIndex={pagination.startIndex}
          endIndex={pagination.endIndex}
          onPageChange={pagination.setCurrentPage}
          itemLabel="hồ sơ"
          compact={isCaptain}
          className={
            isCaptain
              ? 'mt-[4px] rounded-xl border border-[#dce8f7] shadow-[0_2px_10px_-6px_rgba(10,60,130,0.08)]'
              : ''
          }
        />
      </div>

      {/* MODAL CÂY THỜI GIAN TIẾN ĐỘ XỬ LÝ HỒ SƠ */}
      {timelineTrip && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-900/70 backdrop-blur-xs animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-4xl w-full max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden animate-in zoom-in-95">
            <div className="flex items-center justify-between p-4 sm:p-5 border-b border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center">
                  <GitBranch className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-black text-base text-slate-900">
                    Cây thời gian tiến độ: {timelineTrip.tripNumber}
                  </h3>
                  <p className="text-xs text-slate-500">
                    Tàu {timelineTrip.vesselName} ({timelineTrip.vesselRegNumber}) • Tuyến: {timelineTrip.routeName}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTimelineTripId(null)}
                className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 rounded-xl transition cursor-pointer"
                aria-label="Đóng popup"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <div className="p-4 sm:p-6 overflow-y-auto flex-1">
              <TripTimelineTree trip={timelineTrip} viewerRole={currentUser.role} />
            </div>

            <div className="p-4 border-t border-slate-200 bg-slate-50 flex flex-wrap justify-between items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  onNavigate('trip-detail', timelineTrip.id);
                  setTimelineTripId(null);
                }}
                className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer shadow-xs"
              >
                <Eye className="w-4 h-4" />
                <span>Xem toàn bộ hồ sơ chi tiết</span>
              </button>
              <button
                type="button"
                onClick={() => setTimelineTripId(null)}
                className="px-5 py-2.5 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-bold transition cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN XÓA HỒ SƠ NHÁP */}
      {draftToDelete && (
        <div
          onClick={() => setDraftToDelete(null)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/65 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-100 text-rose-700 flex items-center justify-center shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-black text-base text-slate-900">Xác nhận xóa hồ sơ nháp</h3>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  Bạn có chắc chắn muốn xóa vĩnh viễn hồ sơ nháp{' '}
                  <strong className="text-slate-900">{draftToDelete.tripNumber}</strong> của tàu{' '}
                  <strong className="text-slate-900">{draftToDelete.vesselName}</strong>? Thao tác này không thể hoàn tác.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setDraftToDelete(null)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 transition cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteDraft}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-extrabold text-white bg-rose-600 hover:bg-rose-700 transition cursor-pointer shadow-xs"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Xóa hồ sơ nháp</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* MODAL XÁC NHẬN RÚT HỒ SƠ ĐÃ NỘP (CHƯA XỬ LÝ Ở BAN QL CẢNG) */}
      {tripToWithdraw && (
        <div
          onClick={() => {
            setTripToWithdraw(null);
            setWithdrawReason('');
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/65 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4 text-xs"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-100 text-rose-700 flex items-center justify-center shrink-0">
                <RotateCcw className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-black text-base text-slate-900">
                  Xác nhận rút hồ sơ {tripToWithdraw.tripNumber}
                </h3>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  Hồ sơ tàu <strong className="text-slate-900">{tripToWithdraw.vesselName}</strong> đang chờ Ban Quản lý Cảng tiếp nhận xử lý. Sau khi rút, hồ sơ sẽ chuyển sang trạng thái <strong>Đã rút hồ sơ</strong>.
                </p>
              </div>
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Lý do rút hồ sơ:</label>
              <textarea
                value={withdrawReason}
                onChange={(e) => setWithdrawReason(e.target.value)}
                rows={3}
                placeholder="VD: Tàu hủy chuyến hoặc thay đổi kế hoạch khai thác..."
                className="w-full p-2.5 border border-slate-300 rounded-xl text-xs focus:ring-2 focus:ring-rose-500 focus:border-rose-500 outline-none"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => {
                  setTripToWithdraw(null);
                  setWithdrawReason('');
                }}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 transition cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={handleConfirmWithdrawTrip}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-extrabold text-white bg-rose-600 hover:bg-rose-700 transition cursor-pointer shadow-xs"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Xác nhận rút hồ sơ</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <BpPermitViewerModal
        isOpen={Boolean(permitViewerTrip)}
        onClose={() => setPermitViewerTrip(null)}
        trip={permitViewerTrip}
      />
    </div>
  );
};
