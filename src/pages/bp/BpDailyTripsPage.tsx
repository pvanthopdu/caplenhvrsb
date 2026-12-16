/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Anchor,
  Calendar,
  CheckCircle2,
  ChevronDown,
  Clock,
  Filter,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Ship,
} from 'lucide-react';
import { DeNghiDung, TripRecord, UserAccount } from '../../types';
import { repository } from '../../services/repository';
import { RulesEngine } from '../../services/rulesEngine';
import {
  formatTime,
  getBpStopReasonLabel,
  getStatusInfo,
} from '../../utils/formatters';
import { getUserAssignedPortId, normalizeStatus } from '../../utils/userPermissions';
import { isBpVisibleTripStatus } from '../../utils/systemMetrics';
import { BpHeroBanner } from '../../components/bp/BpHeroBanner';
import { BpDossierReadOnlyModal } from '../../components/bp/BpDossierReadOnlyModal';
import { BpLiftStopModal } from '../../components/bp/BpStopActionModals';
import { BpDepartureControlModal } from '../../components/bp/BpDepartureControlModal';
import { PaginationBar, usePagination } from '../../components/PaginationBar';

interface BpDailyTripsPageProps {
  currentUser: UserAccount;
  initialTripId?: string;
}

type StatusGroupFilter =
  | 'ALL'
  | 'READY_CONTROL'
  | 'CONTROLLED'
  | 'HELD'
  | 'AT_SEA'
  | 'FINISHED'
  | 'PRE_ISSUANCE';

const CardWaveAccent: React.FC<{ color: string }> = ({ color }) => (
  <svg
    viewBox="0 0 220 56"
    preserveAspectRatio="none"
    aria-hidden="true"
    className="absolute right-0 bottom-0 w-[64%] h-9 pointer-events-none select-none"
  >
    <path
      d="M0 44 C45 34, 85 52, 130 32 C168 15, 194 24, 220 12 L220 56 L0 56 Z"
      fill={color}
      fillOpacity="0.18"
    />
    <path
      d="M28 56 C78 36, 120 48, 166 28 C190 18, 206 20, 220 14 L220 56 Z"
      fill={color}
      fillOpacity="0.12"
    />
  </svg>
);

const HeldClockStopIcon: React.FC = () => (
  <svg viewBox="0 0 36 36" className="w-6 h-6" fill="none" aria-hidden="true">
    <circle cx="16.5" cy="17.5" r="11" fill="#b91c1c" />
    <path d="M16.5 11.5V17.5L20.5 19.8" stroke="#ffffff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="25.5" cy="24.5" r="6" fill="#fef2f2" stroke="#b91c1c" strokeWidth="2" />
    <path d="M23.2 22.2L27.8 26.8" stroke="#b91c1c" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

const ShieldStarIcon: React.FC = () => (
  <svg viewBox="0 0 36 36" className="w-6 h-6" fill="none" aria-hidden="true">
    <path
      d="M18 4.5L7.5 8.8V17.2C7.5 23.7 11.9 29.4 18 31.5C24.1 29.4 28.5 23.7 28.5 17.2V8.8L18 4.5Z"
      fill="#0b5ed7"
    />
    <path
      d="M18 11.2L19.9 15.1L24.2 15.7L21.1 18.7L21.8 23L18 21L14.2 23L14.9 18.7L11.8 15.7L16.1 15.1L18 11.2Z"
      fill="#ffffff"
    />
  </svg>
);

const CheckeredFlagIcon: React.FC = () => (
  <svg viewBox="0 0 36 36" className="w-6 h-6" fill="none" aria-hidden="true">
    <path d="M10.5 8V29" stroke="#5b21b6" strokeWidth="2.5" strokeLinecap="round" />
    <path
      d="M11.5 9.5C15.5 7.5 19.5 11.5 24 9.5C25.5 8.8 26.8 8.6 28 9V20.5C26.5 20.1 25.2 20.4 23.8 21C19.5 22.9 15.5 19 11.5 21V9.5Z"
      fill="#ffffff"
      stroke="#5b21b6"
      strokeWidth="2"
      strokeLinejoin="round"
    />
    <rect x="12" y="10" width="3.8" height="3.5" fill="#6d28d9" />
    <rect x="19.6" y="10.4" width="3.8" height="3.5" fill="#6d28d9" />
    <rect x="15.8" y="13.5" width="3.8" height="3.5" fill="#6d28d9" />
    <rect x="23.4" y="13.3" width="3.8" height="3.5" fill="#6d28d9" />
    <rect x="12" y="16.8" width="3.8" height="3.5" fill="#6d28d9" />
    <rect x="19.6" y="17.1" width="3.8" height="3.5" fill="#6d28d9" />
  </svg>
);

export const BpDailyTripsPage: React.FC<BpDailyTripsPageProps> = ({ currentUser, initialTripId }) => {
  const [trips, setTrips] = useState<TripRecord[]>([]);
  const [bpStops, setBpStops] = useState<DeNghiDung[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [portFilter, setPortFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<StatusGroupFilter>('ALL');
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [actionBanner, setActionBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [viewTrip, setViewTrip] = useState<TripRecord | null>(null);
  const [controlTrip, setControlTrip] = useState<TripRecord | null>(null);
  const [liftModalState, setLiftModalState] = useState<{
    stop: DeNghiDung | null;
    trip: TripRecord;
  } | null>(null);

  const bpConfig = useMemo(() => repository.getBpConfig(), [lastUpdated]);
  const bpPageSize = useMemo(() => repository.getBpDailyTripsPageSize(), [lastUpdated]);
  const ports = useMemo(() => repository.getPorts(), []);
  const vessels = useMemo(() => repository.getVessels(), []);
  const weather = useMemo(() => repository.getWeather(), [lastUpdated]);
  const rulesConfig = useMemo(() => repository.getRulesConfig(), [lastUpdated]);
  const userAssignedPort = useMemo(() => getUserAssignedPortId(currentUser), [currentUser]);

  const reloadData = useCallback(() => {
    repository.sweepExpiredPermits();
    setTrips(repository.getTrips());
    setBpStops(repository.getDeNghiDungs());
    setLastUpdated(new Date());
  }, []);

  useEffect(() => {
    reloadData();
    const unsub = repository.subscribe(reloadData);
    const timer = window.setInterval(reloadData, 30000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [reloadData]);

  useEffect(() => {
    if (!initialTripId) return;
    const target = repository.getTrips().find((t) => t.id === initialTripId);
    if (target) {
      if (normalizeStatus(target.status) === 'DA_CAP_PHEP') {
        setControlTrip(target);
      } else {
        setViewTrip(target);
      }
    }
  }, [initialTripId]);

  const activeStopsMap = useMemo(() => {
    const map = new Map<string, DeNghiDung>();
    bpStops.forEach((d) => {
      if (d.trangThai === 'dang_hieu_luc') {
        map.set(d.hoSoId, d);
      }
    });
    return map;
  }, [bpStops]);

  const isBpAccount = currentUser.role === 'BP_TRUC' || currentUser.role === 'BP_CHIHUY';

  // Nhóm tài khoản cán bộ Biên phòng chỉ hiển thị hồ sơ chờ kiểm soát xuất bến & đã kiểm soát xuất bến
  const visibleTrips = useMemo(() => {
    if (!isBpAccount) return trips;
    return trips.filter((t) => isBpVisibleTripStatus(t.status));
  }, [trips, isBpAccount]);

  const filteredTrips = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return visibleTrips
      .filter((t) => {
        const st = normalizeStatus(t.status);
        if (portFilter !== 'ALL' && t.departurePortId !== portFilter && t.arrivalPortId !== portFilter) {
          return false;
        }
        if (statusFilter === 'READY_CONTROL' && st !== 'DA_CAP_PHEP') return false;
        if (
          statusFilter === 'CONTROLLED' &&
          !['TAM_GIU_BIEN_PHONG', 'DA_XUAT_BEN', 'DA_CAP_BEN'].includes(st)
        ) {
          return false;
        }
        if (statusFilter === 'HELD' && st !== 'TAM_GIU_BIEN_PHONG') return false;
        if (statusFilter === 'AT_SEA' && st !== 'DA_XUAT_BEN') return false;
        if (
          statusFilter === 'FINISHED' &&
          (isBpAccount
            ? st !== 'DA_CAP_BEN'
            : !['DA_CAP_BEN', 'HET_HIEU_LUC', 'THU_HOI'].includes(st))
        ) {
          return false;
        }
        if (
          statusFilter === 'PRE_ISSUANCE' &&
          ['DA_CAP_PHEP', 'TAM_GIU_BIEN_PHONG', 'DA_XUAT_BEN', 'DA_CAP_BEN', 'HET_HIEU_LUC', 'THU_HOI'].includes(st)
        ) {
          return false;
        }

        if (q) {
          const hay = `${t.tripNumber} ${t.orderNumber || ''} ${t.vesselName} ${t.vesselRegNumber} ${t.captainName}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const order = (s: string) => {
          const st = normalizeStatus(s);
          if (st === 'DA_CAP_PHEP') return 0;
          if (st === 'TAM_GIU_BIEN_PHONG') return 1;
          if (st === 'DA_XUAT_BEN') return 2;
          return 3;
        };
        return order(a.status) - order(b.status);
      });
  }, [visibleTrips, isBpAccount, portFilter, statusFilter, searchQuery]);

  const pagination = usePagination(
    filteredTrips,
    `${currentUser.role}|${portFilter}|${statusFilter}|${searchQuery.trim().toLowerCase()}`,
    bpPageSize
  );

  const metrics = useMemo(() => {
    const readyControl = visibleTrips.filter((t) => normalizeStatus(t.status) === 'DA_CAP_PHEP').length;
    const held = visibleTrips.filter((t) => normalizeStatus(t.status) === 'TAM_GIU_BIEN_PHONG').length;
    const atSea = visibleTrips.filter((t) => normalizeStatus(t.status) === 'DA_XUAT_BEN').length;
    const arrived = visibleTrips.filter((t) => normalizeStatus(t.status) === 'DA_CAP_BEN').length;
    return { readyControl, held, atSea, arrived };
  }, [visibleTrips]);

  const handleConfirmArrival = (trip: TripRecord) => {
    const res = repository.confirmVesselArrival(trip.id, currentUser);
    if (!res.success) {
      setActionBanner({ type: 'err', text: res.error || 'Không thể xác nhận cập bến.' });
      return;
    }
    setActionBanner({
      type: 'ok',
      text: `Đã xác nhận tàu ${trip.vesselName} cập ${trip.arrivalPortName} an toàn.`,
    });
    reloadData();
  };

  const toggleStatusCard = (target: StatusGroupFilter) => {
    setStatusFilter((prev) => (prev === target ? 'ALL' : target));
  };

  const hasActiveFilter =
    searchQuery.trim().length > 0 || portFilter !== 'ALL' || statusFilter !== 'ALL';

  const resetFilters = () => {
    setSearchQuery('');
    setPortFilter('ALL');
    setStatusFilter('ALL');
  };

  const renderTripAlerts = (trip: TripRecord) => {
    const activeStop = activeStopsMap.get(trip.id);
    const control = repository.getLatestKiemSoatForTrip(trip.id);
    const vessel = vessels.find((v) => v.id === trip.vesselId);
    const evalRes = RulesEngine.evaluateAllRules(
      trip,
      vessel,
      trip.crewMembers || [],
      weather,
      trips,
      rulesConfig,
      Array.from(activeStopsMap.values())
    );
    const failedRules = evalRes.results.filter((r) => r.status !== 'PASSED');

    if (!activeStop && control?.ketQua !== 'chenh_lech' && failedRules.length === 0) {
      return null;
    }

    return (
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] leading-snug">
        {activeStop && (
          <span className="inline-flex items-center gap-1 font-bold text-red-700">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            <span>Tạm giữ: {getBpStopReasonLabel(activeStop.maLyDo)}</span>
          </span>
        )}
        {control?.ketQua === 'chenh_lech' && (
          <span className="inline-flex items-center gap-1 font-bold text-amber-700 font-mono tabular-nums">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>
              Chênh lệch ({control.soNguoiThucTe}/{control.soNguoiTheoDanhSach})
            </span>
          </span>
        )}
        {failedRules.slice(0, 2).map((r) => (
          <span
            key={r.ruleCode}
            className={`inline-flex items-center gap-1 font-semibold ${
              r.status === 'FAILED' ? 'text-red-700' : 'text-amber-700'
            }`}
          >
            <AlertTriangle className="w-3 h-3 shrink-0" />
            <span>{r.ruleCode}</span>
          </span>
        ))}
      </div>
    );
  };

  const renderPrimaryAction = (trip: TripRecord, mode: 'mobile' | 'row') => {
    const st = normalizeStatus(trip.status);
    const activeStop = activeStopsMap.get(trip.id);
    const canControlDep =
      st === 'DA_CAP_PHEP' &&
      (currentUser.role === 'ADMIN' ||
        !userAssignedPort ||
        userAssignedPort === 'ALL' ||
        trip.departurePortId === userAssignedPort);
    const canConfirmArr =
      st === 'DA_XUAT_BEN' &&
      (currentUser.role === 'ADMIN' ||
        !userAssignedPort ||
        userAssignedPort === 'ALL' ||
        trip.arrivalPortId === userAssignedPort);
    const canLift =
      st === 'TAM_GIU_BIEN_PHONG' &&
      (activeStop
        ? repository.canUserLiftBpStop(currentUser, activeStop)
        : currentUser.role === 'BP_CHIHUY' || currentUser.role === 'ADMIN');

    const btnBase =
      mode === 'mobile'
        ? 'min-h-[32px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold inline-flex items-center justify-center gap-1 cursor-pointer shadow-xs transition whitespace-nowrap shrink-0'
        : 'min-h-[32px] lg:min-h-[34px] px-2.5 lg:px-3 py-1 rounded-lg text-[11px] lg:text-xs font-extrabold inline-flex items-center justify-center gap-1.5 cursor-pointer shadow-xs transition whitespace-nowrap shrink-0';

    if (st === 'DA_CAP_PHEP') {
      return (
        <button
          type="button"
          disabled={!canControlDep}
          onClick={() => setControlTrip(trip)}
          title={
            !canControlDep
              ? 'Chỉ Biên phòng gắn với bến xuất phát mới được kiểm soát xuất bến'
              : undefined
          }
          className={`${btnBase} bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-300 disabled:cursor-not-allowed text-white`}
        >
          <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
          <span>Kiểm soát xuất bến</span>
        </button>
      );
    }

    if (canConfirmArr) {
      return (
        <button
          type="button"
          onClick={() => handleConfirmArrival(trip)}
          className={`${btnBase} bg-[#0d62e8] hover:bg-[#0950bf] text-white`}
        >
          <Anchor className="w-3.5 h-3.5 shrink-0" />
          <span>Xác nhận cập bến</span>
        </button>
      );
    }

    if (canLift) {
      return (
        <button
          type="button"
          onClick={() => setLiftModalState({ stop: activeStop || null, trip })}
          className={`${btnBase} bg-emerald-700 hover:bg-emerald-800 text-white`}
        >
          <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
          <span>Gỡ tạm giữ</span>
        </button>
      );
    }

    if (st === 'TAM_GIU_BIEN_PHONG') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-700 whitespace-nowrap">
          <Lock className="w-3 h-3 shrink-0" />
          <span>Chờ chỉ huy gỡ</span>
        </span>
      );
    }

    if (mode === 'row' && st === 'DA_CAP_BEN') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#4f6d96] whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          <span>Hoàn tất</span>
        </span>
      );
    }

    return null;
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Banner đầu trang Đồn Biên phòng Lý Sơn */}
      <BpHeroBanner
        compact
        kicker={bpConfig.unitDisplayName}
        title="Bảng chuyến trong ngày & Kiểm soát xuất bến"
        subtitleNode={
          <>
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-[#3470c7] shrink-0" />
              <span>Tự động làm mới 30s</span>
            </span>
            <span className="text-[#9ec0ec] hidden sm:inline" aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-[#3470c7] shrink-0" />
              <span>
                Cập nhật{' '}
                <strong className="font-mono tabular-nums text-[#0b2e66]">
                  {lastUpdated.toLocaleTimeString('vi-VN')}
                </strong>
              </span>
            </span>
            <span className="text-[#9ec0ec] hidden sm:inline" aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              <RefreshCw className="w-3.5 h-3.5 text-[#3470c7] shrink-0" />
              <span>
                Bến phụ trách:{' '}
                <strong className="text-[#0b2e66]">
                  {userAssignedPort && userAssignedPort !== 'ALL'
                    ? userAssignedPort === 'PORT-01'
                      ? 'Đảo Lớn'
                      : 'Đảo Bé'
                    : 'Cả 2 đảo (Đảo Lớn & Đảo Bé)'}
                </strong>
              </span>
            </span>
          </>
        }
        rightAction={
          <button
            type="button"
            onClick={reloadData}
            className="min-h-[34px] sm:min-h-[38px] px-2.5 sm:px-3.5 py-1.5 rounded-xl bg-gradient-to-b from-[#1a7ff5] to-[#0a57c8] hover:from-[#2488ff] hover:to-[#084bb0] text-white text-[11px] sm:text-xs font-bold flex items-center justify-center gap-1.5 shadow-[0_6px_14px_-5px_rgba(10,87,200,0.55)] border border-white/40 cursor-pointer whitespace-nowrap shrink-0 transition active:scale-[0.98]"
          >
            <RefreshCw className="w-3.5 h-3.5 shrink-0" />
            <span>Làm mới</span>
          </button>
        }
      />

      {actionBanner && (
        <div
          className={`rounded-xl border px-3.5 py-2.5 text-xs sm:text-[13px] font-semibold flex items-center justify-between gap-2 ${
            actionBanner.type === 'ok'
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : 'border-red-300 bg-red-50 text-red-900'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {actionBanner.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span className="leading-snug">{actionBanner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionBanner(null)}
            className="font-bold px-2 py-0.5 cursor-pointer shrink-0"
            aria-label="Đóng thông báo"
          >
            ✕
          </button>
        </div>
      )}

      {/* 4 Thẻ thống kê trạng thái chuyến — Đều nhau 2x2 (số hồ sơ ở dòng 2) trên điện thoại, 1 dòng 4 cột đều nhau từ tablet trở lên */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 lg:gap-2.5">
        {/* 1. Đã có GP • Chờ kiểm soát */}
        <button
          type="button"
          onClick={() => toggleStatusCard('READY_CONTROL')}
          className={`group relative overflow-hidden w-full h-full min-w-0 rounded-xl border text-left px-2.5 py-2 lg:px-3.5 lg:py-2.5 transition-all duration-150 cursor-pointer bg-gradient-to-br from-[#effdf5] via-[#e4faee] to-[#cef3dd] shadow-[0_6px_14px_-12px_rgba(16,155,74,0.32)] hover:-translate-y-0.5 ${
            statusFilter === 'READY_CONTROL'
              ? 'border-[#16a34a] ring-2 ring-[#16a34a]/25'
              : 'border-[#b3eccb] hover:border-[#16a34a]'
          }`}
        >
          <CardWaveAccent color="#34d399" />
          <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-2 md:gap-1.5 lg:gap-2 w-full h-full">
            <div className="flex items-center gap-2 md:gap-1.5 lg:gap-2 min-w-0">
              <div className="w-8 h-8 lg:w-9 lg:h-9 rounded-full bg-[#c5f0d6] text-[#117a3b] flex items-center justify-center shrink-0 shadow-inner">
                <Ship className="w-4 h-4 lg:w-4.5 lg:h-4.5 stroke-[2.2]" />
              </div>
              <p className="text-xs md:text-[11.5px] lg:text-[13px] font-extrabold text-[#065f2a] leading-tight">
                Đã có GP · Chờ kiểm soát
              </p>
            </div>
            <p className="self-end md:self-center min-w-[40px] md:min-w-[34px] lg:min-w-[44px] px-2.5 md:px-2 lg:px-2.5 py-1 rounded-xl bg-white/90 border border-[#86efac] shadow-sm text-center text-xl md:text-lg lg:text-2xl font-black font-mono tabular-nums text-[#065f2a] leading-none shrink-0">
              {metrics.readyControl}
            </p>
          </div>
        </button>

        {/* 2. Đang tạm giữ Biên phòng */}
        <button
          type="button"
          onClick={() => toggleStatusCard('HELD')}
          className={`group relative overflow-hidden w-full h-full min-w-0 rounded-xl border text-left px-2.5 py-2 lg:px-3.5 lg:py-2.5 transition-all duration-150 cursor-pointer bg-gradient-to-br from-[#fff5f5] via-[#feeaea] to-[#fcd6d6] shadow-[0_6px_14px_-12px_rgba(220,38,38,0.28)] hover:-translate-y-0.5 ${
            statusFilter === 'HELD'
              ? 'border-[#dc2626] ring-2 ring-[#dc2626]/25'
              : 'border-[#f8c1c1] hover:border-[#dc2626]'
          }`}
        >
          <CardWaveAccent color="#f87171" />
          <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-2 md:gap-1.5 lg:gap-2 w-full h-full">
            <div className="flex items-center gap-2 md:gap-1.5 lg:gap-2 min-w-0">
              <div className="w-8 h-8 lg:w-9 lg:h-9 rounded-full bg-[#fbd0d0] flex items-center justify-center shrink-0 shadow-inner">
                <HeldClockStopIcon />
              </div>
              <p className="text-xs md:text-[11.5px] lg:text-[13px] font-extrabold text-[#991b1b] leading-tight">
                Đang tạm giữ Biên phòng
              </p>
            </div>
            <p className="self-end md:self-center min-w-[40px] md:min-w-[34px] lg:min-w-[44px] px-2.5 md:px-2 lg:px-2.5 py-1 rounded-xl bg-white/90 border border-[#fca5a5] shadow-sm text-center text-xl md:text-lg lg:text-2xl font-black font-mono tabular-nums text-[#991b1b] leading-none shrink-0">
              {metrics.held}
            </p>
          </div>
        </button>

        {/* 3. Đã xuất bến (Trên biển) */}
        <button
          type="button"
          onClick={() => toggleStatusCard('AT_SEA')}
          className={`group relative overflow-hidden w-full h-full min-w-0 rounded-xl border text-left px-2.5 py-2 lg:px-3.5 lg:py-2.5 transition-all duration-150 cursor-pointer bg-gradient-to-br from-[#f1f8ff] via-[#e4f1ff] to-[#cce3ff] shadow-[0_6px_14px_-12px_rgba(13,98,232,0.32)] hover:-translate-y-0.5 ${
            statusFilter === 'AT_SEA'
              ? 'border-[#0d62e8] ring-2 ring-[#0d62e8]/25'
              : 'border-[#b3d4ff] hover:border-[#0d62e8]'
          }`}
        >
          <CardWaveAccent color="#60a5fa" />
          <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-2 md:gap-1.5 lg:gap-2 w-full h-full">
            <div className="flex items-center gap-2 md:gap-1.5 lg:gap-2 min-w-0">
              <div className="w-8 h-8 lg:w-9 lg:h-9 rounded-full bg-[#c4e0ff] flex items-center justify-center shrink-0 shadow-inner">
                <ShieldStarIcon />
              </div>
              <p className="text-xs md:text-[11.5px] lg:text-[13px] font-extrabold text-[#083e96] leading-tight">
                Đã xuất bến (Trên biển)
              </p>
            </div>
            <p className="self-end md:self-center min-w-[40px] md:min-w-[34px] lg:min-w-[44px] px-2.5 md:px-2 lg:px-2.5 py-1 rounded-xl bg-white/90 border border-[#93c5fd] shadow-sm text-center text-xl md:text-lg lg:text-2xl font-black font-mono tabular-nums text-[#083e96] leading-none shrink-0">
              {metrics.atSea}
            </p>
          </div>
        </button>

        {/* 4. Đã cập bến an toàn */}
        <button
          type="button"
          onClick={() => toggleStatusCard('FINISHED')}
          className={`group relative overflow-hidden w-full h-full min-w-0 rounded-xl border text-left px-2.5 py-2 lg:px-3.5 lg:py-2.5 transition-all duration-150 cursor-pointer bg-gradient-to-br from-[#f8f3ff] via-[#efe6ff] to-[#dfd0ff] shadow-[0_6px_14px_-12px_rgba(109,40,217,0.28)] hover:-translate-y-0.5 ${
            statusFilter === 'FINISHED'
              ? 'border-[#7c3aed] ring-2 ring-[#7c3aed]/25'
              : 'border-[#d2beff] hover:border-[#7c3aed]'
          }`}
        >
          <CardWaveAccent color="#a78bfa" />
          <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-2 md:gap-1.5 lg:gap-2 w-full h-full">
            <div className="flex items-center gap-2 md:gap-1.5 lg:gap-2 min-w-0">
              <div className="w-8 h-8 lg:w-9 lg:h-9 rounded-full bg-[#dccaff] flex items-center justify-center shrink-0 shadow-inner">
                <CheckeredFlagIcon />
              </div>
              <p className="text-xs md:text-[11.5px] lg:text-[13px] font-extrabold text-[#4c1d95] leading-tight">
                Đã cập bến an toàn
              </p>
            </div>
            <p className="self-end md:self-center min-w-[40px] md:min-w-[34px] lg:min-w-[44px] px-2.5 md:px-2 lg:px-2.5 py-1 rounded-xl bg-white/90 border border-[#c4b5fd] shadow-sm text-center text-xl md:text-lg lg:text-2xl font-black font-mono tabular-nums text-[#4c1d95] leading-none shrink-0">
              {metrics.arrived}
            </p>
          </div>
        </button>
      </div>

      {/* Thanh tìm kiếm & bộ lọc — Flexbox tỉ lệ linh hoạt */}
      <div className="bg-white/95 rounded-xl border border-[#dce8f8] p-2 sm:p-2.5 shadow-[0_6px_18px_-12px_rgba(11,78,168,0.14)] flex flex-wrap items-center gap-2">
        <div className="relative flex items-center flex-[2_1_240px] min-w-[200px]">
          <Search className="w-4 h-4 text-[#4a6b9a] absolute left-3 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm tàu, mã hồ sơ, số Giấy phép..."
            className="w-full min-h-[40px] pl-9 pr-3 rounded-xl border border-[#d6e4f5] bg-[#fafdff] focus:bg-white text-xs sm:text-sm text-[#0c2b59] placeholder:text-[#6b86ad] focus:border-[#0d62e8] focus:ring-2 focus:ring-[#0d62e8]/15 focus:outline-none transition"
          />
        </div>

        <div className="relative flex items-center flex-[1_1_175px] min-w-[165px] lg:max-w-[250px]">
          <Filter className="w-4 h-4 text-[#234d8a] absolute left-3 pointer-events-none" />
          <select
            value={portFilter}
            onChange={(e) => setPortFilter(e.target.value)}
            aria-label="Lọc theo bến cảng"
            className="w-full min-h-[40px] pl-9 pr-8 rounded-xl border border-[#d6e4f5] bg-white text-xs sm:text-sm font-semibold text-[#0c2b59] appearance-none focus:border-[#0d62e8] focus:ring-2 focus:ring-[#0d62e8]/15 focus:outline-none cursor-pointer transition"
          >
            <option value="ALL">Tất cả bến cảng</option>
            {ports.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.island})
              </option>
            ))}
          </select>
          <ChevronDown className="w-4 h-4 text-[#234d8a] absolute right-2.5 pointer-events-none" />
        </div>

        <div className="relative flex items-center flex-[1.2_1_205px] min-w-[185px] lg:max-w-[290px]">
          <Ship className="w-4 h-4 text-[#234d8a] absolute left-3 pointer-events-none" />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as StatusGroupFilter)}
            aria-label="Lọc theo trạng thái"
            className="w-full min-h-[40px] pl-9 pr-8 rounded-xl border border-[#d6e4f5] bg-white text-xs sm:text-sm font-semibold text-[#0c2b59] appearance-none focus:border-[#0d62e8] focus:ring-2 focus:ring-[#0d62e8]/15 focus:outline-none cursor-pointer transition"
          >
            <option value="ALL">
              {isBpAccount
                ? 'Tất cả (Chờ kiểm soát & Đã kiểm soát)'
                : 'Tất cả trạng thái'}
            </option>
            <option value="READY_CONTROL">Chờ Biên phòng kiểm soát xuất bến</option>
            <option value="CONTROLLED">Đã kiểm soát xuất bến (Tất cả)</option>
            <option value="HELD">Đang tạm giữ Biên phòng</option>
            <option value="AT_SEA">Đã xuất bến (Chờ xác nhận cập bến)</option>
            <option value="FINISHED">
              {isBpAccount ? 'Đã cập bến an toàn' : 'Đã cập bến / Hết hạn / Thu hồi'}
            </option>
            {!isBpAccount && (
              <option value="PRE_ISSUANCE">Đang xử lý tại BQL/Sở (Xem trước)</option>
            )}
          </select>
          <ChevronDown className="w-4 h-4 text-[#234d8a] absolute right-2.5 pointer-events-none" />
        </div>

        {hasActiveFilter && (
          <button
            type="button"
            onClick={resetFilters}
            className="min-h-[40px] px-3 py-1.5 rounded-xl border border-[#cfe0f7] bg-[#f4f8ff] hover:bg-[#e7f1ff] text-xs font-bold text-[#143a70] cursor-pointer whitespace-nowrap shrink-0 transition"
          >
            Xóa lọc
          </button>
        )}
      </div>

      {/* Danh sách hồ sơ Flexbox khoa học, gọn gàng, tiết kiệm chiều cao — Mỗi hồ sơ cách nhau 5px */}
      <div className="bg-transparent flex flex-col">
        {/* Thanh tiêu đề tóm tắt trên Điện thoại (< md) */}
        <div className="flex md:hidden items-center justify-between gap-2 px-3 py-1.5 mb-[5px] rounded-xl bg-[#edf4fe] border border-[#dce8f7] text-xs font-extrabold text-[#07244d]">
          <span>Danh sách hồ sơ kiểm soát</span>
          <span className="font-mono tabular-nums text-[#0b4ea8]">
            {filteredTrips.length}/{visibleTrips.length} hồ sơ
          </span>
        </div>

        {/* Thanh tiêu đề lưới Flexbox 1 hàng cho Tablet / Laptop / Desktop (>= md) */}
        <div className="hidden md:flex items-center gap-2.5 lg:gap-3 px-3 lg:px-3.5 py-1.5 mb-[5px] rounded-xl bg-[#edf4fe] border border-[#dce8f7] text-[#07244d] uppercase text-[10px] font-black tracking-wider">
          <div className="basis-[24%] min-w-0">Phương tiện &amp; Hồ sơ</div>
          <div className="basis-[24%] min-w-0">Hành trình &amp; Thời gian</div>
          <div className="basis-[17%] min-w-0">Quân số / Sức chở</div>
          <div className="basis-[19%] min-w-0">Trạng thái &amp; Cảnh báo</div>
          <div className="basis-[16%] min-w-[144px] shrink-0 text-right">Kiểm soát cuối cùng</div>
        </div>

        {/* Danh sách các thẻ hồ sơ cách nhau chính xác 5px */}
        <div className="flex flex-col">
          {pagination.pageItems.map((trip, rowIdx) => {
            const st = getStatusInfo(trip.status);
            const vessel = vessels.find((v) => v.id === trip.vesselId);
            const pax = trip.passengers?.length > 0 ? trip.passengers.length : trip.passengerCount;
            const crewCount = trip.crewMembers?.length || 0;
            const activeStop = activeStopsMap.get(trip.id);
            const alertsNode = renderTripAlerts(trip);
            const normalizedSt = normalizeStatus(trip.status);
            const isEvenRow = rowIdx % 2 === 1;
            const mobileActionNode = renderPrimaryAction(trip, 'mobile');
            const rowActionNode = renderPrimaryAction(trip, 'row');

            const cardToneClass = activeStop
              ? 'bg-red-50/55 border-red-300 border-b-red-400 md:border-b-red-300 hover:bg-red-50/80'
              : normalizedSt === 'DA_CAP_PHEP'
              ? 'bg-[#f1fcf6] border-emerald-300 border-b-emerald-500 md:border-b-emerald-300 hover:bg-emerald-50/75'
              : isEvenRow
              ? 'bg-[#f8fbff] border-[#dce8f7] border-b-[#9bbce8] md:border-b-[#dce8f7] hover:bg-[#eef5ff]'
              : 'bg-white border-[#dce8f7] border-b-[#9bbce8] md:border-b-[#dce8f7] hover:bg-[#f5f9ff]';

            const mobileHeaderToneClass = activeStop
              ? 'bg-red-100/70 border-red-200'
              : normalizedSt === 'DA_CAP_PHEP'
              ? 'bg-[#e3f8ec] border-emerald-200'
              : 'bg-[#eff6ff] border-[#dce8f7]';

            return (
              <article
                key={trip.id}
                className={`w-full mb-[5px] last:mb-0 rounded-xl border border-b-2 md:border-b overflow-hidden transition-colors shadow-[0_5px_12px_-6px_rgba(7,36,77,0.16),0_1px_3px_rgba(7,36,77,0.06)] md:shadow-[0_2px_8px_-6px_rgba(10,60,130,0.1)] tabular-nums ${cardToneClass}`}
              >
                {/* Bố cục Điện thoại (< md): 2 dải gọn nhẹ, tiết kiệm chiều cao tối đa */}
                <div className="md:hidden flex flex-col">
                  <header
                    className={`px-2.5 py-1.5 border-b flex items-center justify-between gap-2 ${mobileHeaderToneClass}`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-black text-xs text-[#07244d] leading-tight truncate">
                        {trip.vesselName}
                      </span>
                      <span className="font-mono text-[10px] font-bold text-[#27518c] bg-white px-1.5 rounded border border-[#d6e4f7] shrink-0">
                        {trip.vesselRegNumber}
                      </span>
                    </div>
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-black leading-tight whitespace-nowrap shrink-0 ${st.badgeBg} ${st.badgeText} ${st.badgeBorder}`}
                    >
                      {st.label}
                    </span>
                  </header>

                  <div className="px-2.5 py-1.5 flex flex-col gap-1 text-[11px]">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span
                        className="font-mono font-bold text-[#0b4ea8] truncate"
                        title={`${trip.tripNumber}${trip.orderNumber ? ` · GP ${trip.orderNumber}` : ''}`}
                      >
                        {trip.tripNumber}
                        {trip.orderNumber ? ` · GP ${trip.orderNumber}` : ''}
                      </span>
                      <span className="font-mono text-[#526c93] whitespace-nowrap shrink-0">
                        DK <strong className="text-[#0c2b59]">{formatTime(trip.scheduledDepartureTime)}</strong>
                        {trip.actualDepartureTime && (
                          <strong className="text-[#0b50b8]"> · XB {formatTime(trip.actualDepartureTime)}</strong>
                        )}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="min-w-0 flex flex-col gap-0.5">
                        <span className="font-bold text-[#0c2b59] leading-tight truncate">
                          {trip.departurePortName} → {trip.arrivalPortName}
                        </span>
                        <span className="font-mono text-[#526c93] leading-tight truncate">
                          <strong className="text-[#0c2b59]">{crewCount}</strong> TV ·{' '}
                          <strong className="text-[#0c2b59]">{pax}</strong>/{vessel?.maxPassengers || '--'} HK
                          {typeof trip.bpDepartureControl?.actualTotalPeople === 'number' &&
                            ['DA_XUAT_BEN', 'DA_CAP_BEN'].includes(normalizedSt) && (
                              <strong className="text-emerald-800">
                                {' '}· Thực tế: {trip.bpDepartureControl.actualTotalPeople}N
                              </strong>
                            )}
                        </span>
                      </div>
                      {mobileActionNode && <div className="shrink-0">{mobileActionNode}</div>}
                    </div>

                    {alertsNode}

                    {activeStop && (
                      <p className="text-[11px] text-red-800 bg-red-50/90 border border-red-200 rounded-lg px-2 py-1 leading-snug">
                        <strong>{getBpStopReasonLabel(activeStop.maLyDo)}:</strong> {activeStop.moTa}
                      </p>
                    )}
                  </div>
                </div>

                {/* Bố cục Tablet / Laptop / Desktop (>= md): Lưới Flexbox 1 dòng khoa học, cao ~52px */}
                <div className="hidden md:flex md:flex-col px-3 lg:px-3.5 py-2">
                  <div className="flex items-center gap-2.5 lg:gap-3">
                    {/* Cột 1: Phương tiện & Mã hồ sơ / GP */}
                    <div className="basis-[24%] min-w-0 flex flex-col gap-0.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          title={trip.vesselName}
                          className="font-extrabold text-xs lg:text-[13px] text-[#072456] leading-tight truncate"
                        >
                          {trip.vesselName}
                        </span>
                        <span className="font-mono text-[10px] font-bold text-[#27518c] bg-[#f4f8ff] px-1.5 rounded border border-[#d6e4f7] shrink-0">
                          {trip.vesselRegNumber}
                        </span>
                      </div>
                      <p
                        className="text-[11px] font-mono text-[#0b4ea8] font-semibold leading-tight truncate"
                        title={`${trip.tripNumber}${trip.orderNumber ? ` · GP ${trip.orderNumber}` : ''}`}
                      >
                        {trip.tripNumber}
                        {trip.orderNumber ? ` · GP ${trip.orderNumber}` : ''}
                      </p>
                    </div>

                    {/* Cột 2: Hành trình & Giờ dự kiến / thực tế */}
                    <div className="basis-[24%] min-w-0 flex flex-col gap-0.5">
                      <p
                        className="text-xs font-bold text-[#0c2b59] leading-tight truncate"
                        title={`${trip.departurePortName} → ${trip.arrivalPortName}`}
                      >
                        {trip.departurePortName} → {trip.arrivalPortName}
                      </p>
                      <p className="text-[11px] font-mono text-[#526c93] leading-tight truncate">
                        DK:{' '}
                        <strong className="text-[#0c2b59]">
                          {formatTime(trip.scheduledDepartureTime)}
                        </strong>
                        {trip.actualDepartureTime && (
                          <span className="text-[#0b50b8] font-bold">
                            {' '}· XB: {formatTime(trip.actualDepartureTime)}
                          </span>
                        )}
                      </p>
                    </div>

                    {/* Cột 3: Quân số / Sức chở & Thuyền trưởng / Thực tế TKCN */}
                    <div className="basis-[17%] min-w-0 flex flex-col gap-0.5">
                      <p className="text-xs font-mono text-[#0c2b59] leading-tight truncate">
                        <strong className="font-bold">{crewCount}</strong> TV{' '}
                        <span className="text-[#94a8c4]" aria-hidden="true">·</span>{' '}
                        <strong className="font-bold">{pax}</strong>/{vessel?.maxPassengers || '--'} HK
                      </p>
                      {typeof trip.bpDepartureControl?.actualTotalPeople === 'number' &&
                      ['DA_XUAT_BEN', 'DA_CAP_BEN'].includes(normalizedSt) ? (
                        <p className="text-[11px] font-mono text-emerald-800 font-bold leading-tight truncate">
                          Thực tế: {trip.bpDepartureControl.actualTotalPeople} người
                        </p>
                      ) : (
                        <p
                          className="text-[11px] text-[#526c93] leading-tight truncate"
                          title={trip.captainName || undefined}
                        >
                          TT: {trip.captainName || '--'}
                        </p>
                      )}
                    </div>

                    {/* Cột 4: Trạng thái & Cảnh báo */}
                    <div className="basis-[19%] min-w-0 flex flex-col items-start gap-0.5">
                      <span
                        title={st.label}
                        className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] lg:text-[11px] font-extrabold leading-tight max-w-full truncate ${st.badgeBg} ${st.badgeText} ${st.badgeBorder}`}
                      >
                        {st.label}
                      </span>
                      {alertsNode}
                    </div>

                    {/* Cột 5: Nút kiểm soát cuối cùng */}
                    <div className="basis-[16%] min-w-[144px] shrink-0 flex items-center justify-end">
                      {rowActionNode}
                    </div>
                  </div>

                  {activeStop && (
                    <p className="mt-1.5 text-[11px] text-red-800 bg-red-50/90 border border-red-200 rounded-lg px-2.5 py-1 leading-snug">
                      <strong>{getBpStopReasonLabel(activeStop.maLyDo)}:</strong> {activeStop.moTa}
                    </p>
                  )}
                </div>
              </article>
            );
          })}

          {filteredTrips.length === 0 && (
            <div className="w-full rounded-xl border border-[#dce8f7] bg-white/95 px-4 py-8 text-center flex flex-col items-center gap-2">
              <p className="text-sm font-medium text-[#526c93]">
                Không tìm thấy hồ sơ nào phù hợp bộ lọc hiện tại.
              </p>
              {hasActiveFilter && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="min-h-[36px] px-3.5 py-1.5 rounded-xl border border-[#cfe0f7] bg-[#f4f8ff] hover:bg-[#e7f1ff] text-xs font-bold text-[#143a70] cursor-pointer transition"
                >
                  Hiển thị tất cả hồ sơ
                </button>
              )}
            </div>
          )}
        </div>

        <div className="mt-[5px] rounded-xl overflow-hidden border border-[#dce8f7] bg-white/95 shadow-[0_2px_8px_-6px_rgba(10,60,130,0.08)] empty:hidden">
          <PaginationBar
            currentPage={pagination.currentPage}
            totalPages={pagination.totalPages}
            totalItems={pagination.totalItems}
            pageSize={pagination.pageSize}
            startIndex={pagination.startIndex}
            endIndex={pagination.endIndex}
            onPageChange={pagination.setCurrentPage}
            itemLabel="hồ sơ"
            className="border-t-0"
          />
        </div>
      </div>

      {/* Modals */}
      <BpDossierReadOnlyModal
        isOpen={Boolean(viewTrip)}
        onClose={() => setViewTrip(null)}
        trip={viewTrip}
        actor={currentUser}
      />

      <BpDepartureControlModal
        isOpen={Boolean(controlTrip)}
        onClose={() => setControlTrip(null)}
        trip={controlTrip}
        actor={currentUser}
        onSuccess={(updated) => {
          reloadData();
          if (updated) {
            const st = normalizeStatus(updated.status);
            const actualTotal = updated.bpDepartureControl?.actualTotalPeople;
            setActionBanner({
              type: 'ok',
              text:
                st === 'DA_XUAT_BEN'
                  ? `Đạt cả 3 nội dung — CHO XUẤT BẾN tàu ${updated.vesselName} lúc ${formatTime(updated.actualDepartureTime)} (ghi nhận thực tế ${actualTotal ?? '--'} người phục vụ TKCN).`
                  : st === 'TRA_CHU_TAU'
                  ? `Đã trả hồ sơ ${updated.tripNumber} cho Chủ tàu điều chỉnh (BQL Cảng kiểm tra lại sức chở, áo phao → Sở cấp lại Giấy phép → Biên phòng kiểm soát lại).`
                  : `Đã tạm giữ tàu ${updated.vesselName} — Giấy phép tự chuyển sang "Tạm đình chỉ" khi quét mã QR.`,
            });
          }
        }}
      />

      {liftModalState && (
        <BpLiftStopModal
          isOpen={true}
          onClose={() => setLiftModalState(null)}
          stopRecord={liftModalState.stop}
          tripId={liftModalState.trip.id}
          tripNumber={liftModalState.trip.tripNumber}
          vesselName={liftModalState.trip.vesselName}
          actor={currentUser}
          onSuccess={() => {
            reloadData();
            setActionBanner({
              type: 'ok',
              text: `Đã gỡ tạm giữ Biên phòng và khôi phục Giấy phép cho tàu ${liftModalState.trip.vesselName}.`,
            });
          }}
        />
      )}
    </div>
  );
};
